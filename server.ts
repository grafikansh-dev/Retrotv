import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import { config, ensureDataDirectories } from './server/config.ts';
import { VideoDatabase } from './server/db.ts';
import type { StorageMode, VideoRecord } from './server/db.ts';
import { SlidingWindowRateLimiter } from './server/rateLimit.ts';
import {
  createUploadToken,
  getClientIp,
  requireUploadAuth,
  verifyPassword,
} from './server/auth.ts';
import {
  LocalStorageProvider,
  R2StorageProvider,
} from './server/storage.ts';
import type { StorageProvider } from './server/storage.ts';
import { RemuxService } from './server/remux.ts';
import {
  calculatePartLayout,
  checkStorageLimits,
  getMimeType,
  getSupportedExtension,
  isValidUuid,
  sanitizeDisplayFilename,
} from './server/validation.ts';

function serializeVideo(video: VideoRecord) {
  return {
    id: video.id,
    filename: video.filename,
    extension: video.extension,
    mimeType: video.mimeType,
    sizeBytes: video.sizeBytes,
    streamUrl: `/api/videos/${encodeURIComponent(video.id)}/stream`,
    remuxStatus: video.remuxStatus,
    remuxStreamUrl:
      video.remuxStatus === 'ready' && video.remuxKey
        ? `/api/videos/${encodeURIComponent(video.id)}/stream?variant=mp4`
        : null,
    remuxError: video.remuxError,
    createdAt: video.createdAt,
  };
}

function getHttpError(err: unknown): { status: number; message: string } {
  if (err && typeof err === 'object') {
    const maybe = err as { statusCode?: number; status?: number; message?: string; name?: string };
    const status = maybe.statusCode || maybe.status;
    if (typeof status === 'number' && status >= 400 && status < 600) {
      return { status, message: maybe.message || 'Request failed.' };
    }
    if (maybe.name === 'EntityTooLarge') {
      return { status: 413, message: 'File exceeds storage provider limit.' };
    }
  }
  return { status: 500, message: 'Internal server error.' };
}

