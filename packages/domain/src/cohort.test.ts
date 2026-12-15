import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cohortBucket, isInCohort } from './cohort';

const rolloutId = '9b2f3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const salt = 'q1w2e3r4t5y6u7i8o9p0aa';
const installations = Array.from({ length: 20000 }, () => randomUUID());
const buckets = installations.map((id) => cohortBucket(rolloutId, salt, id));

describe('cohortBucket', () => {
  it('is deterministic and within [0, 10000)', () => {
    const id = installations[0] ?? '';
    expect(cohortBucket(rolloutId, salt, id)).toBe(cohortBucket(rolloutId, salt, id));
    expect(
      buckets.every((bucket) => Number.isInteger(bucket) && bucket >= 0 && bucket < 10000),
    ).toBe(true);
  });

  it('depends on the rollout and the salt (fresh cohorts per rollout)', () => {
    const otherRollout = installations.map((id) => cohortBucket(randomUUID(), salt, id));
    const otherSalt = installations.map((id) =>
      cohortBucket(rolloutId, randomBytes(16).toString('base64url'), id),
    );
    const same = (a: number[]) => a.filter((bucket, index) => bucket === buckets[index]).length;
    expect(same(otherRollout)).toBeLessThan(50);
    expect(same(otherSalt)).toBeLessThan(50);
  });
});

describe('isInCohort', () => {
  it('includes nobody at 0 bps and everybody at 10000 bps', () => {
    expect(buckets.some((bucket) => isInCohort(bucket, 0))).toBe(false);
    expect(buckets.every((bucket) => isInCohort(bucket, 10000))).toBe(true);
  });

  it('only ever adds installations when the percentage increases', () => {
    const steps = [0, 1, 100, 500, 1500, 3000, 5000, 9999, 10000];
    for (let index = 1; index < steps.length; index += 1) {
      const lower = steps[index - 1] ?? 0;
      const higher = steps[index] ?? 0;
      for (const bucket of buckets) {
        if (isInCohort(bucket, lower)) {
          expect(isInCohort(bucket, higher)).toBe(true);
        }
      }
    }
  });

  it('selects roughly the requested share of a large population', () => {
    for (const bps of [500, 1000, 5000]) {
      const share = buckets.filter((bucket) => isInCohort(bucket, bps)).length / buckets.length;
      expect(Math.abs(share - bps / 10000)).toBeLessThan(0.02);
    }
  });

  it('rejects non-integer or out-of-range percentages', () => {
    expect(() => isInCohort(1, -1)).toThrow(RangeError);
    expect(() => isInCohort(1, 10001)).toThrow(RangeError);
    expect(() => isInCohort(1, 12.5)).toThrow(RangeError);
  });
});
