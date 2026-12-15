import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cohortBucket, isInCohort } from './cohort';

interface CohortVectors {
  cases: {
    rolloutId: string;
    cohortSalt: string;
    installationId: string;
    bucket: number;
    eligibleAt: Record<string, boolean>;
  }[];
}

const vectors = JSON.parse(
  readFileSync(join(__dirname, '../../../docs/test-vectors/cohort-v1.json'), 'utf8'),
) as CohortVectors;

describe('cohort v1 shared test vectors', () => {
  it('has vectors', () => {
    expect(vectors.cases.length).toBeGreaterThan(0);
  });

  for (const vector of vectors.cases) {
    it(`bucket ${vector.bucket} for ${vector.installationId}`, () => {
      expect(cohortBucket(vector.rolloutId, vector.cohortSalt, vector.installationId)).toBe(
        vector.bucket,
      );
      for (const [bps, eligible] of Object.entries(vector.eligibleAt)) {
        expect(isInCohort(vector.bucket, Number(bps))).toBe(eligible);
      }
    });
  }
});
