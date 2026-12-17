import { describe, expect, it } from 'vitest';
import {
  EMAIL_MAX_ATTEMPTS,
  EMAIL_RETRY_DELAYS_SECONDS,
  isPermanentSmtpFailure,
  nextEmailAttemptAt,
} from './email';

describe('nextEmailAttemptAt', () => {
  const failedAt = new Date('2026-12-17T12:00:00.000Z');

  it('backs off and gives up after six attempts within about 30 minutes', () => {
    expect(EMAIL_MAX_ATTEMPTS).toBe(6);
    expect(nextEmailAttemptAt(1, failedAt)?.toISOString()).toBe('2026-12-17T12:01:00.000Z');
    expect(nextEmailAttemptAt(5, failedAt)?.toISOString()).toBe('2026-12-17T12:15:00.000Z');
    expect(nextEmailAttemptAt(6, failedAt)).toBeNull();
    expect(nextEmailAttemptAt(9, failedAt)).toBeNull();
    const total = EMAIL_RETRY_DELAYS_SECONDS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBeLessThanOrEqual(30 * 60);
  });

  it('rejects attempt counts that are not positive integers', () => {
    expect(() => nextEmailAttemptAt(0, failedAt)).toThrow(RangeError);
    expect(() => nextEmailAttemptAt(1.5, failedAt)).toThrow(RangeError);
  });
});

describe('isPermanentSmtpFailure', () => {
  it('treats only 5xx replies as permanent', () => {
    expect(isPermanentSmtpFailure(550)).toBe(true);
    expect(isPermanentSmtpFailure(421)).toBe(false);
    expect(isPermanentSmtpFailure(undefined)).toBe(false);
  });
});
