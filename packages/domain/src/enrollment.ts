/**
 * Enrollment tokens (ADR 0016): an admin-issued secret that registers a new
 * installation straight into one private channel. These rules decide whether
 * a token can still be used; the database enforces the same conditions
 * atomically when a use is counted.
 */

export const ENROLLMENT_TOKEN_STATUSES = ['active', 'revoked', 'expired', 'used_up'] as const;
export type EnrollmentTokenStatus = (typeof ENROLLMENT_TOKEN_STATUSES)[number];

/** Upper bounds accepted when a token is created. */
export const ENROLLMENT_TOKEN_MAX_USES = 1_000_000;
export const ENROLLMENT_TOKEN_MAX_DAYS = 365;

export interface EnrollmentTokenState {
  revokedAt: Date | null;
  expiresAt: Date | null;
  maxUses: number | null;
  useCount: number;
}

/**
 * Revocation wins over expiry, and expiry over exhaustion, so the status an
 * administrator sees names the most deliberate reason first.
 */
export function enrollmentTokenStatus(
  token: EnrollmentTokenState,
  now: Date,
): EnrollmentTokenStatus {
  if (token.revokedAt) {
    return 'revoked';
  }
  if (token.expiresAt && token.expiresAt.getTime() <= now.getTime()) {
    return 'expired';
  }
  if (token.maxUses !== null && token.useCount >= token.maxUses) {
    return 'used_up';
  }
  return 'active';
}
