import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  calculatePartLayout,
  checkStorageLimits,
  expectedPartSize,
  getMimeType,
  getSupportedExtension,
  isValidUuid,
  parseRangeHeader,
  resolveInside,
  sanitizeDisplayFilename,
} from './validation.ts';

test('sanitizeDisplayFilename preserves original name and strips paths/control chars', () => {
  assert.equal(sanitizeDisplayFilename('My Movie (2024) 1080p.mkv'), 'My Movie (2024) 1080p.mkv');
  assert.equal(sanitizeDisplayFilename('C:\\Users\\phone\\clip.mp4'), 'clip.mp4');
  assert.equal(sanitizeDisplayFilename('/storage/emulated/0/film.mkv'), 'film.mkv');
  assert.equal(sanitizeDisplayFilename('bad\x00name\n.mp4'), 'badname.mp4');
  assert.equal(sanitizeDisplayFilename(''), null);
  assert.equal(sanitizeDisplayFilename('..'), null);
  assert.equal(sanitizeDisplayFilename(123), null);
});

test('getSupportedExtension and getMimeType only allow mp4 and mkv', () => {
  assert.equal(getSupportedExtension('movie.mp4'), 'mp4');
  assert.equal(getSupportedExtension('MOVIE.MKV'), 'mkv');
  assert.equal(getSupportedExtension('clip.avi'), null);
  assert.equal(getSupportedExtension('script.html'), null);
  assert.equal(getMimeType('mp4'), 'video/mp4');
  assert.equal(getMimeType('mkv'), 'video/x-matroska');
});

test('isValidUuid validates UUID format strictly', () => {
  assert.equal(isValidUuid('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isValidUuid('../etc/passwd'), false);
  assert.equal(isValidUuid('not-a-uuid'), false);
});

test('calculatePartLayout handles 1.3 GB+ files and enforces S3 5MB min & 10000 max parts', () => {
  const onePointThreeGb = Math.round(1.3 * 1024 * 1024 * 1024);
  const layout = calculatePartLayout(onePointThreeGb, 8 * 1024 * 1024);
  assert.equal(layout.partSize, 8 * 1024 * 1024);
  assert.equal(layout.totalParts, Math.ceil(onePointThreeGb / (8 * 1024 * 1024)));

  const minLayout = calculatePartLayout(20 * 1024 * 1024, 1024 * 1024);
  assert.equal(minLayout.partSize, 5 * 1024 * 1024);
  assert.equal(minLayout.totalParts, 4);

  const huge = 200 * 1024 * 1024 * 1024;
  const hugeLayout = calculatePartLayout(huge, 8 * 1024 * 1024, 10000);
  assert.ok(hugeLayout.totalParts <= 10000);
});

test('expectedPartSize computes exact full and trailing part sizes', () => {
  assert.equal(expectedPartSize(100, 30, 1, 4), 30);
  assert.equal(expectedPartSize(100, 30, 3, 4), 30);
  assert.equal(expectedPartSize(100, 30, 4, 4), 10);
  assert.equal(expectedPartSize(100, 30, 5, 4), 0);
});

test('parseRangeHeader handles standard, open-ended, suffix, clamped, and invalid ranges', () => {
  assert.deepEqual(parseRangeHeader(undefined, 1000), { kind: 'none' });
  assert.deepEqual(parseRangeHeader('bytes=0-99', 1000), { kind: 'ok', range: { start: 0, end: 99 } });
  assert.deepEqual(parseRangeHeader('bytes=500-', 1000), { kind: 'ok', range: { start: 500, end: 999 } });
  assert.deepEqual(parseRangeHeader('bytes=-200', 1000), { kind: 'ok', range: { start: 800, end: 999 } });
  assert.deepEqual(parseRangeHeader('bytes=900-5000', 1000), { kind: 'ok', range: { start: 900, end: 999 } });
  assert.deepEqual(parseRangeHeader('bytes=1000-1001', 1000), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=500-200', 1000), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('items=0-5', 1000), { kind: 'unsatisfiable' });
  assert.deepEqual(parseRangeHeader('bytes=abc-def', 1000), { kind: 'unsatisfiable' });
});

test('resolveInside blocks path traversal attempts', () => {
  const base = path.resolve('/tmp/pvs-test-base');
  assert.equal(resolveInside(base, 'video.mp4'), path.join(base, 'video.mp4'));
  assert.throws(() => resolveInside(base, '../secret.txt'));
  assert.throws(() => resolveInside(base, '/etc/passwd'));
});

test('checkStorageLimits enforces file and total storage caps', () => {
  assert.deepEqual(
    checkStorageLimits({ fileSize: 100, usedBytes: 0, maxFileBytes: 0, maxStorageBytes: 0 }),
    { ok: true }
  );
  const badSize = checkStorageLimits({ fileSize: 0, usedBytes: 0, maxFileBytes: 0, maxStorageBytes: 0 });
  assert.equal(badSize.ok, false);
  if (!badSize.ok) assert.equal(badSize.status, 400);

  const tooBig = checkStorageLimits({ fileSize: 500, usedBytes: 0, maxFileBytes: 400, maxStorageBytes: 0 });
  assert.equal(tooBig.ok, false);
  if (!tooBig.ok) assert.equal(tooBig.status, 413);

  const full = checkStorageLimits({ fileSize: 300, usedBytes: 800, maxFileBytes: 0, maxStorageBytes: 1000 });
  assert.equal(full.ok, false);
  if (!full.ok) assert.equal(full.status, 507);
});
