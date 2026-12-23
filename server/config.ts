import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const partSizeMb = Math.max(5, parsePositiveInt(process.env.UPLOAD_PART_SIZE_MB, 8));

const r2Endpoint = (process.env.R2_ENDPOINT || '').trim();
const r2Bucket = (process.env.R2_BUCKET || '').trim();
const r2AccessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
const r2SecretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
const r2PublicUrl = (process.env.R2_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const r2Region = (process.env.R2_REGION || 'auto').trim() || 'auto';

const allowedOrigins = (process.env.ALLOWED_ORIGIN || '')
  .split(',')
  .map((item) => item.trim())
  .filter((item) => item.length > 0);

const sessionSecret = (process.env.SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

export const config = {
  port: parsePositiveInt(process.env.PORT, 3000) || 3000,
  nodeEnv: process.env.NODE_ENV || 'development',
  trustProxy: process.env.TRUST_PROXY !== 'false',
  uploadPassword: process.env.UPLOAD_PASSWORD !== undefined && process.env.UPLOAD_PASSWORD !== ''
    ? process.env.UPLOAD_PASSWORD
    : '123',
  isDefaultPassword: !(process.env.UPLOAD_PASSWORD !== undefined && process.env.UPLOAD_PASSWORD !== ''),
  sessionSecret,
  tokenTtlSeconds: 6 * 60 * 60,
  allowedOrigins,
  dataDir,
  dbPath: path.join(dataDir, 'catalog.db'),
  videosDir: path.join(dataDir, 'videos'),
  remuxDir: path.join(dataDir, 'remux'),
  uploadsDir: path.join(dataDir, 'uploads'),
  tempDir: path.join(dataDir, 'tmp'),
  partSizeBytes: partSizeMb * 1024 * 1024,
  maxParts: 10000,
  maxStorageBytes: parsePositiveInt(process.env.MAX_STORAGE_BYTES, 0),
  maxFileBytes: parsePositiveInt(process.env.MAX_FILE_BYTES, 0),
  r2: {
    enabled: Boolean(r2Endpoint && r2Bucket && r2AccessKeyId && r2SecretAccessKey),
    endpoint: r2Endpoint,
    bucket: r2Bucket,
    accessKeyId: r2AccessKeyId,
    secretAccessKey: r2SecretAccessKey,
    publicUrl: r2PublicUrl,
    region: r2Region,
  },
} as const;

export function ensureDataDirectories(): void {
  const dirs = [
    config.dataDir,
    config.videosDir,
    config.remuxDir,
    config.uploadsDir,
    config.tempDir,
  ];
  for (const dir of dirs) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
