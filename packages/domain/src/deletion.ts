import { holdsChannelSlot, type RolloutStatus } from './rollouts';

/**
 * Deletion rules for channels, applications and organizations (ADR 0019).
 * Deletion is immediate and final, so the request must echo the slug of what
 * it deletes.
 */

/** The confirmation must equal the slug exactly: no trimming, no case folding. */
export function confirmsDeletion(slug: string, confirmation: string): boolean {
  return confirmation === slug;
}

export type ChannelDeletionDenial = 'default_channel' | 'active_rollout';

export interface ChannelDeletionState {
  /** The channel is its application's default channel. */
  isDefault: boolean;
  /** Statuses of every rollout on the channel. */
  rolloutStatuses: readonly RolloutStatus[];
}

/**
 * A channel can be deleted unless it is the default channel (installations
 * would have nowhere to go) or a rollout still occupies it (scheduled,
 * running or paused): rollouts end only through the rollout paths.
 */
export function evaluateChannelDeletion(state: ChannelDeletionState): ChannelDeletionDenial | null {
  if (state.isDefault) {
    return 'default_channel';
  }
  if (state.rolloutStatuses.some(holdsChannelSlot)) {
    return 'active_rollout';
  }
  return null;
}
