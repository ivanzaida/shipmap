import { isValidBps, MAX_BPS } from './cohort';
import {
  parsePolicy,
  stageEvaluationAt,
  validatePolicy,
  type HealthGates,
  type RolloutPolicy,
  type RolloutStage,
} from './policy';
import type { RolloutStatus } from './rollouts';

/**
 * Editing the plan of a staged rollout that has not ended (ADR 0020).
 *
 * The editor sends the stages from the current one on, the health gates and
 * the policy version and stage it loaded. Stages before the current one are
 * history and are kept from the stored policy. Once a rollout is running or
 * paused, the current stage's share is live and fixed; only its minimum
 * duration may change, still measured from when the stage was entered. A
 * scheduled rollout has exposed nothing yet, so all its stages may change.
 * Later stages and the gates may change freely within `validatePolicy`.
 *
 * An edit never moves the rollout itself (status, stage and share stay); the
 * scheduler applies the new plan at its next check.
 */
export type PolicyEditDenial =
  'rollout_not_active' | 'rollout_not_automatic' | 'rollout_changed' | 'policy_unchanged';

/** Per-field problems, addressed relative to the edit body (`stages.1.targetBps`, `healthGates.windowSeconds`), like request validation errors. */
export type PolicyEditProblemCode =
  | 'too_many_stages'
  | 'invalid_share'
  | 'invalid_duration'
  | 'current_share_fixed'
  | 'below_current_share'
  | 'not_rising'
  | 'last_not_full'
  | 'invalid_gate';

export interface PolicyEditProblem {
  path: string;
  code: PolicyEditProblemCode;
}

export interface PolicyEditProposal {
  /** The current stage and every later one. */
  stages: RolloutStage[];
  /** Omitted removes the gates (a time-only rollout). */
  healthGates?: HealthGates;
  /** The policy version the editor loaded. */
  expectedPolicyVersion: number;
  /** The stage the editor loaded as current. */
  expectedStage: number;
}

export interface PolicyEditInput {
  status: RolloutStatus;
  /** Stored policy; null for a fixed-percentage rollout. */
  policy: RolloutPolicy | null;
  policyVersion: number;
  currentStage: number | null;
  stageEnteredAt: Date | null;
  proposal: PolicyEditProposal;
}

export type PolicyEditResult =
  | { kind: 'denied'; denial: PolicyEditDenial }
  | { kind: 'invalid'; problems: PolicyEditProblem[] }
  | {
      kind: 'edited';
      policy: RolloutPolicy;
      policyVersion: number;
      /**
       * For a running rollout: the end of the current stage's (possibly new)
       * dwell, which may already have passed. Null otherwise: a paused rollout
       * is re-timed on resume and a scheduled one keeps its start time.
       */
      nextEvaluationAt: Date | null;
    };

const MAX_STAGES = 20;
const MAX_DURATION_SECONDS = 90 * 24 * 60 * 60;

const isCount = (value: number, min: number, max = Number.MAX_SAFE_INTEGER): boolean =>
  Number.isInteger(value) && value >= min && value <= max;

