import test from 'node:test';
import assert from 'node:assert/strict';
import { createUploadToken, verifyPassword, verifyUploadToken } from './auth.ts';
import { SlidingWindowRateLimiter } from './rateLimit.ts';

test('verifyPassword matches exact strings in constant time', () => {
  assert.equal(verifyPassword('123', '123'), true);
  assert.equal(verifyPassword('124', '123'), false);
  assert.equal(verifyPassword('12', '123'), false);
  assert.equal(verifyPassword('', '123'), false);
});

test('createUploadToken and verifyUploadToken enforce signature and expiry', () => {
  const secret = 'test-signing-secret';
  const now = 1_700_000_000_000;
  const token = createUploadToken(secret, 60, now);

  assert.equal(verifyUploadToken(token, secret, now + 30_000), true);
  assert.equal(verifyUploadToken(token, secret, now + 61_000), false);
  assert.equal(verifyUploadToken(token, 'wrong-secret', now + 10_000), false);
  assert.equal(verifyUploadToken(token + 'x', secret, now + 10_000), false);
  assert.equal(verifyUploadToken('malformed', secret, now), false);
});

test('SlidingWindowRateLimiter blocks after maxAttempts and resets after window or success', () => {
  const limiter = new SlidingWindowRateLimiter(3, 60_000);
  const t0 = 1_000_000;

  assert.equal(limiter.check('1.2.3.4', t0).allowed, true);
  assert.equal(limiter.recordFailure('1.2.3.4', t0 + 1000).allowed, true);
  assert.equal(limiter.recordFailure('1.2.3.4', t0 + 2000).allowed, true);
  const third = limiter.recordFailure('1.2.3.4', t0 + 3000);
  assert.equal(third.allowed, false);
  assert.ok(third.retryAfterSeconds >= 57 && third.retryAfterSeconds <= 60);

  assert.equal(limiter.check('5.6.7.8', t0 + 3000).allowed, true);
  assert.equal(limiter.check('1.2.3.4', t0 + 62_000).allowed, true);

  limiter.recordFailure('1.2.3.4', t0 + 62_000);
  limiter.recordFailure('1.2.3.4', t0 + 63_000);
  limiter.reset('1.2.3.4');
  assert.equal(limiter.check('1.2.3.4', t0 + 63_000).allowed, true);
});
