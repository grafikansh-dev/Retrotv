import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { config, ensureDataDirectories } from './config.ts';
import type { VideoDatabase, VideoRecord } from './db.ts';
import type { StorageProvider } from './storage.ts';
import { resolveInside } from './validation.ts';

function runCommand(bin: string, args: string[]): Promise<{ code: number; stderr: string; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 32_768) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      resolve({ code: -1, stdout, stderr: err.message });
    });
    child.on('close', (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

export async function isFfmpegAvailable(): Promise<boolean> {
  const result = await runCommand('ffmpeg', ['-version']);
  return result.code === 0;
}

/**
 * Lossless MKV-to-MP4 remuxing using FFmpeg stream copy (no video or audio re-encoding).
 * Preserves original resolution, bitrate, FPS, and quality, and moves moov atom for fast startup.
 */
export async function remuxMkvLossless(inputPath: string, outputPath: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    inputPath,
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    '-c',
    'copy',
    '-movflags',
    '+faststart',
    outputPath,
  ];

  const result = await runCommand('ffmpeg', args);
  if (result.code === 0) {
    return { ok: true };
  }

  await fs.promises.rm(outputPath, { force: true });

  if (result.code === -1 && /ENOENT/i.test(result.stderr)) {
    return { ok: false, reason: 'FFmpeg is not installed on the server.' };
  }

  return {
    ok: false,
    reason: 'This MKV cannot be converted losslessly to MP4 because its codecs are incompatible with MP4.',
  };
}

export class RemuxService {
  private readonly db: VideoDatabase;
  private readonly getStorage: (mode: 'local' | 'r2') => StorageProvider;
  private readonly inFlight: Map<string, Promise<VideoRecord | null>> = new Map();
  private activeCount = 0;

  constructor(db: VideoDatabase, getStorage: (mode: 'local' | 'r2') => StorageProvider) {
    this.db = db;
    this.getStorage = getStorage;
  }

  async ensureRemux(videoId: string): Promise<VideoRecord | null> {
    const existing = this.db.getVideo(videoId);
    if (!existing) return null;
    if (existing.extension !== 'mkv') return existing;
    if (existing.remuxStatus === 'ready' && existing.remuxKey) return existing;

    const running = this.inFlight.get(videoId);
    if (running) return running;

    if (this.activeCount >= 1) {
      throw Object.assign(new Error('Another video is currently being prepared. Try again shortly.'), {
        statusCode: 503,
      });
    }

    const job = this.runJob(existing).finally(() => {
      this.inFlight.delete(videoId);
      this.activeCount = Math.max(0, this.activeCount - 1);
    });

    this.activeCount += 1;
    this.inFlight.set(videoId, job);
    return job;
  }

  private async runJob(video: VideoRecord): Promise<VideoRecord | null> {
    ensureDataDirectories();
    this.db.updateVideoRemux(video.id, 'processing', null, 0, null);

    const storage = this.getStorage(video.storageMode);
    const tempInput = resolveInside(config.tempDir, `${video.id}-src.mkv`);
    const tempOutput = resolveInside(config.tempDir, `${video.id}-out.mp4`);
    let downloadedTemp = false;

    try {
      let inputPath: string;
      if (video.storageMode === 'local' && storage.getLocalFilePath) {
        inputPath = storage.getLocalFilePath(video.storageKey);
      } else {
        await storage.downloadToFile(video.storageKey, tempInput);
        downloadedTemp = true;
        inputPath = tempInput;
      }

      const result = await remuxMkvLossless(inputPath, tempOutput);
      if (!result.ok) {
        this.db.updateVideoRemux(video.id, 'failed', null, 0, result.reason);
        return this.db.getVideo(video.id);
      }

      const remuxKey = `remux/${video.id}.mp4`;
      const remuxSize = await storage.uploadFromFile(remuxKey, tempOutput, 'video/mp4');
      this.db.updateVideoRemux(video.id, 'ready', remuxKey, remuxSize, null);
      return this.db.getVideo(video.id);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to prepare compatible MP4.';
      this.db.updateVideoRemux(video.id, 'failed', null, 0, message);
      return this.db.getVideo(video.id);
    } finally {
      if (downloadedTemp) {
        await fs.promises.rm(tempInput, { force: true });
      }
      await fs.promises.rm(tempOutput, { force: true });
    }
  }
}
