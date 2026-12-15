import { describe, expect, it } from 'vitest';
import {
  evaluateRollout,
  parsePolicy,
  healthWindowStart,
  stageEvaluationAt,
  validatePolicy,
  type RolloutPolicy,
  type StageHealth,
} from './policy';

const HOUR = 3600;
const gated: RolloutPolicy = {
  stages: [
    { targetBps: 500, minimumDurationSeconds: 2 * HOUR },
    { targetBps: 1500, minimumDurationSeconds: 4 * HOUR },
    { targetBps: 10000, minimumDurationSeconds: 0 },
  ],
  healthGates: {
    windowSeconds: 2 * HOUR,
    minimumCompletedAttempts: 100,
    maxFailureRateBps: 500,
    onInsufficientData: 'hold',
    onThresholdExceeded: 'pause',
  },
};
const timeOnly: RolloutPolicy = { stages: gated.stages };

const t0 = new Date('2026-12-15T00:00:00Z');
const at = (seconds: number): Date => new Date(t0.getTime() + seconds * 1000);
const healthy = (now: Date, overrides: Partial<StageHealth> = {}): StageHealth => ({
  terminalAttempts: 200,
  failedAttempts: 4,
  overduePendingAttempts: 0,
  latestReportAt: new Date(now.getTime() - 60_000),
  ...overrides,
});

describe('validatePolicy', () => {
  it('accepts the handover example and time-only policies', () => {
    expect(validatePolicy(gated)).toBeNull();
    expect(validatePolicy(timeOnly)).toBeNull();
    expect(
      validatePolicy({ stages: [{ targetBps: 10000, minimumDurationSeconds: 0 }] }),
    ).toBeNull();
  });

  it.each([
    [{ stages: [] }, 'no_stages'],
    [{ stages: [{ targetBps: 500, minimumDurationSeconds: 0 }] }, 'last_stage_not_full'],
    [
      {
        stages: [
          { targetBps: 500, minimumDurationSeconds: 0 },
          { targetBps: 500, minimumDurationSeconds: 0 },
          { targetBps: 10000, minimumDurationSeconds: 0 },
        ],
      },
      'stages_not_increasing',
    ],
    [{ stages: [{ targetBps: 10001, minimumDurationSeconds: 0 }] }, 'invalid_stage'],
    [{ stages: [{ targetBps: 10000, minimumDurationSeconds: -1 }] }, 'invalid_stage'],
    [{ stages: [{ targetBps: 10000, minimumDurationSeconds: 1.5 }] }, 'invalid_stage'],
    [
      { ...gated, healthGates: { ...gated.healthGates, minimumCompletedAttempts: 0 } },
      'invalid_gates',
    ],
    [{ ...gated, healthGates: { ...gated.healthGates, windowSeconds: 10 } }, 'invalid_gates'],
  ] as [RolloutPolicy, string][])('rejects %j as %s', (policy, problem) => {
    expect(validatePolicy(policy)).toBe(problem);
  });
});

