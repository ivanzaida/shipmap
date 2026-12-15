import { describe, expect, it } from 'vitest';
import {
  mergeAttempt,
  normalizeOccurredAt,
  rateBps,
  terminalOutcome,
  type AttemptProjection,
  type AttemptReport,
  type UpdateAttemptState,
} from './telemetry';

const t = (minute: number): Date => new Date(Date.UTC(2026, 11, 15, 10, minute));
const report = (
  state: UpdateAttemptState,
  minute: number,
  extra: Partial<AttemptReport> = {},
): AttemptReport => ({
  state,
  occurredAt: t(minute),
  releaseId: 'r1',
  rolloutId: null,
  errorCode: null,
  appVersion: '1.0.0',
  ...extra,
});

function fold(reports: AttemptReport[]): AttemptProjection | null {
  return reports.reduce<AttemptProjection | null>(
    (current, next) => mergeAttempt(current, next),
    null,
  );
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) {
    return [items];
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

describe('update attempt projection', () => {
  const lifecycle = [
    report('update.download.started', 1),
    report('update.download.completed', 2),
    report('update.install.started', 3),
    report('update.install.succeeded', 9, { appVersion: '2.0.0' }),
  ];

  it('classifies terminal and intermediate states', () => {
    expect(terminalOutcome('update.install.succeeded')).toBe('succeeded');
    expect(terminalOutcome('update.install.failed')).toBe('failed');
    expect(terminalOutcome('update.verification.failed')).toBe('failed');
    expect(terminalOutcome('update.download.completed')).toBeNull();
  });

  it('gives the same result for every arrival order and with duplicates', () => {
    const expected = fold(lifecycle);
    expect(expected).toMatchObject({
      lastState: 'update.install.succeeded',
      outcome: 'succeeded',
      sourceVersion: '1.0.0',
      firstOccurredAt: t(1),
      lastOccurredAt: t(9),
    });
    for (const order of permutations(lifecycle)) {
      expect(fold([...order, ...order])).toEqual(expected);
    }
  });

  it('counts an attempt once even if it reports two terminal outcomes', () => {
    const conflicting = [
      report('update.install.started', 1),
      report('update.install.failed', 2, { errorCode: 'E_LOCKED' }),
      report('update.install.succeeded', 5),
    ];
    for (const order of permutations(conflicting)) {
      expect(fold(order)).toMatchObject({
        outcome: 'failed',
        outcomeAt: t(2),
        errorCode: 'E_LOCKED',
      });
    }
  });

  it('keeps pending attempts without an outcome', () => {
    expect(
      fold([report('update.download.started', 1), report('update.install.started', 2)]),
    ).toMatchObject({
      lastState: 'update.install.started',
      outcome: null,
    });
  });

  it('records verification failures as terminal failures', () => {
    expect(
      fold([
        report('update.download.started', 1),
        report('update.verification.failed', 2, { errorCode: 'digest_mismatch' }),
      ]),
    ).toMatchObject({
      outcome: 'failed',
      errorCode: 'digest_mismatch',
    });
  });
});

describe('normalizeOccurredAt', () => {
  const received = t(30);
  it('keeps plausible times, clamps the future and rejects ancient reports', () => {
    expect(normalizeOccurredAt(t(10), received)).toEqual(t(10));
    expect(normalizeOccurredAt(t(34), received)).toEqual(t(34));
    expect(normalizeOccurredAt(t(36), received)).toEqual(received);
    expect(
      normalizeOccurredAt(new Date(received.getTime() - 31 * 24 * 3600 * 1000), received),
    ).toBeNull();
  });
});

describe('rateBps', () => {
  it('returns basis points or null without a denominator', () => {
    expect(rateBps(1, 3)).toBe(3333);
    expect(rateBps(0, 10)).toBe(0);
    expect(rateBps(0, 0)).toBeNull();
  });
});
