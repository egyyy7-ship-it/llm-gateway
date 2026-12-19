/**
 * Token-bucket rate limiter, one bucket per API key. Capacity = requests per minute; the bucket
 * refills continuously, so short bursts are allowed while the average stays within the limit.
 * (In-memory: per gateway instance. A multi-instance deployment would back this with Redis.)
 */
interface Bucket {
  tokens: number;
  updatedAt: number;
}

export interface RateDecision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(private readonly now: () => number = Date.now) {}

  take(key: string, requestsPerMinute: number): RateDecision {
    const now = this.now();
    const ratePerMs = requestsPerMinute / 60_000;
    const bucket = this.buckets.get(key) ?? { tokens: requestsPerMinute, updatedAt: now };
    bucket.tokens = Math.min(
      requestsPerMinute,
      bucket.tokens + (now - bucket.updatedAt) * ratePerMs,
    );
    bucket.updatedAt = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return { allowed: true, remaining: Math.floor(bucket.tokens), retryAfterMs: 0 };
    }
    return {
      allowed: false,
      remaining: 0,
      retryAfterMs: Math.ceil((1 - bucket.tokens) / ratePerMs),
    };
  }
}