describe('evaluateRollout with a test clock', () => {
  it('waits until exactly the minimum dwell time has passed', () => {
    const base = { policy: gated, stageIndex: 0, stageEnteredAt: t0 };
    expect(
      evaluateRollout({ ...base, now: at(2 * HOUR - 1), health: healthy(at(2 * HOUR - 1)) }),
    ).toEqual({
      kind: 'wait',
      nextEvaluationAt: at(2 * HOUR),
    });
    expect(evaluateRollout({ ...base, now: at(2 * HOUR), health: healthy(at(2 * HOUR)) })).toEqual({
      kind: 'advance',
      toStage: 1,
      targetBps: 1500,
      completes: false,
    });
    expect(stageEvaluationAt(gated, 1, at(10))).toEqual(at(10 + 4 * HOUR));
  });

  it('holds on insufficient data: low traffic never auto-passes a gate', () => {
    const now = at(3 * HOUR);
    for (const health of [null, healthy(now, { terminalAttempts: 99, failedAttempts: 0 })]) {
      expect(
        evaluateRollout({ policy: gated, stageIndex: 0, stageEnteredAt: t0, now, health }),
      ).toMatchObject({
        kind: 'hold',
        reason: 'insufficient_data',
        nextEvaluationAt: at(3 * HOUR + 300),
      });
    }
  });

  it('holds on stale data', () => {
    const now = at(5 * HOUR);
    for (const latestReportAt of [null, at(2 * HOUR)]) {
      expect(
        evaluateRollout({
          policy: gated,
          stageIndex: 0,
          stageEnteredAt: t0,
          now,
          health: healthy(now, { latestReportAt }),
        }),
      ).toMatchObject({ kind: 'hold', reason: 'stale_data' });
    }
  });

  it('pauses when the failure rate exceeds the threshold', () => {
    const now = at(3 * HOUR);
    expect(
      evaluateRollout({
        policy: gated,
        stageIndex: 1,
        stageEnteredAt: t0,
        now: at(5 * HOUR),
        health: healthy(at(5 * HOUR), { failedAttempts: 11 }),
      }),
    ).toEqual({
      kind: 'pause',
      reason: 'failure_threshold_exceeded',
      details: {
        failureRateBps: 550,
        maxFailureRateBps: 500,
        failedAttempts: 11,
        terminalAttempts: 200,
      },
    });
    // Exactly at the threshold passes.
    expect(
      evaluateRollout({
        policy: gated,
        stageIndex: 0,
        stageEnteredAt: t0,
        now,
        health: healthy(now, { failedAttempts: 10 }),
      }).kind,
    ).toBe('advance');
  });

  it('holds when the coverage requirement is not met', () => {
    const policy: RolloutPolicy = {
      ...gated,
      healthGates: { ...gated.healthGates!, maxOverduePendingAttempts: 5 },
    };
    const now = at(3 * HOUR);
    expect(
      evaluateRollout({
        policy,
        stageIndex: 0,
        stageEnteredAt: t0,
        now,
        health: healthy(now, { overduePendingAttempts: 6 }),
      }),
    ).toMatchObject({
      kind: 'hold',
      reason: 'coverage_not_met',
    });
  });

  it('advances time-only rollouts without telemetry and completes at 10000 bps', () => {
    expect(
      evaluateRollout({
        policy: timeOnly,
        stageIndex: 1,
        stageEnteredAt: t0,
        now: at(4 * HOUR),
        health: null,
      }),
    ).toEqual({
      kind: 'advance',
      toStage: 2,
      targetBps: 10000,
      completes: true,
    });
    expect(
      evaluateRollout({
        policy: timeOnly,
        stageIndex: 2,
        stageEnteredAt: t0,
        now: t0,
        health: null,
      }),
    ).toMatchObject({
      kind: 'advance',
      completes: true,
    });
  });

  it('never skips a stage after downtime: one stage per evaluation', () => {
    const muchLater = at(1000 * HOUR);
    const first = evaluateRollout({
      policy: timeOnly,
      stageIndex: 0,
      stageEnteredAt: t0,
      now: muchLater,
      health: null,
    });
    expect(first).toMatchObject({ kind: 'advance', toStage: 1 });
    // The new stage's dwell starts when it is entered, not at the old time.
    expect(
      evaluateRollout({
        policy: timeOnly,
        stageIndex: 1,
        stageEnteredAt: muchLater,
        now: muchLater,
        health: null,
      }),
    ).toEqual({
      kind: 'wait',
      nextEvaluationAt: new Date(muchLater.getTime() + 4 * HOUR * 1000),
    });
  });

  it('measures health only within the current stage', () => {
    expect(
      healthWindowStart({ policy: gated, stageEnteredAt: at(HOUR), now: at(2 * HOUR) }),
    ).toEqual(at(HOUR));
    expect(healthWindowStart({ policy: gated, stageEnteredAt: t0, now: at(10 * HOUR) })).toEqual(
      at(8 * HOUR),
    );
  });
});

describe('parsePolicy', () => {
  it('round-trips valid policies and rejects unknown keys or wrong types', () => {
    expect(parsePolicy(JSON.parse(JSON.stringify(gated)))).toEqual(gated);
    expect(parsePolicy(timeOnly)).toEqual(timeOnly);
    expect(parsePolicy({ ...gated, extra: 1 })).toBeNull();
    expect(parsePolicy({ stages: [{ targetBps: '10000', minimumDurationSeconds: 0 }] })).toBeNull();
    expect(
      parsePolicy({ stages: [{ targetBps: 10000, minimumDurationSeconds: 0, note: 'x' }] }),
    ).toBeNull();
    expect(
      parsePolicy({
        ...gated,
        healthGates: { ...gated.healthGates, onThresholdExceeded: 'ignore' },
      }),
    ).toBeNull();
    expect(parsePolicy({ stages: [{ targetBps: 500, minimumDurationSeconds: 0 }] })).toBeNull();
    expect(parsePolicy(null)).toBeNull();
  });
});
