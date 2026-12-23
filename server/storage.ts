import crypto from 'node:crypto';
import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import type { Readable } from 'node:stream';
import type { Request, Response } from 'express';
import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  ListPartsCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config, ensureDataDirectories } from './config.ts';
import type { StorageMode, UploadSessionRecord } from './db.ts';
import { expectedPartSize, parseRangeHeader, resolveInside } from './validation.ts';

export interface UploadedPartInfo {
  partNumber: number;
  size: number;
  etag: string;
}

export interface StorageProvider {
  readonly mode: StorageMode;
  createMultipart(key: string, mimeType: string): Promise<{ providerUploadId: string | null }>;
  getPresignedPartUrl?(
    session: UploadSessionRecord,
    partNumber: number
  ): Promise<string>;
  writeLocalPart?(
    session: UploadSessionRecord,
    partNumber: number,
    req: Request
  ): Promise<UploadedPartInfo>;
  listParts(session: UploadSessionRecord): Promise<UploadedPartInfo[]>;
  completeMultipart(
    session: UploadSessionRecord,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<{ finalSize: number }>;
  abortMultipart(session: UploadSessionRecord): Promise<void>;
  serveStream(
    key: string,
    mimeType: string,
    req: Request,
    res: Response
  ): Promise<void>;
  downloadToFile(key: string, destPath: string): Promise<void>;
  uploadFromFile(key: string, srcPath: string, mimeType: string): Promise<number>;
  getLocalFilePath?(key: string): string;
}

function partFileName(partNumber: number): string {
  return `part-${String(partNumber).padStart(6, '0')}`;
}

export class LocalStorageProvider implements StorageProvider {
  readonly mode: StorageMode = 'local';

  constructor() {
    ensureDataDirectories();
  }

  private getKeyBaseAndSub(key: string): { base: string; sub: string } {
    if (key.startsWith('videos/')) {
      return { base: config.videosDir, sub: key.slice('videos/'.length) };
    }
    if (key.startsWith('remux/')) {
      return { base: config.remuxDir, sub: key.slice('remux/'.length) };
    }
    throw new Error('Invalid storage key prefix');
  }

  getLocalFilePath(key: string): string {
    const { base, sub } = this.getKeyBaseAndSub(key);
    return resolveInside(base, sub);
  }

  private getSessionDir(uploadId: string): string {
    return resolveInside(config.uploadsDir, uploadId);
  }

  async createMultipart(key: string): Promise<{ providerUploadId: string | null }> {
    this.getLocalFilePath(key);
    return { providerUploadId: null };
  }

  async writeLocalPart(
    session: UploadSessionRecord,
    partNumber: number,
    req: Request
  ): Promise<UploadedPartInfo> {
    const sessionDir = this.getSessionDir(session.id);
    await fs.promises.mkdir(sessionDir, { recursive: true });

    const expectedBytes = expectedPartSize(
      session.sizeBytes,
      session.partSizeBytes,
      partNumber,
      session.totalParts
    );
    const tempPath = resolveInside(sessionDir, `${partFileName(partNumber)}.tmp-${Date.now()}`);
    const finalPath = resolveInside(sessionDir, partFileName(partNumber));

    const hash = crypto.createHash('md5');
    let received = 0;
    const out = fs.createWriteStream(tempPath);

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          out.destroy();
          reject(err);
        };