export async function createApp() {
  ensureDataDirectories();

  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy) {
    app.set('trust proxy', 1);
  }

  const db = new VideoDatabase();
  const localStorage = new LocalStorageProvider();
  const r2Storage = config.r2.enabled ? new R2StorageProvider() : null;
  const activeStorage: StorageProvider = r2Storage || localStorage;
  const getStorage = (mode: StorageMode): StorageProvider => {
    if (mode === 'r2') {
      if (!r2Storage) throw Object.assign(new Error('Cloud storage is not configured.'), { statusCode: 503 });
      return r2Storage;
    }
    return localStorage;
  };
  const remuxService = new RemuxService(db, getStorage);
  const passwordLimiter = new SlidingWindowRateLimiter(5, 60_000);

  try {
    const stale = db.listStaleLocalUploads(7 * 24 * 60 * 60 * 1000);
    for (const session of stale) {
      await localStorage.abortMultipart(session);
      db.setUploadStatus(session.id, 'aborted');
    }
  } catch {
    // Non-fatal startup cleanup
  }

  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && config.allowedOrigins.length > 0 && config.allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
      res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length, ETag');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  const jsonParser = express.json({ limit: '64kb' });
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'PUT' && /^\/uploads\/[^/]+\/part\/\d+$/.test(req.path)) {
      next();
      return;
    }
    jsonParser(req, res, next);
  });

  app.post('/api/auth/verify', (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const check = passwordLimiter.check(ip);
    if (!check.allowed) {
      res.setHeader('Retry-After', String(check.retryAfterSeconds));
      res.status(429).json({
        error: `Too many attempts. Try again in ${check.retryAfterSeconds} seconds.`,
        retryAfter: check.retryAfterSeconds,
      });
      return;
    }

    const password = req.body && typeof req.body.password === 'string' ? req.body.password : '';
    if (!verifyPassword(password, config.uploadPassword)) {
      const recorded = passwordLimiter.recordFailure(ip);
      if (!recorded.allowed) {
        res.setHeader('Retry-After', String(recorded.retryAfterSeconds));
        res.status(429).json({
          error: `Too many attempts. Try again in ${recorded.retryAfterSeconds} seconds.`,
          retryAfter: recorded.retryAfterSeconds,
        });
        return;
      }
      res.status(401).json({ error: 'Incorrect password.' });
      return;
    }

    passwordLimiter.reset(ip);
    const token = createUploadToken();
    res.json({
      token,
      expiresIn: config.tokenTtlSeconds,
      storageMode: activeStorage.mode,
    });
  });

  app.get('/api/videos', (_req: Request, res: Response) => {
    const videos = db.listVideos().map(serializeVideo);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ videos });
  });

  const handleStream = async (req: Request, res: Response) => {
    const videoId = req.params.id;
    if (!isValidUuid(videoId)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }
    const video = db.getVideo(videoId);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }

    const wantMp4 = req.query.variant === 'mp4';
    const key = wantMp4 && video.remuxStatus === 'ready' && video.remuxKey
      ? video.remuxKey
      : video.storageKey;
    const mimeType = wantMp4 && video.remuxStatus === 'ready' && video.remuxKey
      ? 'video/mp4'
      : video.mimeType;

    try {
      const storage = getStorage(video.storageMode);
      await storage.serveStream(key, mimeType, req, res);
    } catch (err) {
      const { status, message } = getHttpError(err);
      if (!res.headersSent) res.status(status).json({ error: message });
    }
  };

  app.get('/api/videos/:id/stream', handleStream);
  app.head('/api/videos/:id/stream', handleStream);

  app.post('/api/videos/:id/remux', async (req: Request, res: Response) => {
    const videoId = req.params.id;
    if (!isValidUuid(videoId)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }
    const video = db.getVideo(videoId);
    if (!video) {
      res.status(404).json({ error: 'Video not found.' });
      return;
    }
    if (video.extension !== 'mkv') {
      res.json({ video: serializeVideo(video) });
      return;
    }

    try {
      const updated = await remuxService.ensureRemux(videoId);
      if (!updated) {
        res.status(404).json({ error: 'Video not found.' });
        return;
      }
      res.json({ video: serializeVideo(updated) });
    } catch (err) {
      const { status, message } = getHttpError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/uploads/init', requireUploadAuth, async (req: Request, res: Response) => {
    const filename = sanitizeDisplayFilename(req.body?.filename);
    if (!filename) {
      res.status(400).json({ error: 'Invalid filename.' });
      return;
    }
    const ext = getSupportedExtension(filename);
    if (!ext) {
      res.status(400).json({ error: 'Only MP4 and MKV video files are supported.' });
      return;
    }
    const fileSize = Number(req.body?.sizeBytes);
    const limitCheck = checkStorageLimits({
      fileSize,
      usedBytes: db.getTotalUsedBytes(),
      maxFileBytes: config.maxFileBytes,
      maxStorageBytes: config.maxStorageBytes,
    });
    if (!limitCheck.ok) {
      res.status(limitCheck.status).json({ error: limitCheck.message });
      return;
    }

    const mimeType = getMimeType(ext);
    const { partSize, totalParts } = calculatePartLayout(
      fileSize,
      config.partSizeBytes,
      config.maxParts
    );
    const uploadId = crypto.randomUUID();
    const videoId = crypto.randomUUID();
    const storageKey = `videos/${videoId}.${ext}`;

    try {
      const { providerUploadId } = await activeStorage.createMultipart(storageKey, mimeType);
      const now = Date.now();
      db.createUpload({
        id: uploadId,
        videoId,
        filename,
        extension: ext,
        mimeType,
        sizeBytes: fileSize,
        partSizeBytes: partSize,
        totalParts,
        storageMode: activeStorage.mode,
        storageKey,
        providerUploadId,
        status: 'uploading',
        createdAt: now,
        updatedAt: now,
      });

      res.status(201).json({
        uploadId,
        mode: activeStorage.mode,
        partSizeBytes: partSize,
        totalParts,
        filename,
        sizeBytes: fileSize,
      });
    } catch (err) {
      const { status, message } = getHttpError(err);
      res.status(status).json({ error: message });
    }
  });

  app.get('/api/uploads/:id/parts', requireUploadAuth, async (req: Request, res: Response) => {
    const uploadId = req.params.id;
    if (!isValidUuid(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }
    const session = db.getUpload(uploadId);
    if (!session || session.status !== 'uploading') {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    try {
      const storage = getStorage(session.storageMode);
      const parts = await storage.listParts(session);
      res.json({
        uploadId: session.id,
        mode: session.storageMode,
        partSizeBytes: session.partSizeBytes,
        totalParts: session.totalParts,
        sizeBytes: session.sizeBytes,
        parts,
      });
    } catch (err) {
      const { status, message } = getHttpError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/uploads/:id/presign', requireUploadAuth, async (req: Request, res: Response) => {
    const uploadId = req.params.id;
    if (!isValidUuid(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }
    const session = db.getUpload(uploadId);
    if (!session || session.status !== 'uploading') {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }
    const partNumber = Number(req.body?.partNumber);
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.totalParts) {
      res.status(400).json({ error: 'Invalid part number.' });
      return;
    }

    try {
      const storage = getStorage(session.storageMode);
      if (!storage.getPresignedPartUrl) {
        res.status(400).json({ error: 'Direct presigned URLs are not used in local storage mode.' });
        return;
      }
      const url = await storage.getPresignedPartUrl(session, partNumber);
      db.touchUpload(session.id);
      res.json({ url, partNumber });
    } catch (err) {
      const { status, message } = getHttpError(err);
      res.status(status).json({ error: message });
    }
  });

  app.put('/api/uploads/:id/part/:partNumber', requireUploadAuth, async (req: Request, res: Response) => {
    const uploadId = req.params.id;
    const partNumber = Number.parseInt(req.params.partNumber, 10);
    if (!isValidUuid(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }
    const session = db.getUpload(uploadId);
    if (!session || session.status !== 'uploading') {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }
    if (session.storageMode !== 'local') {
      res.status(400).json({ error: 'Upload parts directly to cloud storage.' });
      return;
    }
    if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > session.totalParts) {
      res.status(400).json({ error: 'Invalid part number.' });
      return;
    }

    try {
      const info = await localStorage.writeLocalPart(session, partNumber, req);
      db.touchUpload(session.id);
      res.setHeader('ETag', info.etag);
      res.json(info);
    } catch (err) {
      const { status, message } = getHttpError(err);
      if (!res.headersSent) res.status(status).json({ error: message });
    }
  });

  app.post('/api/uploads/:id/complete', requireUploadAuth, async (req: Request, res: Response) => {
    const uploadId = req.params.id;
    if (!isValidUuid(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }
    const session = db.getUpload(uploadId);
    if (!session || session.status !== 'uploading') {
      res.status(404).json({ error: 'Upload session not found.' });
      return;
    }

    try {
      const storage = getStorage(session.storageMode);
      const existingParts = await storage.listParts(session);
      if (existingParts.length !== session.totalParts) {
        res.status(400).json({
          error: `Upload incomplete (${existingParts.length}/${session.totalParts} parts received).`,
        });
        return;
      }

      const { finalSize } = await storage.completeMultipart(
        session,
        existingParts.map((p) => ({ partNumber: p.partNumber, etag: p.etag }))
      );

      if (finalSize !== session.sizeBytes) {
        res.status(400).json({ error: 'Uploaded file size does not match expected size.' });
        return;
      }

      const video: VideoRecord = {
        id: session.videoId,
        filename: session.filename,
        extension: session.extension,
        mimeType: session.mimeType,
        sizeBytes: finalSize,
        storageMode: session.storageMode,
        storageKey: session.storageKey,
        remuxStatus: 'none',
        remuxKey: null,
        remuxSizeBytes: 0,
        remuxError: null,
        createdAt: Date.now(),
      };

      db.insertVideo(video);
      db.setUploadStatus(session.id, 'completed');

      res.status(201).json({ video: serializeVideo(video) });
    } catch (err) {
      const { status, message } = getHttpError(err);
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/uploads/:id/abort', requireUploadAuth, async (req: Request, res: Response) => {
    const uploadId = req.params.id;
    if (!isValidUuid(uploadId)) {
      res.status(400).json({ error: 'Invalid upload ID.' });
      return;
    }
    const session = db.getUpload(uploadId);
    if (!session || session.status !== 'uploading') {
      res.json({ ok: true });
      return;
    }

    try {
      const storage = getStorage(session.storageMode);
      await storage.abortMultipart(session);
      db.setUploadStatus(session.id, 'aborted');
      res.json({ ok: true });
    } catch (err) {
      const { status, message } = getHttpError(err);
      res.status(status).json({ error: message });
    }
  });

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found.' });
  });

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err && typeof err === 'object' && 'type' in err && (err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON body.' });
      return;
    }
    next(err);
  });

  const distDir = path.resolve(process.cwd(), 'dist');
  const publicDir = path.resolve(process.cwd(), 'public');
  const rootIndex = path.resolve(process.cwd(), 'index.html');

  if (config.nodeEnv === 'production' && fs.existsSync(distDir)) {
    app.use(express.static(distDir, { etag: true, maxAge: '1h' }));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    if (fs.existsSync(publicDir)) {
      app.use(express.static(publicDir, { etag: true, maxAge: 0 }));
    }
    app.get('*', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(rootIndex);
    });
  }

  return { app, db };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isMain) {
  createApp()
    .then(({ app }) => {
      app.listen(config.port, '0.0.0.0', () => {
        const modeLabel = config.r2.enabled ? 'Cloudflare R2' : 'Single-server local disk';
        console.log(`Server listening on http://0.0.0.0:${config.port} (storage: ${modeLabel})`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });
}
