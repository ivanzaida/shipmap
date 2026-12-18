import { describe, expect, it } from 'vitest';
import { checkPolicyEdit, type PolicyEditInput } from './policy-edit';
import { evaluateRollout, type RolloutPolicy } from './policy';

const HOUR = 3600;
const stored: RolloutPolicy = {
  stages: [
    { targetBps: 100, minimumDurationSeconds: HOUR },
    { targetBps: 1000, minimumDurationSeconds: 4 * HOUR },
    { targetBps: 5000, minimumDurationSeconds: 8 * HOUR },
    { targetBps: 10000, minimumDurationSeconds: 0 },
  ],
  healthGates: {
    windowSeconds: 2 * HOUR,
    minimumCompletedAttempts: 50,
    maxFailureRateBps: 500,
    onInsufficientData: 'hold',
    onThresholdExceeded: 'pause',
  },
};
const enteredAt = new Date('2026-12-18T10:00:00Z');

const input = (overrides: Partial<PolicyEditInput> = {}): PolicyEditInput => ({
  status: 'running',
  policy: stored,
  policyVersion: 3,
  currentStage: 1,
  stageEnteredAt: enteredAt,
  proposed: stored,
  expectedPolicyVersion: 3,
  ...overrides,
});

const withStages = (stages: RolloutPolicy['stages']): RolloutPolicy => ({ ...stored, stages });

