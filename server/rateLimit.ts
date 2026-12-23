export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export class SlidingWindowRateLimiter {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly attempts: Map<string, number[]> = new Map();

  constructor(maxAttempts = 5, windowMs = 60_000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  private prune(key: string, now: number): number[] {
    const cutoff = now - this.windowMs;
    const existing = this.attempts.get(key) || [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.attempts.delete(key);
    } else {
      this.attempts.set(key, active);
    }
    return active;
  }

  check(key: string, now = Date.now()): RateLimitResult {
    const active = this.prune(key, now);
    if (active.length >= this.maxAttempts) {
      const oldest = active[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  recordFailure(key: string, now = Date.now()): RateLimitResult {
    const active = this.prune(key, now);
    active.push(now);
    this.attempts.set(key, active);
    if (active.length >= this.maxAttempts) {
      const oldest = active[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }
}
