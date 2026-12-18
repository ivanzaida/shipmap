import { describe, expect, it } from 'vitest';
import { checkPolicyEdit, type PolicyEditInput, type PolicyEditProposal } from './policy-edit';
import { evaluateRollout, type HealthGates, type RolloutPolicy, type RolloutStage } from './policy';

const HOUR = 3600;
const gates: HealthGates = {
  windowSeconds: 2 * HOUR,
  minimumCompletedAttempts: 50,
  maxFailureRateBps: 500,
  onInsufficientData: 'hold',
  onThresholdExceeded: 'pause',
};
const s0: RolloutStage = { targetBps: 100, minimumDurationSeconds: HOUR };
const s1: RolloutStage = { targetBps: 1000, minimumDurationSeconds: 4 * HOUR };
const s2: RolloutStage = { targetBps: 5000, minimumDurationSeconds: 8 * HOUR };
const s3: RolloutStage = { targetBps: 10000, minimumDurationSeconds: 0 };
const stored: RolloutPolicy = { stages: [s0, s1, s2, s3], healthGates: gates };
const enteredAt = new Date('2026-12-18T10:00:00Z');

/** The editor's body for a rollout at stage 1, version 3. */
const proposal = (overrides: Partial<PolicyEditProposal> = {}): PolicyEditProposal => ({
  stages: [s1, s2, s3],
  healthGates: gates,
  expectedPolicyVersion: 3,
  expectedStage: 1,
  ...overrides,
});
const input = (
  overrides: Partial<PolicyEditProposal> = {},
  rollout: Partial<Omit<PolicyEditInput, 'proposal'>> = {},
): PolicyEditInput => ({
  status: 'running',
  policy: stored,
  policyVersion: 3,
  currentStage: 1,
  stageEnteredAt: enteredAt,
  proposal: proposal(overrides),
  ...rollout,
});

