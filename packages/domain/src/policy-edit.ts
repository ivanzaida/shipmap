import { parsePolicy, stageEvaluationAt, validatePolicy, type PolicyProblem } from './policy';
import type { RolloutPolicy, RolloutStage } from './policy';
import type { RolloutStatus } from './rollouts';

/**
 * Editing the policy of a started automatic rollout (ADR 0020).
 *
 * Only the future is editable: stages before the current one are history and
 * stay exactly as they were; the current stage keeps its target (its
 * percentage is already live) but its dwell may be shortened or extended,
 * still measured from when the stage was entered; later stages and the health
 * gates may change freely within `validatePolicy` (strictly increasing
 * targets, last stage at 10000 bps). Each edit bumps the policy version, and
 * the caller must name the version it edited, so concurrent edits never
 * overwrite each other silently.
 */
export type PolicyEditDenial =
  | 'rollout_not_active'
  | 'rollout_not_started'
  | 'rollout_not_automatic'
  | 'policy_version_conflict'
  | 'passed_stage_changed'
  | 'current_stage_target_changed'
  | 'policy_unchanged';

export interface PolicyEditInput {
  status: RolloutStatus;
  /** Stored policy; null for a manual (fixed percentage) rollout. */
  policy: RolloutPolicy | null;
  policyVersion: number;
  currentStage: number | null;
  stageEnteredAt: Date | null;
  /** Proposed policy from the request; validated and parsed strictly here. */
  proposed: RolloutPolicy;
  /** The policy version the editor saw. */
  expectedPolicyVersion: number;
}

export type PolicyEditResult =
  | { kind: 'denied'; denial: PolicyEditDenial }
  | { kind: 'invalid'; problem: PolicyProblem | 'malformed' }
  | {
      kind: 'edited';
      policy: RolloutPolicy;
      policyVersion: number;
      /**
       * When the scheduler should next look at a running rollout: the end of
       * the current stage's (possibly new) dwell, which may already have
       * passed. Null for a paused rollout, which is re-timed on resume.
       */
      nextEvaluationAt: Date | null;
    };

const sameStage = (a: RolloutStage | undefined, b: RolloutStage | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.targetBps === b.targetBps &&
  a.minimumDurationSeconds === b.minimumDurationSeconds;

function samePolicy(a: RolloutPolicy, b: RolloutPolicy): boolean {
  if (a.stages.length !== b.stages.length || !a.stages.every((s, i) => sameStage(s, b.stages[i]))) {
    return false;
  }
  const ga = a.healthGates;
  const gb = b.healthGates;
  if (!ga || !gb) {
    return ga === gb;
  }
  return (
    ga.windowSeconds === gb.windowSeconds &&
    ga.minimumCompletedAttempts === gb.minimumCompletedAttempts &&
    ga.maxFailureRateBps === gb.maxFailureRateBps &&
    ga.maxOverduePendingAttempts === gb.maxOverduePendingAttempts
  );
}

export function checkPolicyEdit(input: PolicyEditInput): PolicyEditResult {
  if (input.status === 'scheduled') {
    return { kind: 'denied', denial: 'rollout_not_started' };
  }
  if (input.status !== 'running' && input.status !== 'paused') {
    return { kind: 'denied', denial: 'rollout_not_active' };
  }
  const { policy: stored, currentStage, stageEnteredAt } = input;
  if (!stored || currentStage === null || stageEnteredAt === null) {
    return { kind: 'denied', denial: 'rollout_not_automatic' };
  }
  if (input.expectedPolicyVersion !== input.policyVersion) {
    return { kind: 'denied', denial: 'policy_version_conflict' };
  }

  const problem = validatePolicy(input.proposed);
  const proposed = parsePolicy(input.proposed);
  if (problem || !proposed) {
    return { kind: 'invalid', problem: problem ?? 'malformed' };
  }

  for (let index = 0; index < currentStage; index += 1) {
    if (!sameStage(stored.stages[index], proposed.stages[index])) {
      return { kind: 'denied', denial: 'passed_stage_changed' };
    }
  }
  const current = stored.stages[currentStage];
  const next = proposed.stages[currentStage];
  if (!current || !next || current.targetBps !== next.targetBps) {
    return { kind: 'denied', denial: 'current_stage_target_changed' };
  }
  if (samePolicy(stored, proposed)) {
    return { kind: 'denied', denial: 'policy_unchanged' };
  }

  return {
    kind: 'edited',
    policy: proposed,
    policyVersion: input.policyVersion + 1,
    nextEvaluationAt:
      input.status === 'running' ? stageEvaluationAt(proposed, currentStage, stageEnteredAt) : null,
  };
}
