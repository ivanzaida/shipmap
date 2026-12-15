import { MAX_BPS, isValidBps } from './cohort';

export const ROLLOUT_STATUSES = [
  'scheduled',
  'running',
  'paused',
  'completed',
  'cancelled',
  'revoked',
] as const;
export type RolloutStatus = (typeof ROLLOUT_STATUSES)[number];

/** A channel has at most one rollout in these states. */
export const ACTIVE_ROLLOUT_STATUSES = [
  'scheduled',
  'running',
  'paused',
] as const satisfies readonly RolloutStatus[];

/** Offers come only from running or paused rollouts; scheduled ones offer nothing yet. */
export function isActiveRollout(status: RolloutStatus): boolean {
  return status === 'running' || status === 'paused';
}

/** Occupies the channel's single active-rollout slot. */
export function holdsChannelSlot(status: RolloutStatus): boolean {
  return status === 'scheduled' || isActiveRollout(status);
}

export type RolloutDenial =
  | 'rollout_not_running'
  | 'rollout_not_paused'
  | 'rollout_not_active'
  | 'percentage_out_of_range'
  | 'percentage_not_increasing';

/**
 * Rollout state machine (HANDOVER §8):
 * scheduled → running ⇄ paused; running → completed;
 * scheduled|running|paused → cancelled|revoked (terminal).
 * A paused rollout keeps its percentage and does not advance until resumed.
 */
export function checkPause(status: RolloutStatus): RolloutDenial | null {
  return status === 'running' ? null : 'rollout_not_running';
}

export function checkResume(status: RolloutStatus): RolloutDenial | null {
  return status === 'paused' ? null : 'rollout_not_paused';
}

export function checkCancel(status: RolloutStatus): RolloutDenial | null {
  return holdsChannelSlot(status) ? null : 'rollout_not_active';
}

export function checkStartPercentage(percentageBps: number): RolloutDenial | null {
  return isValidBps(percentageBps) ? null : 'percentage_out_of_range';
}

/**
 * Manual increases only: percentages never drop implicitly. Reaching 10000
 * completes the rollout and makes the release the channel baseline.
 */
export function checkAdvance(
  status: RolloutStatus,
  currentBps: number,
  targetBps: number,
): RolloutDenial | null {
  if (status !== 'running') {
    return 'rollout_not_running';
  }
  if (!isValidBps(targetBps)) {
    return 'percentage_out_of_range';
  }
  if (targetBps <= currentBps) {
    return 'percentage_not_increasing';
  }
  return null;
}

export function completesRollout(percentageBps: number): boolean {
  return percentageBps === MAX_BPS;
}