describe('checkPolicyEdit', () => {
  it('keeps passed stages, replaces later ones and bumps the version', () => {
    const later: RolloutStage[] = [
      { targetBps: 2500, minimumDurationSeconds: 2 * HOUR },
      { targetBps: 6000, minimumDurationSeconds: 2 * HOUR },
      s3,
    ];
    expect(checkPolicyEdit(input({ stages: [s1, ...later] }))).toEqual({
      kind: 'edited',
      policy: { stages: [s0, s1, ...later], healthGates: gates },
      policyVersion: 4,
      nextEvaluationAt: new Date(enteredAt.getTime() + 4 * HOUR * 1000),
    });
  });

  it('shortens or extends the current stage from when it was entered', () => {
    const shorter = checkPolicyEdit(
      input({ stages: [{ ...s1, minimumDurationSeconds: HOUR }, s2, s3] }),
    );
    const longer = checkPolicyEdit(
      input({ stages: [{ ...s1, minimumDurationSeconds: 24 * HOUR }, s2, s3] }),
    );
    expect(shorter.kind === 'edited' && shorter.nextEvaluationAt).toEqual(
      new Date(enteredAt.getTime() + HOUR * 1000),
    );
    expect(longer.kind === 'edited' && longer.nextEvaluationAt).toEqual(
      new Date(enteredAt.getTime() + 24 * HOUR * 1000),
    );
    // A dwell that has already passed makes the stage due at the next check.
    if (shorter.kind !== 'edited') throw new Error('expected an edit');
    expect(
      evaluateRollout({
        policy: { stages: shorter.policy.stages },
        stageIndex: 1,
        stageEnteredAt: enteredAt,
        now: new Date(enteredAt.getTime() + 2 * HOUR * 1000),
        health: null,
      }),
    ).toMatchObject({ kind: 'advance', toStage: 2, targetBps: 5000 });
  });

  it('changes, adds or removes the health gates', () => {
    const stricter = { ...gates, maxFailureRateBps: 100, maxOverduePendingAttempts: 5 };
    expect(checkPolicyEdit(input({ healthGates: stricter })).kind).toBe('edited');
    expect(checkPolicyEdit(input({ healthGates: undefined })).kind).toBe('edited');
    expect(checkPolicyEdit(input({}, { policy: { stages: stored.stages } })).kind).toBe('edited');
  });

  it('leaves a paused rollout paused and a scheduled one at its start time', () => {
    const stages = [s1, { ...s2, minimumDurationSeconds: HOUR }, s3];
    expect(checkPolicyEdit(input({ stages }, { status: 'paused' }))).toMatchObject({
      kind: 'edited',
      nextEvaluationAt: null,
    });
    // Nothing of a scheduled rollout is live: even the first share may change.
    const scheduled = checkPolicyEdit({
      ...input({}, { status: 'scheduled', currentStage: 0 }),
      proposal: proposal({
        expectedStage: 0,
        stages: [{ targetBps: 50, minimumDurationSeconds: 60 }, s3],
      }),
    });
    expect(scheduled).toMatchObject({
      kind: 'edited',
      policy: { stages: [{ targetBps: 50, minimumDurationSeconds: 60 }, s3] },
      nextEvaluationAt: null,
    });
  });

  it('keeps the live share of the current stage', () => {
    expect(checkPolicyEdit(input({ stages: [{ ...s1, targetBps: 2000 }, s2, s3] }))).toEqual({
      kind: 'invalid',
      problems: [{ path: 'stages.0.targetBps', code: 'current_share_fixed' }],
    });
  });

  it('reports every problem with a path the editor can mark', () => {
    const result = checkPolicyEdit(
      input({
        stages: [
          s1,
          { targetBps: 800, minimumDurationSeconds: 60 },
          { targetBps: 700, minimumDurationSeconds: 100 * 24 * HOUR },
          { targetBps: 9000, minimumDurationSeconds: 0 },
        ],
        healthGates: { ...gates, windowSeconds: 30, minimumCompletedAttempts: 0 },
      }),
    );
    expect(result).toEqual({
      kind: 'invalid',
      problems: [
        { path: 'stages.1.targetBps', code: 'below_current_share' },
        { path: 'stages.2.targetBps', code: 'not_rising' },
        { path: 'stages.2.minimumDurationSeconds', code: 'invalid_duration' },
        { path: 'stages.3.targetBps', code: 'last_not_full' },
        { path: 'healthGates.windowSeconds', code: 'invalid_gate' },
        { path: 'healthGates.minimumCompletedAttempts', code: 'invalid_gate' },
      ],
    });
    // Passed stages count towards the 20-stage limit.
    const many = Array.from({ length: 19 }, (_, i) => ({
      targetBps: 1000 + (i + 1) * 100,
      minimumDurationSeconds: 0,
    }));
    expect(checkPolicyEdit(input({ stages: [s1, ...many.slice(0, 18), s3] }))).toEqual({
      kind: 'invalid',
      problems: [{ path: 'stages', code: 'too_many_stages' }],
    });
    expect(checkPolicyEdit(input({ stages: [s1, 'x'] as unknown as RolloutStage[] })).kind).toBe(
      'invalid',
    );
  });

  it('refuses an unchanged plan', () => {
    expect(checkPolicyEdit(input())).toEqual({ kind: 'denied', denial: 'policy_unchanged' });
  });

  it('refuses a stale version or stage before looking at the plan', () => {
    const stale = { stages: [{ ...s1, targetBps: 1 }] };
    for (const overrides of [
      { ...stale, expectedPolicyVersion: 2 },
      { ...stale, expectedPolicyVersion: 4 },
      // The scheduler moved on since the editor loaded stage 0.
      { ...stale, expectedStage: 0 },
    ]) {
      expect(checkPolicyEdit(input(overrides))).toEqual({
        kind: 'denied',
        denial: 'rollout_changed',
      });
    }
  });

  it.each(['completed', 'cancelled', 'revoked'] as const)('refuses a %s rollout', (status) => {
    expect(checkPolicyEdit(input({}, { status }))).toEqual({
      kind: 'denied',
      denial: 'rollout_not_active',
    });
  });

  it('refuses a fixed-percentage rollout', () => {
    expect(
      checkPolicyEdit(input({}, { policy: null, currentStage: null, stageEnteredAt: null })),
    ).toEqual({ kind: 'denied', denial: 'rollout_not_automatic' });
  });
});
