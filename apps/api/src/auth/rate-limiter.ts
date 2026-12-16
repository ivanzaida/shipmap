import type Redis from 'ioredis';

export const RATE_LIMITER = Symbol('RATE_LIMITER');

export interface RateLimiter {
  /**
   * Records `cost` units (default 1) against `key`; returns false once the
   * total in the current fixed window exceeds `limit`. Refused units still
   * count, so a caller that keeps retrying stays limited until the window ends.
   */
  consume(key: string, limit: number, windowSeconds: number, cost?: number): Promise<boolean>;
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
}

function isValidCost(cost: number): boolean {
  return Number.isSafeInteger(cost) && cost >= 1;
}

function costError(): RangeError {
  return new RangeError('Rate limiter cost must be a positive integer');
}
