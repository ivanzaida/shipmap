import { createHash } from 'node:crypto';

/** Basis points: 0 = nobody, 10000 = everyone. Never floats (HANDOVER §8). */
export const MAX_BPS = 10000;

export function isValidBps(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_BPS;
}

/**
 * Deterministic cohort bucket in [0, 10000) for an installation within one
 * rollout (HANDOVER §8):
 *
 *   input  = UTF8("shipmap-rollout-v1:" + rolloutId + ":" + cohortSalt + ":" + installationId)
 *   bucket = uint64_be(SHA256(input)[0..8]) % 10000
 *
 * IDs are canonical lowercase UUID text; the salt is base64url. The same
 * inputs always give the same bucket, so cohorts never reshuffle between polls
 * or percentage changes, and raising the percentage only adds installations.
 */
export function cohortBucket(
  rolloutId: string,
  cohortSalt: string,
  installationId: string,
): number {
  const digest = createHash('sha256')
    .update(`shipmap-rollout-v1:${rolloutId}:${cohortSalt}:${installationId}`, 'utf8')
    .digest();
  return Number(digest.readBigUInt64BE(0) % BigInt(MAX_BPS));
}

export function isInCohort(bucket: number, percentageBps: number): boolean {
  if (!isValidBps(percentageBps)) {
    throw new RangeError(`percentageBps must be an integer in [0, ${MAX_BPS}]`);
  }
  return bucket < percentageBps;
}
