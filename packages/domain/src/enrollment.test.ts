import { describe, expect, it } from 'vitest';
import { enrollmentTokenStatus, type EnrollmentTokenState } from './enrollment';

describe('enrollmentTokenStatus', () => {
  const now = new Date('2026-12-18T12:00:00Z');
  const base: EnrollmentTokenState = {
    revokedAt: null,
    expiresAt: null,
    maxUses: null,
    useCount: 0,
  };

  it('is active without expiry or limit, however often it was used', () => {
    expect(enrollmentTokenStatus({ ...base, useCount: 10_000 }, now)).toBe('active');
  });

  it('expires at the expiry instant, not after it', () => {
    expect(enrollmentTokenStatus({ ...base, expiresAt: new Date(now.getTime() + 1) }, now)).toBe(
      'active',
    );
    expect(enrollmentTokenStatus({ ...base, expiresAt: now }, now)).toBe('expired');
  });

  it('is used up once the count reaches the limit', () => {
    expect(enrollmentTokenStatus({ ...base, maxUses: 3, useCount: 2 }, now)).toBe('active');
    expect(enrollmentTokenStatus({ ...base, maxUses: 3, useCount: 3 }, now)).toBe('used_up');
  });

  it('names revocation first, then expiry, then exhaustion', () => {
    const everything = {
      revokedAt: now,
      expiresAt: new Date(0),
      maxUses: 1,
      useCount: 1,
    };
    expect(enrollmentTokenStatus(everything, now)).toBe('revoked');
    expect(enrollmentTokenStatus({ ...everything, revokedAt: null }, now)).toBe('expired');
    expect(enrollmentTokenStatus({ ...everything, revokedAt: null, expiresAt: null }, now)).toBe(
      'used_up',
    );
  });
});
