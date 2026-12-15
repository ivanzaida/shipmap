import { MAX_BPS, isValidBps } from './cohort';
import { rateBps } from './telemetry';

/**
 * Automatic rollout policy (HANDOVER §8). Stage durations are per-stage dwell
 * times, not absolute offsets. Stage zero starts immediately; the last stage
 * must reach 10000 bps (completion makes the release the channel baseline).
 */
export interface RolloutStage {
  targetBps: number;
  minimumDurationSeconds: number;
}

export interface HealthGates {
  /** Observation window, measured within the current stage only. */
  windowSeconds: number;
  /** Distinct terminal attempts required before a gate can pass. */
  minimumCompletedAttempts: number;
  /** Failure rate above this pauses the rollout. */
  maxFailureRateBps: number;
  /** Optional coverage requirement: more overdue attempts than this holds. */
  maxOverduePendingAttempts?: number;
  onInsufficientData: 'hold';
  onThresholdExceeded: 'pause';
}

export interface RolloutPolicy {
  stages: RolloutStage[];
  /** Omitted gates make a time-only rollout. */
  healthGates?: HealthGates;
}

export type PolicyProblem =
  | 'no_stages'
  | 'too_many_stages'
  | 'invalid_stage'
  | 'stages_not_increasing'
  | 'last_stage_not_full'
  | 'invalid_gates';

const MAX_STAGES = 20;
const MAX_DURATION_SECONDS = 90 * 24 * 60 * 60;

export function validatePolicy(policy: RolloutPolicy): PolicyProblem | null {
  const { stages, healthGates } = policy;
  if (stages.length === 0) {
    return 'no_stages';
  }
  if (stages.length > MAX_STAGES) {
    return 'too_many_stages';
  }
  for (const stage of stages) {
    if (
      !isValidBps(stage.targetBps) ||
      !Number.isInteger(stage.minimumDurationSeconds) ||
      stage.minimumDurationSeconds < 0 ||
      stage.minimumDurationSeconds > MAX_DURATION_SECONDS
    ) {
      return 'invalid_stage';
    }
  }
  for (let index = 1; index < stages.length; index += 1) {
    const previous = stages[index - 1];
    const current = stages[index];
    if (!previous || !current || current.targetBps <= previous.targetBps) {
      return 'stages_not_increasing';
    }
  }
  if (stages[stages.length - 1]?.targetBps !== MAX_BPS) {
    return 'last_stage_not_full';
  }
  if (healthGates) {
    const {
      windowSeconds,
      minimumCompletedAttempts,
      maxFailureRateBps,
      maxOverduePendingAttempts,
    } = healthGates;
    if (
      !Number.isInteger(windowSeconds) ||
      windowSeconds < 60 ||
      windowSeconds > MAX_DURATION_SECONDS ||
      !Number.isInteger(minimumCompletedAttempts) ||
      minimumCompletedAttempts < 1 ||
      !isValidBps(maxFailureRateBps) ||
      (maxOverduePendingAttempts !== undefined &&
        (!Number.isInteger(maxOverduePendingAttempts) || maxOverduePendingAttempts < 0)) ||
      healthGates.onInsufficientData !== 'hold' ||
      healthGates.onThresholdExceeded !== 'pause'
    ) {
      return 'invalid_gates';
    }
  }
  return null;
}

/** Update health of the current stage, measured by the server. */
export interface StageHealth {
  /** Distinct attempts of this rollout with a terminal outcome in the window. */
  terminalAttempts: number;
  failedAttempts: number;
  /** Attempts of this rollout started in the stage, silent for over 24h. */
  overduePendingAttempts: number;
  /** Most recent report received for this rollout, if any. */
  latestReportAt: Date | null;
}

export interface EvaluationInput {
  policy: RolloutPolicy;
  stageIndex: number;
  /** When the current stage started (or the rollout was last resumed). */
  stageEnteredAt: Date;
  now: Date;
  health: StageHealth | null;
}

export type HoldReason = 'insufficient_data' | 'stale_data' | 'coverage_not_met';

export type Evaluation =
  | { kind: 'wait'; nextEvaluationAt: Date }
  | { kind: 'hold'; reason: HoldReason; nextEvaluationAt: Date; details: Record<string, number> }
  | { kind: 'pause'; reason: 'failure_threshold_exceeded'; details: Record<string, number> }
  | { kind: 'advance'; toStage: number; targetBps: number; completes: boolean };

/** How long to wait before re-checking a held stage. */
export const HOLD_RECHECK_SECONDS = 5 * 60;

/** Start of the health window: never before the current stage began. */
export function healthWindowStart(
  input: Pick<EvaluationInput, 'policy' | 'stageEnteredAt' | 'now'>,
): Date {
  const windowSeconds = input.policy.healthGates?.windowSeconds ?? 0;
  return new Date(
    Math.max(input.stageEnteredAt.getTime(), input.now.getTime() - windowSeconds * 1000),
  );
}

/**
 * Decides one step of a running automatic rollout. Advances at most one stage
 * per call, so downtime never skips a gated stage: the next stage starts its
 * own dwell from the moment it is entered.
 *
 * - Before the stage's minimum dwell time has passed: wait.
 * - Gates configured and too few terminal attempts, no recent report, or the
 *   coverage requirement unmet: hold (low traffic never auto-passes).
 * - Failure rate above the threshold: pause.
 * - Otherwise advance; reaching 10000 bps completes the rollout.
 */