const sameStage = (a: RolloutStage | undefined, b: RolloutStage | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.targetBps === b.targetBps &&
  a.minimumDurationSeconds === b.minimumDurationSeconds;

function sameGates(a: HealthGates | undefined, b: HealthGates | undefined): boolean {
  if (!a || !b) {
    return a === b;
  }
  return (
    a.windowSeconds === b.windowSeconds &&
    a.minimumCompletedAttempts === b.minimumCompletedAttempts &&
    a.maxFailureRateBps === b.maxFailureRateBps &&
    a.maxOverduePendingAttempts === b.maxOverduePendingAttempts
  );
}

/** Every problem of the proposal at once, so an editor can mark each field. */
function problemsOf(
  proposal: PolicyEditProposal,
  passedStages: number,
  liveShare: number | null,
): PolicyEditProblem[] {
  const problems: PolicyEditProblem[] = [];
  const { stages, healthGates } = proposal;
  if (stages.length === 0 || passedStages + stages.length > MAX_STAGES) {
    problems.push({ path: 'stages', code: 'too_many_stages' });
  }
  stages.forEach((stage, index) => {
    const at = `stages.${index}`;
    const previous = stages[index - 1];
    if (!isValidBps(stage.targetBps)) {
      problems.push({ path: `${at}.targetBps`, code: 'invalid_share' });
    } else if (index === 0 && liveShare !== null && stage.targetBps !== liveShare) {
      problems.push({ path: `${at}.targetBps`, code: 'current_share_fixed' });
    } else if (previous && stage.targetBps <= previous.targetBps) {
      problems.push({
        path: `${at}.targetBps`,
        code: index === 1 && liveShare !== null ? 'below_current_share' : 'not_rising',
      });
    }
    if (!isCount(stage.minimumDurationSeconds, 0, MAX_DURATION_SECONDS)) {
      problems.push({ path: `${at}.minimumDurationSeconds`, code: 'invalid_duration' });
    }
  });
  const last = stages[stages.length - 1];
  if (last && isValidBps(last.targetBps) && last.targetBps !== MAX_BPS) {
    problems.push({ path: `stages.${stages.length - 1}.targetBps`, code: 'last_not_full' });
  }
  if (healthGates) {
    const checks: [keyof HealthGates, boolean][] = [
      ['windowSeconds', isCount(healthGates.windowSeconds, 60, MAX_DURATION_SECONDS)],
      ['minimumCompletedAttempts', isCount(healthGates.minimumCompletedAttempts, 1)],
      ['maxFailureRateBps', isValidBps(healthGates.maxFailureRateBps)],
      [
        'maxOverduePendingAttempts',
        healthGates.maxOverduePendingAttempts === undefined ||
          isCount(healthGates.maxOverduePendingAttempts, 0),
      ],
      ['onInsufficientData', healthGates.onInsufficientData === 'hold'],
      ['onThresholdExceeded', healthGates.onThresholdExceeded === 'pause'],
    ];
    for (const [field, ok] of checks) {
      if (!ok) {
        problems.push({ path: `healthGates.${field}`, code: 'invalid_gate' });
      }
    }
  }
  return problems;
}

export function checkPolicyEdit(input: PolicyEditInput): PolicyEditResult {
  const { status, policy: stored, currentStage, stageEnteredAt, proposal } = input;
  if (status !== 'scheduled' && status !== 'running' && status !== 'paused') {
    return { kind: 'denied', denial: 'rollout_not_active' };
  }
  if (!stored || currentStage === null || stageEnteredAt === null) {
    return { kind: 'denied', denial: 'rollout_not_automatic' };
  }
  if (
    proposal.expectedPolicyVersion !== input.policyVersion ||
    proposal.expectedStage !== currentStage
  ) {
    return { kind: 'denied', denial: 'rollout_changed' };
  }

  const passed = stored.stages.slice(0, currentStage);
  const liveShare =
    status === 'scheduled' ? null : (stored.stages[currentStage]?.targetBps ?? null);
  const problems = problemsOf(proposal, passed.length, liveShare);
  if (problems.length > 0) {
    return { kind: 'invalid', problems };
  }
  const candidate: RolloutPolicy = {
    stages: [...passed, ...proposal.stages],
    ...(proposal.healthGates ? { healthGates: proposal.healthGates } : {}),
  };
  // The per-field checks mirror validatePolicy; parse strictly as for a start.
  const policy = validatePolicy(candidate) === null ? parsePolicy(candidate) : null;
  if (!policy) {
    return { kind: 'invalid', problems: [{ path: 'stages', code: 'not_rising' }] };
  }
  if (
    policy.stages.length === stored.stages.length &&
    policy.stages.every((stage, index) => sameStage(stage, stored.stages[index])) &&
    sameGates(policy.healthGates, stored.healthGates)
  ) {
    return { kind: 'denied', denial: 'policy_unchanged' };
  }
  return {
    kind: 'edited',
    policy,
    policyVersion: input.policyVersion + 1,
    nextEvaluationAt:
      status === 'running' ? stageEvaluationAt(policy, currentStage, stageEnteredAt) : null,
  };
}