        req.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > expectedBytes) {
            req.pause();
            fail(Object.assign(new Error('Chunk size exceeds expected part size.'), { statusCode: 400 }));
            return;
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            req.pause();
            out.once('drain', () => req.resume());
          }
        });

        req.on('aborted', () => fail(Object.assign(new Error('Upload interrupted.'), { statusCode: 499 })));
        req.on('error', (err) => fail(err));
        out.on('error', (err) => fail(err));
        req.on('end', () => {
          if (settled) return;
          out.end(() => {
            if (settled) return;
            settled = true;
            resolve();
          });
        });
      });

      if (received !== expectedBytes) {
        await fs.promises.rm(tempPath, { force: true });
        throw Object.assign(
          new Error(`Incomplete chunk: expected ${expectedBytes} bytes, received ${received}.`),
          { statusCode: 400 }
        );
      }

      const etag = `"${hash.digest('hex')}"`;
      await fs.promises.rename(tempPath, finalPath);
      await fs.promises.writeFile(resolveInside(sessionDir, `${partFileName(partNumber)}.etag`), etag, 'utf8');

      return { partNumber, size: received, etag };
    } catch (err) {
      await fs.promises.rm(tempPath, { force: true });
      throw err;
    }
  }

  async listParts(session: UploadSessionRecord): Promise<UploadedPartInfo[]> {
    const sessionDir = this.getSessionDir(session.id);
    if (!fs.existsSync(sessionDir)) return [];

    const entries = await fs.promises.readdir(sessionDir);
    const parts: UploadedPartInfo[] = [];

    for (const entry of entries) {
      const match = /^part-(\d{6})$/.exec(entry);
      if (!match) continue;
      const partNumber = Number.parseInt(match[1], 10);
      const partPath = resolveInside(sessionDir, entry);
      const stat = await fs.promises.stat(partPath);
      const expectedBytes = expectedPartSize(
        session.sizeBytes,
        session.partSizeBytes,
        partNumber,
        session.totalParts
      );
      if (stat.size !== expectedBytes) continue;

      let etag = `"local-${partNumber}-${stat.size}"`;
      const etagPath = resolveInside(sessionDir, `${entry}.etag`);
      if (fs.existsSync(etagPath)) {
        etag = (await fs.promises.readFile(etagPath, 'utf8')).trim();
      }
      parts.push({ partNumber, size: stat.size, etag });
    }

    parts.sort((a, b) => a.partNumber - b.partNumber);
    return parts;
  }

  async completeMultipart(session: UploadSessionRecord): Promise<{ finalSize: number }> {
    const sessionDir = this.getSessionDir(session.id);
    const finalPath = this.getLocalFilePath(session.storageKey);
    const tempFinalPath = `${finalPath}.assembling`;

    for (let i = 1; i <= session.totalParts; i++) {
      const partPath = resolveInside(sessionDir, partFileName(i));
      if (!fs.existsSync(partPath)) {
        throw Object.assign(new Error(`Missing upload part ${i}.`), { statusCode: 400 });
      }
      const stat = await fs.promises.stat(partPath);
      const expected = expectedPartSize(
        session.sizeBytes,
        session.partSizeBytes,
        i,
        session.totalParts
      );
      if (stat.size !== expected) {
        throw Object.assign(new Error(`Corrupted upload part ${i}.`), { statusCode: 400 });
      }
    }

    await fs.promises.mkdir(config.videosDir, { recursive: true });

    try {
      const out = fs.createWriteStream(tempFinalPath);
      for (let i = 1; i <= session.totalParts; i++) {
        const partPath = resolveInside(sessionDir, partFileName(i));
        await new Promise<void>((resolve, reject) => {
          const inp = fs.createReadStream(partPath, { highWaterMark: 1024 * 1024 });
          inp.on('error', reject);
          out.on('error', reject);
          inp.on('end', resolve);
          inp.pipe(out, { end: false });
        });
      }
      await new Promise<void>((resolve, reject) => {
        out.on('error', reject);
        out.end(() => resolve());
      });

      const finalStat = await fs.promises.stat(tempFinalPath);
      if (finalStat.size !== session.sizeBytes) {
        throw new Error('Assembled file size mismatch.');
      }

      await fs.promises.rename(tempFinalPath, finalPath);
      await fs.promises.rm(sessionDir, { recursive: true, force: true });
      return { finalSize: finalStat.size };
    } catch (err) {
      await fs.promises.rm(tempFinalPath, { force: true });
      throw err;
    }
  }

  async abortMultipart(session: UploadSessionRecord): Promise<void> {
    const sessionDir = this.getSessionDir(session.id);
    await fs.promises.rm(sessionDir, { recursive: true, force: true });
  }

  async serveStream(key: string, mimeType: string, req: Request, res: Response): Promise<void> {
    const filePath = this.getLocalFilePath(key);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Video file not found.' });
      return;
    }

    const stat = await fs.promises.stat(filePath);
    const totalSize = stat.size;
    const rangeResult = parseRangeHeader(req.headers.range, totalSize);

    res.setHeader('Content-Type', mimeType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (rangeResult.kind === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${totalSize}`);
      res.status(416).end();
      return;
    }

    if (rangeResult.kind === 'ok') {
      const { start, end } = rangeResult.range;
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
      res.setHeader('Content-Length', String(chunkSize));
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end, highWaterMark: 256 * 1024 });
      stream.on('error', () => {
        if (!res.headersSent) res.status(500).end();
        else res.destroy();
      });
      res.on('close', () => stream.destroy());
      stream.pipe(res);
      return;
    }

    res.status(200);
    res.setHeader('Content-Length', String(totalSize));
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath, { highWaterMark: 256 * 1024 });
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }

  async downloadToFile(key: string, destPath: string): Promise<void> {
    const srcPath = this.getLocalFilePath(key);
    await fs.promises.copyFile(srcPath, destPath);
  }

  async uploadFromFile(key: string, srcPath: string): Promise<number> {
    const destPath = this.getLocalFilePath(key);
    await fs.promises.rename(srcPath, destPath).catch(async () => {
      await fs.promises.copyFile(srcPath, destPath);
      await fs.promises.rm(srcPath, { force: true });
    });
    const stat = await fs.promises.stat(destPath);
    return stat.size;
  }
}

export class R2StorageProvider implements StorageProvider {
  readonly mode: StorageMode = 'r2';
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly publicUrl: string;

  constructor() {
    this.bucket = config.r2.bucket;
    this.publicUrl = config.r2.publicUrl;
    this.client = new S3Client({
      region: config.r2.region,
      endpoint: config.r2.endpoint,
      credentials: {
        accessKeyId: config.r2.accessKeyId,
        secretAccessKey: config.r2.secretAccessKey,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    });
  }

  async createMultipart(key: string, mimeType: string): Promise<{ providerUploadId: string }> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: mimeType,
      })
    );
    if (!out.UploadId) {
      throw new Error('Cloud storage did not return an upload ID.');
    }
    return { providerUploadId: out.UploadId };
  }

  async getPresignedPartUrl(session: UploadSessionRecord, partNumber: number): Promise<string> {
    if (!session.providerUploadId) {
      throw new Error('Missing cloud multipart upload ID.');
    }
    const cmd = new UploadPartCommand({
      Bucket: this.bucket,
      Key: session.storageKey,
      UploadId: session.providerUploadId,
      PartNumber: partNumber,
    });
    return getSignedUrl(this.client, cmd, { expiresIn: 900 });
  }

  async listParts(session: UploadSessionRecord): Promise<UploadedPartInfo[]> {
    if (!session.providerUploadId) return [];
    const collected: UploadedPartInfo[] = [];
    let marker: string | undefined;

    for (;;) {
      const out = await this.client.send(
        new ListPartsCommand({
          Bucket: this.bucket,
          Key: session.storageKey,
          UploadId: session.providerUploadId,
          PartNumberMarker: marker,
        })
      );
      for (const part of out.Parts || []) {
        if (part.PartNumber && part.ETag && typeof part.Size === 'number') {
          collected.push({
            partNumber: part.PartNumber,
            size: part.Size,
            etag: part.ETag,
          });
        }
      }
      if (!out.IsTruncated || !out.NextPartNumberMarker) break;
      marker = out.NextPartNumberMarker;
    }

    collected.sort((a, b) => a.partNumber - b.partNumber);
    return collected;
  }

  async completeMultipart(
    session: UploadSessionRecord,
    parts: Array<{ partNumber: number; etag: string }>
  ): Promise<{ finalSize: number }> {
    if (!session.providerUploadId) {
      throw new Error('Missing cloud multipart upload ID.');
    }
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.bucket,
        Key: session.storageKey,
        UploadId: session.providerUploadId,
        MultipartUpload: {
          Parts: sorted.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      })
    );

    const head = await this.client.send(
      new HeadObjectCommand({
        Bucket: this.bucket,
        Key: session.storageKey,
      })
    );
    return { finalSize: Number(head.ContentLength || session.sizeBytes) };
  }

  async abortMultipart(session: UploadSessionRecord): Promise<void> {
    if (!session.providerUploadId) return;
    await this.client
      .send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: session.storageKey,
          UploadId: session.providerUploadId,
        })
      )
      .catch(() => {});
  }

  async serveStream(key: string, mimeType: string, _req: Request, res: Response): Promise<void> {
    if (this.publicUrl) {
      const encodedKey = key.split('/').map(encodeURIComponent).join('/');
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(302, `${this.publicUrl}/${encodedKey}`);
      return;
    }
    const url = await getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: mimeType,
      }),
      { expiresIn: 7200 }
    );
    res.setHeader('Cache-Control', 'no-store');
    res.redirect(302, url);
  }

  async downloadToFile(key: string, destPath: string): Promise<void> {
    const out = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
      })
    );
    if (!out.Body) {
      throw new Error('Empty response from cloud storage.');
    }
    await pipeline(out.Body as Readable, fs.createWriteStream(destPath));
  }

  async uploadFromFile(key: string, srcPath: string, mimeType: string): Promise<number> {
    const stat = await fs.promises.stat(srcPath);
    const partSize = 16 * 1024 * 1024;

    if (stat.size <= partSize) {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          ContentType: mimeType,
          ContentLength: stat.size,
          Body: fs.createReadStream(srcPath),
        })
      );
      return stat.size;
    }

    const created = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: mimeType,
      })
    );
    const uploadId = created.UploadId;
    if (!uploadId) throw new Error('Failed to start cloud upload for remuxed MP4.');

    const parts: Array<{ PartNumber: number; ETag: string }> = [];
    const totalParts = Math.ceil(stat.size / partSize);

    try {
      for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
        const start = (partNumber - 1) * partSize;
        const end = Math.min(start + partSize - 1, stat.size - 1);
        const out = await this.client.send(
          new UploadPartCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumber: partNumber,
            ContentLength: end - start + 1,
            Body: fs.createReadStream(srcPath, { start, end }),
          })
        );
        if (!out.ETag) throw new Error(`Missing ETag for remux part ${partNumber}.`);
        parts.push({ PartNumber: partNumber, ETag: out.ETag });
      }
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: parts },
        })
      );
      return stat.size;
    } catch (err) {
      await this.client
        .send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
          })
        )
        .catch(() => {});
      throw err;
    }
  }
}