export function evaluateRollout(input: EvaluationInput): Evaluation {
  const stage = input.policy.stages[input.stageIndex];
  if (!stage) {
    throw new RangeError(`Rollout stage ${input.stageIndex} does not exist`);
  }
  const dwellEnds = input.stageEnteredAt.getTime() + stage.minimumDurationSeconds * 1000;
  if (input.now.getTime() < dwellEnds) {
    return { kind: 'wait', nextEvaluationAt: new Date(dwellEnds) };
  }

  const gates = input.policy.healthGates;
  if (gates) {
    const recheck = new Date(input.now.getTime() + HOLD_RECHECK_SECONDS * 1000);
    const health = input.health;
    if (!health || health.terminalAttempts < gates.minimumCompletedAttempts) {
      return {
        kind: 'hold',
        reason: 'insufficient_data',
        nextEvaluationAt: recheck,
        details: {
          terminalAttempts: health?.terminalAttempts ?? 0,
          minimumCompletedAttempts: gates.minimumCompletedAttempts,
        },
      };
    }
    const windowStart = healthWindowStart(input).getTime();
    if (!health.latestReportAt || health.latestReportAt.getTime() < windowStart) {
      return { kind: 'hold', reason: 'stale_data', nextEvaluationAt: recheck, details: {} };
    }
    const failureRate = rateBps(health.failedAttempts, health.terminalAttempts) ?? 0;
    if (failureRate > gates.maxFailureRateBps) {
      return {
        kind: 'pause',
        reason: 'failure_threshold_exceeded',
        details: {
          failureRateBps: failureRate,
          maxFailureRateBps: gates.maxFailureRateBps,
          failedAttempts: health.failedAttempts,
          terminalAttempts: health.terminalAttempts,
        },
      };
    }
    if (
      gates.maxOverduePendingAttempts !== undefined &&
      health.overduePendingAttempts > gates.maxOverduePendingAttempts
    ) {
      return {
        kind: 'hold',
        reason: 'coverage_not_met',
        nextEvaluationAt: recheck,
        details: {
          overduePendingAttempts: health.overduePendingAttempts,
          maxOverduePendingAttempts: gates.maxOverduePendingAttempts,
        },
      };
    }
  }

  const toStage = input.stageIndex + 1;
  const next = input.policy.stages[toStage];
  if (!next) {
    // Already at the last stage (10000 bps): complete.
    return { kind: 'advance', toStage: input.stageIndex, targetBps: MAX_BPS, completes: true };
  }
  return {
    kind: 'advance',
    toStage,
    targetBps: next.targetBps,
    completes: next.targetBps === MAX_BPS,
  };
}

/** When the first evaluation of a stage is due. */
export function stageEvaluationAt(
  policy: RolloutPolicy,
  stageIndex: number,
  enteredAt: Date,
): Date {
  const stage = policy.stages[stageIndex];
  return new Date(enteredAt.getTime() + (stage?.minimumDurationSeconds ?? 0) * 1000);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strictly parses an untrusted policy value (request body or stored JSON).
 * Returns null unless the shape matches exactly and `validatePolicy` passes.
 */
export function parsePolicy(value: unknown): RolloutPolicy | null {
  if (!isRecord(value) || !Array.isArray(value.stages)) {
    return null;
  }
  const allowed = new Set(['stages', 'healthGates']);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return null;
  }
  const stages: RolloutStage[] = [];
  for (const raw of value.stages) {
    if (
      !isRecord(raw) ||
      Object.keys(raw).length !== 2 ||
      typeof raw.targetBps !== 'number' ||
      typeof raw.minimumDurationSeconds !== 'number'
    ) {
      return null;
    }
    stages.push({ targetBps: raw.targetBps, minimumDurationSeconds: raw.minimumDurationSeconds });
  }
  let healthGates: HealthGates | undefined;
  if (value.healthGates !== undefined) {
    const gates = value.healthGates;
    const gateKeys = new Set([
      'windowSeconds',
      'minimumCompletedAttempts',
      'maxFailureRateBps',
      'maxOverduePendingAttempts',
      'onInsufficientData',
      'onThresholdExceeded',
    ]);
    if (
      !isRecord(gates) ||
      Object.keys(gates).some((key) => !gateKeys.has(key)) ||
      typeof gates.windowSeconds !== 'number' ||
      typeof gates.minimumCompletedAttempts !== 'number' ||
      typeof gates.maxFailureRateBps !== 'number' ||
      (gates.maxOverduePendingAttempts !== undefined &&
        typeof gates.maxOverduePendingAttempts !== 'number') ||
      gates.onInsufficientData !== 'hold' ||
      gates.onThresholdExceeded !== 'pause'
    ) {
      return null;
    }
    healthGates = {
      windowSeconds: gates.windowSeconds,
      minimumCompletedAttempts: gates.minimumCompletedAttempts,
      maxFailureRateBps: gates.maxFailureRateBps,
      ...(typeof gates.maxOverduePendingAttempts === 'number'
        ? { maxOverduePendingAttempts: gates.maxOverduePendingAttempts }
        : {}),
      onInsufficientData: 'hold',
      onThresholdExceeded: 'pause',
    };
  }
  const policy: RolloutPolicy = healthGates ? { stages, healthGates } : { stages };
  return validatePolicy(policy) === null ? policy : null;
}
