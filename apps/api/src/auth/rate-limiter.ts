import type Redis from 'ioredis';

export const RATE_LIMITER = Symbol('RATE_LIMITER');

export interface RateLimiter {
  /** Records one attempt; returns false once `limit` is exceeded in the window. */
  consume(key: string, limit: number, windowSeconds: number): Promise<boolean>;
}

/** Fixed-window counter in Redis. Redis is scheduling/limiting state only. */
export class RedisRateLimiter implements RateLimiter {
  constructor(private readonly redis: Redis) {}

  async consume(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const redisKey = `shipmap:ratelimit:${key}`;
    const results = await this.redis
      .multi()
      .incr(redisKey)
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

  consume(key: string, limit: number, windowSeconds: number): Promise<boolean> {
    const now = this.now();
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + windowSeconds * 1000 });
      return Promise.resolve(1 <= limit);
    }
    current.count += 1;
    return Promise.resolve(current.count <= limit);
  }
}