describe('checkPolicyEdit', () => {
  it('replaces future stages and bumps the version', () => {
    const proposed = withStages([
      stored.stages[0]!,
      stored.stages[1]!,
      { targetBps: 2500, minimumDurationSeconds: 2 * HOUR },
      { targetBps: 6000, minimumDurationSeconds: 2 * HOUR },
      { targetBps: 10000, minimumDurationSeconds: 0 },
    ]);
    const result = checkPolicyEdit(input({ proposed }));
    expect(result).toEqual({
      kind: 'edited',
      policy: proposed,
      policyVersion: 4,
      nextEvaluationAt: new Date(enteredAt.getTime() + 4 * HOUR * 1000),
    });
  });

  it('shortens or extends the current stage from when it was entered', () => {
    const shorter = withStages([
      stored.stages[0]!,
      { targetBps: 1000, minimumDurationSeconds: HOUR },
      ...stored.stages.slice(2),
    ]);
    const longer = withStages([
      stored.stages[0]!,
      { targetBps: 1000, minimumDurationSeconds: 24 * HOUR },
      ...stored.stages.slice(2),
    ]);
    const short = checkPolicyEdit(input({ proposed: shorter }));
    const long = checkPolicyEdit(input({ proposed: longer }));
    expect(short.kind === 'edited' && short.nextEvaluationAt).toEqual(
      new Date(enteredAt.getTime() + HOUR * 1000),
    );
    expect(long.kind === 'edited' && long.nextEvaluationAt).toEqual(
      new Date(enteredAt.getTime() + 24 * HOUR * 1000),
    );
    // A dwell that has already passed makes the stage due now, under the new policy.
    if (short.kind !== 'edited') throw new Error('expected an edit');
    const now = new Date(enteredAt.getTime() + 2 * HOUR * 1000);
    expect(
      evaluateRollout({
        policy: { stages: short.policy.stages },
        stageIndex: 1,
        stageEnteredAt: enteredAt,
        now,
        health: null,
      }),
    ).toMatchObject({ kind: 'advance', toStage: 2, targetBps: 5000 });
  });

  it('changes, adds or removes the health gates', () => {
    const stricter = {
      ...stored,
      healthGates: { ...stored.healthGates!, maxFailureRateBps: 100, maxOverduePendingAttempts: 5 },
    };
    expect(checkPolicyEdit(input({ proposed: stricter })).kind).toBe('edited');
    expect(checkPolicyEdit(input({ proposed: { stages: stored.stages } })).kind).toBe('edited');
    expect(
      checkPolicyEdit(input({ policy: { stages: stored.stages }, proposed: stored })).kind,
    ).toBe('edited');
  });

  it('keeps a paused rollout unscheduled until it is resumed', () => {
    const proposed = { stages: stored.stages };
    expect(checkPolicyEdit(input({ status: 'paused', proposed }))).toMatchObject({
      kind: 'edited',
      nextEvaluationAt: null,
    });
  });

  it('never changes a passed stage', () => {
    const changedTarget = withStages([
      { targetBps: 200, minimumDurationSeconds: HOUR },
      ...stored.stages.slice(1),
    ]);
    const changedDuration = withStages([
      { targetBps: 100, minimumDurationSeconds: 2 * HOUR },
      ...stored.stages.slice(1),
    ]);
    const dropped = withStages(stored.stages.slice(1));
    for (const proposed of [changedTarget, changedDuration]) {
      expect(checkPolicyEdit(input({ proposed }))).toEqual({
        kind: 'denied',
        denial: 'passed_stage_changed',
      });
    }
    // Dropping the first stage shifts every index: the passed stage differs.
    expect(checkPolicyEdit(input({ proposed: dropped }))).toEqual({
      kind: 'denied',
      denial: 'passed_stage_changed',
    });
    // At stage 0 nothing has passed yet.
    expect(checkPolicyEdit(input({ currentStage: 0, proposed: changedDuration })).kind).toBe(
      'edited',
    );
  });

  it('keeps the live percentage of the current stage', () => {
    const proposed = withStages([
      stored.stages[0]!,
      { targetBps: 2000, minimumDurationSeconds: 4 * HOUR },
      ...stored.stages.slice(2),
    ]);
    expect(checkPolicyEdit(input({ proposed }))).toEqual({
      kind: 'denied',
      denial: 'current_stage_target_changed',
    });
  });

  it('rejects invalid policies with the domain problem', () => {
    const notIncreasing = withStages([
      stored.stages[0]!,
      stored.stages[1]!,
      { targetBps: 900, minimumDurationSeconds: HOUR },
      { targetBps: 10000, minimumDurationSeconds: 0 },
    ]);
    const notFull = withStages([stored.stages[0]!, stored.stages[1]!]);
    const badGates = {
      ...stored,
      healthGates: { ...stored.healthGates!, windowSeconds: 30 },
    };
    expect(checkPolicyEdit(input({ proposed: notIncreasing }))).toEqual({
      kind: 'invalid',
      problem: 'stages_not_increasing',
    });
    expect(checkPolicyEdit(input({ proposed: notFull }))).toEqual({
      kind: 'invalid',
      problem: 'last_stage_not_full',
    });
    expect(checkPolicyEdit(input({ proposed: badGates }))).toEqual({
      kind: 'invalid',
      problem: 'invalid_gates',
    });
    const extraKey = { ...stored, note: 'x' } as unknown as RolloutPolicy;
    expect(checkPolicyEdit(input({ proposed: extraKey }))).toEqual({
      kind: 'invalid',
      problem: 'malformed',
    });
  });

  it('refuses an unchanged policy', () => {
    expect(checkPolicyEdit(input())).toEqual({ kind: 'denied', denial: 'policy_unchanged' });
  });

  it('refuses a stale policy version before looking at the policy', () => {
    expect(checkPolicyEdit(input({ expectedPolicyVersion: 2 }))).toEqual({
      kind: 'denied',
      denial: 'policy_version_conflict',
    });
    expect(checkPolicyEdit(input({ expectedPolicyVersion: 4 }))).toEqual({
      kind: 'denied',
      denial: 'policy_version_conflict',
    });
  });

  it.each([
    ['completed', 'rollout_not_active'],
    ['cancelled', 'rollout_not_active'],
    ['revoked', 'rollout_not_active'],
    ['scheduled', 'rollout_not_started'],
  ] as const)('refuses a %s rollout', (status, denial) => {
    expect(checkPolicyEdit(input({ status, proposed: { stages: stored.stages } }))).toEqual({
      kind: 'denied',
      denial,
    });
  });

  it('refuses a manual rollout', () => {
    expect(
      checkPolicyEdit(input({ policy: null, currentStage: null, stageEnteredAt: null })),
    ).toEqual({ kind: 'denied', denial: 'rollout_not_automatic' });
  });
});
