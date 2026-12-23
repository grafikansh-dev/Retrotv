import path from 'node:path';

export type SupportedExtension = 'mp4' | 'mkv';

export interface ByteRange {
  start: number;
  end: number;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

/**
 * Preserves the original filename for display while stripping directory segments
 * and ASCII control characters.
 */
export function sanitizeDisplayFilename(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/\\/g, '/');
  const base = path.posix.basename(normalized).trim();
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.length > 255) {
    return null;
  }
  return cleaned;
}

export function getSupportedExtension(filename: string): SupportedExtension | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.mp4')) return 'mp4';
  if (lower.endsWith('.mkv')) return 'mkv';
  return null;
}

export function getMimeType(ext: SupportedExtension): string {
  return ext === 'mp4' ? 'video/mp4' : 'video/x-matroska';
}

export function calculatePartLayout(
  fileSize: number,
  preferredPartSize: number,
  maxParts = 10000
): { partSize: number; totalParts: number } {
  const minPartSize = 5 * 1024 * 1024;
  let partSize = Math.max(minPartSize, preferredPartSize);
  if (fileSize <= 0) {
    return { partSize, totalParts: 0 };
  }
  if (Math.ceil(fileSize / partSize) > maxParts) {
    const needed = Math.ceil(fileSize / maxParts);
    const megabyte = 1024 * 1024;
    partSize = Math.ceil(needed / megabyte) * megabyte;
  }
  const totalParts = Math.ceil(fileSize / partSize);
  return { partSize, totalParts };
}

export function expectedPartSize(
  fileSize: number,
  partSize: number,
  partNumber: number,
  totalParts: number
): number {
  if (partNumber < 1 || partNumber > totalParts) return 0;
  if (partNumber < totalParts) return partSize;
  const remainder = fileSize - partSize * (totalParts - 1);
  return Math.max(0, remainder);
}

/**
 * Parses a single HTTP Range header (e.g. "bytes=0-1023", "bytes=500-", "bytes=-500").
 */
export function parseRangeHeader(
  rangeHeader: string | undefined,
  totalSize: number
): { kind: 'none' } | { kind: 'ok'; range: ByteRange } | { kind: 'unsatisfiable' } {
  if (!rangeHeader) return { kind: 'none' };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith('bytes=')) {
    return { kind: 'unsatisfiable' };
  }
  if (totalSize <= 0) {
    return { kind: 'unsatisfiable' };
  }
  const spec = trimmed.slice(6).split(',')[0].trim();
  const dashIndex = spec.indexOf('-');
  if (dashIndex === -1) {
    return { kind: 'unsatisfiable' };
  }

  const startStr = spec.slice(0, dashIndex).trim();
  const endStr = spec.slice(dashIndex + 1).trim();

  if (startStr === '' && endStr === '') {
    return { kind: 'unsatisfiable' };
  }

  if (startStr === '') {
    const suffixLength = Number.parseInt(endStr, 10);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0 || !/^\d+$/.test(endStr)) {
      return { kind: 'unsatisfiable' };
    }
    const start = Math.max(0, totalSize - suffixLength);
    return { kind: 'ok', range: { start, end: totalSize - 1 } };
  }

  if (!/^\d+$/.test(startStr)) {
    return { kind: 'unsatisfiable' };
  }
  const start = Number.parseInt(startStr, 10);
  if (!Number.isFinite(start) || start >= totalSize) {
    return { kind: 'unsatisfiable' };
  }

  if (endStr === '') {
    return { kind: 'ok', range: { start, end: totalSize - 1 } };
  }

  if (!/^\d+$/.test(endStr)) {
    return { kind: 'unsatisfiable' };
  }
  const rawEnd = Number.parseInt(endStr, 10);
  if (!Number.isFinite(rawEnd) || rawEnd < start) {
    return { kind: 'unsatisfiable' };
  }

  return { kind: 'ok', range: { start, end: Math.min(rawEnd, totalSize - 1) } };
}

/**
 * Resolves a filename or subpath strictly inside baseDir, blocking path traversal.
 */
export function resolveInside(baseDir: string, ...segments: string[]): string {
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, ...segments);
  if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Path escapes base directory');
  }
  return resolved;
}

export function checkStorageLimits(params: {
  fileSize: number;
  usedBytes: number;
  maxFileBytes: number;
  maxStorageBytes: number;
}): { ok: true } | { ok: false; status: number; message: string } {
  if (!Number.isSafeInteger(params.fileSize) || params.fileSize <= 0) {
    return { ok: false, status: 400, message: 'Invalid file size.' };
  }
  if (params.maxFileBytes > 0 && params.fileSize > params.maxFileBytes) {
    return { ok: false, status: 413, message: 'File exceeds the maximum allowed size.' };
  }
  if (params.maxStorageBytes > 0 && params.usedBytes + params.fileSize > params.maxStorageBytes) {
    return { ok: false, status: 507, message: 'Storage limit reached. Cannot upload this file.' };
  }
  return { ok: true };
}
