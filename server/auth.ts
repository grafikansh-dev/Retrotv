import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from './config.ts';

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

export function verifyPassword(candidate: string, expected: string): boolean {
  if (typeof candidate !== 'string' || typeof expected !== 'string') {
    return false;
  }
  const a = sha256(candidate);
  const b = sha256(expected);
  return crypto.timingSafeEqual(a, b);
}

export function createUploadToken(
  secret = config.sessionSecret,
  ttlSeconds = config.tokenTtlSeconds,
  nowMs = Date.now()
): string {
  const payload = Buffer.from(
    JSON.stringify({
      scope: 'upload',
      exp: Math.floor(nowMs / 1000) + ttlSeconds,
      nonce: crypto.randomBytes(12).toString('hex'),
    }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyUploadToken(
  token: string,
  secret = config.sessionSecret,
  nowMs = Date.now()
): boolean {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payload, sig] = parts;
  if (!payload || !sig) return false;

  const expectedSig = crypto.createHmac('sha256', secret).update(payload).digest();
  let actualSig: Buffer;
  try {
    actualSig = Buffer.from(sig, 'base64url');
  } catch {
    return false;
  }
  if (actualSig.length !== expectedSig.length) return false;
  if (!crypto.timingSafeEqual(actualSig, expectedSig)) return false;

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      scope?: string;
      exp?: number;
    };
    if (parsed.scope !== 'upload') return false;
    if (typeof parsed.exp !== 'number') return false;
    return parsed.exp > Math.floor(nowMs / 1000);
  } catch {
    return false;
  }
}

export function getClientIp(req: Request): string {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  return String(ip);
}

export function requireUploadAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Upload password required.' });
    return;
  }
  const token = header.slice(7).trim();
  if (!verifyUploadToken(token)) {
    res.status(401).json({ error: 'Upload session expired. Enter password again.' });
    return;
  }
  next();
}
