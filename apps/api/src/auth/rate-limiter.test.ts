import { InMemoryRateLimiter } from './rate-limiter';

describe('InMemoryRateLimiter', () => {
  it('allows up to the limit within a window and resets afterwards', async () => {
    let now = 0;
    const limiter = new InMemoryRateLimiter(() => now);

    expect(await limiter.consume('k', 2, 10)).toBe(true);
    expect(await limiter.consume('k', 2, 10)).toBe(true);
    expect(await limiter.consume('k', 2, 10)).toBe(false);
    expect(await limiter.consume('other', 2, 10)).toBe(true);

    now = 10_000;
    expect(await limiter.consume('k', 2, 10)).toBe(true);
  });

  it('charges a cost per call and rejects invalid costs', async () => {
    const limiter = new InMemoryRateLimiter(() => 0);
    expect(await limiter.consume('k', 10, 60, 6)).toBe(true);
    expect(await limiter.consume('k', 10, 60, 4)).toBe(true);
    expect(await limiter.consume('k', 10, 60, 1)).toBe(false);
    expect(await limiter.consume('big', 10, 60, 11)).toBe(false);
    for (const cost of [0, -1, 1.5, Number.NaN]) {
      await expect(limiter.consume('k', 10, 60, cost)).rejects.toThrow(RangeError);
    }
  });

  it('reports the seconds left in the current window', async () => {
    let now = 0;
    const limiter = new InMemoryRateLimiter(() => now);
    expect(await limiter.secondsUntilReset('k')).toBeNull();
    await limiter.consume('k', 1, 60);
    now = 500;
    expect(await limiter.secondsUntilReset('k')).toBe(60);
    now = 59_001;
    expect(await limiter.secondsUntilReset('k')).toBe(1);
    now = 60_000;
    expect(await limiter.secondsUntilReset('k')).toBeNull();
  });
});
