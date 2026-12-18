import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { RedisRateLimiter } from './rate-limiter';

const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
const describeRedis = TEST_REDIS_URL ? describe : describe.skip;

/** The production limiter against a real Redis (login, registration and report limits). */
describeRedis('RedisRateLimiter (real Redis)', () => {
  let redis: Redis;
  let limiter: RedisRateLimiter;
  const prefix = `test:${randomUUID()}`;

  beforeAll(() => {
    redis = new Redis(TEST_REDIS_URL ?? '', { lazyConnect: false, maxRetriesPerRequest: 1 });
    limiter = new RedisRateLimiter(redis);
  });

  afterAll(async () => {
    const keys = await redis.keys(`shipmap:ratelimit:${prefix}:*`);
    if (keys.length > 0) {
      await redis.del(...keys);
    }
    await redis.quit();
  });

  it('allows exactly the limit, keys are independent, and the window expires', async () => {
    const key = `${prefix}:window`;
    expect(await limiter.consume(key, 2, 1)).toBe(true);
    expect(await limiter.consume(key, 2, 1)).toBe(true);
    expect(await limiter.consume(key, 2, 1)).toBe(false);
    expect(await limiter.consume(`${prefix}:other`, 2, 1)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(await limiter.consume(key, 2, 1)).toBe(true);
  });

  it('sets the expiry once, so retries do not extend the window', async () => {
    const key = `${prefix}:ttl`;
    await limiter.consume(key, 100, 60);
    await redis.pexpire(`shipmap:ratelimit:${key}`, 5_000);
    await limiter.consume(key, 100, 60);
    const ttl = await redis.pttl(`shipmap:ratelimit:${key}`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(5_000);
  });

  it('reports the seconds left in the window, or null without one', async () => {
    const key = `${prefix}:reset`;
    expect(await limiter.secondsUntilReset(key)).toBeNull();
    await limiter.consume(key, 1, 120);
    const left = await limiter.secondsUntilReset(key);
    expect(left).toBeGreaterThan(110);
    expect(left).toBeLessThanOrEqual(120);
  });

  it('counts concurrent attempts atomically', async () => {
    const key = `${prefix}:concurrent`;
    const results = await Promise.all(
      Array.from({ length: 50 }, () => limiter.consume(key, 10, 60)),
    );
    expect(results.filter(Boolean)).toHaveLength(10);
  });

  it('charges costs with INCRBY', async () => {
    const key = `${prefix}:cost`;
    expect(await limiter.consume(key, 10, 60, 7)).toBe(true);
    expect(await limiter.consume(key, 10, 60, 3)).toBe(true);
    expect(await limiter.consume(key, 10, 60, 1)).toBe(false);
    expect(await redis.get(`shipmap:ratelimit:${key}`)).toBe('11');
  });
});
