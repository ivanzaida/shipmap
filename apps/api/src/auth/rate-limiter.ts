import type Redis from 'ioredis';

export const RATE_LIMITER = Symbol('RATE_LIMITER');

export interface RateLimiter {
  /**
   * Records `cost` units (default 1) against `key`; returns false once the
   * total in the current fixed window exceeds `limit`. Refused units still
   * count, so a caller that keeps retrying stays limited until the window ends.
   */
  consume(key: string, limit: number, windowSeconds: number, cost?: number): Promise<boolean>;
  /** Seconds until `key`'s current window ends, or null when it has none. */
  secondsUntilReset(key: string): Promise<number | null>;
}

/** Fixed-window counter in Redis. Redis is scheduling/limiting state only. */
export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async consume(key: string, limit: number, windowSeconds: number, cost = 1): Promise<boolean> {
    if (!isValidCost(cost)) {
      throw costError();
    }
    const redisKey = `shipmap:ratelimit:${key}`;
    // INCRBY and EXPIRE NX run atomically: the window starts at the first unit
    // and later units never extend it.
    const results = await this.redis
      .multi()
      .incrby(redisKey, cost)
      .expire(redisKey, windowSeconds, 'NX')
      .exec();
    const first = results?.[0];
    if (!first || first[0]) {
      throw first?.[0] ?? new Error('Rate limiter transaction failed');
    }
    const count = Number(first[1]);
    return count <= limit;
  }

  async secondsUntilReset(key: string): Promise<number | null> {
    // -2: no such key, -1: no expiry (never set by consume).
    const ttl = await this.redis.ttl(`shipmap:ratelimit:${key}`);
    return ttl >= 0 ? ttl : null;
  }
}

/** Process-local limiter for tests and single-process tools. */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  consume(key: string, limit: number, windowSeconds: number, cost = 1): Promise<boolean> {
    if (!isValidCost(cost)) {
      return Promise.reject(costError());
    }
    const now = this.now();
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      this.windows.set(key, { count: cost, resetAt: now + windowSeconds * 1000 });
      return Promise.resolve(cost <= limit);
    }
    current.count += cost;
    return Promise.resolve(current.count <= limit);
  }

  secondsUntilReset(key: string): Promise<number | null> {
    const current = this.windows.get(key);
    const remaining = current ? current.resetAt - this.now() : 0;
    return Promise.resolve(remaining > 0 ? Math.ceil(remaining / 1000) : null);
  }
}

function isValidCost(cost: number): boolean {
  return Number.isSafeInteger(cost) && cost >= 1;
}

function costError(): RangeError {
  return new RangeError('Rate limiter cost must be a positive integer');
}
