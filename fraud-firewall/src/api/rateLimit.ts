import type { FirewallConfig } from "../core/types.js";

export const DEFAULT_REQUESTS_PER_MINUTE = 60;
export const DEFAULT_BURST = 20;

interface Bucket {
  tokens: number;
  lastRefill: number;
}

/**
 * Per-API-key token bucket. Limits come from firewall.json under
 * server.rate_limit (defaults: 60 requests/minute, burst of 20).
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(config: FirewallConfig) {
    const limit = config.server.rate_limit;
    this.capacity = limit?.burst ?? DEFAULT_BURST;
    const perMinute = limit?.requests_per_minute ?? DEFAULT_REQUESTS_PER_MINUTE;
    this.refillPerMs = perMinute / 60_000;
  }

  /**
   * Consume one token for `keyId`. Returns the number of seconds to wait
   * before retrying when the bucket is empty, or 0 when allowed.
   */
  consume(keyId: string, now = Date.now()): number {
    let bucket = this.buckets.get(keyId);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefill: now };
      this.buckets.set(keyId, bucket);
    }
    const elapsed = now - bucket.lastRefill;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed * this.refillPerMs);
    bucket.lastRefill = now;
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.max(1, Math.ceil((1 - bucket.tokens) / this.refillPerMs / 1000));
  }
}
