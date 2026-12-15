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
});
