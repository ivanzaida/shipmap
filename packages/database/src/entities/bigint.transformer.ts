import type { ValueTransformer } from 'typeorm';

/**
 * Maps PostgreSQL bigint (returned as a string by `pg`) to a JS number. Values
 * stored through this transformer must stay within Number.MAX_SAFE_INTEGER.
 */
export const bigintNumber: ValueTransformer = {
  to: (value: number | null | undefined) => value,
  from: (value: string | null): number | null => {
    if (value === null) {
      return null;
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) {
      throw new RangeError(`bigint ${value} exceeds the safe integer range`);
    }
    return parsed;
  },
};
