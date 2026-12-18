import { cohortBucket, isInCohort } from './cohort';
import { targetKey, type ArtifactTarget, type ReleaseStatus } from './releases';
import { isActiveRollout, type RolloutStatus } from './rollouts';
import { compareVersions } from './versions';

export interface SelectableRelease {
  releaseId: string;
  version: string;
  status: ReleaseStatus;
  /** Withdrawn from the installation's channel. */
  withdrawn: boolean;
  /** Finalized artifact targets of the release. */
  targets: readonly ArtifactTarget[];
}

export interface SelectionInput {
  installationId: string;
  currentVersion: string;
  target: ArtifactTarget;
  /** The channel's current approved baseline, if any. */
  baseline: SelectableRelease | null;
  /** The channel's active (or most recent) rollout, if any. */
  rollout: {
    rolloutId: string;
    status: RolloutStatus;
    percentageBps: number;
    cohortSalt: string;
    release: SelectableRelease;
  } | null;
  /** The version the installation runs is a revoked release of this app. */
  currentReleaseRevoked: boolean;
  /**
   * Release IDs listed in the channel's current signed head (ADR 0021) when
   * the application's freshness mode is `enforce`, otherwise null. When set, only
   * these releases are candidates; an empty set (no head yet) offers
   * nothing, so the server never makes offers its enforcing clients reject.
   */
  permitted?: ReadonlySet<string> | null;
}

export type SelectionResult =
  | {
      kind: 'offer';
      releaseId: string;
      rolloutId: string | null;
      /** The offer is a recovery from a revoked current release. */
      currentReleaseRevoked: boolean;
    }
  | { kind: 'up_to_date' }
  | { kind: 'no_eligible_update' }
  | { kind: 'unsupported_target' }
  | { kind: 'current_release_revoked' };

const offerable = (release: SelectableRelease): boolean =>
  release.status === 'published' && !release.withdrawn;

const permittedBy =
  (permitted: ReadonlySet<string> | null | undefined) =>
  (release: SelectableRelease): boolean =>
    !permitted || permitted.has(release.releaseId);

const supports = (release: SelectableRelease, target: ArtifactTarget): boolean =>
  release.targets.some((candidate) => targetKey(candidate) === targetKey(target));

/**
 * The channel baseline: the highest-version approved release, among those
 * the signed head lists when `permitted` is set (freshness mode `enforce`,
 * ADR 0021). An approved release the head does not list yet is skipped like
 * a revoked one, so the channel falls back to the previous approved release.
 */
export function channelBaseline<T extends { releaseId: string; version: string }>(
  approved: readonly T[],
  permitted: ReadonlySet<string> | null = null,
): T | null {
  return approved.reduce<T | null>(
    (best, release) =>
      (!permitted || permitted.has(release.releaseId)) &&
      (!best || compareVersions(release.version, best.version) > 0)
        ? release
        : best,
    null,
  );
}

/**
 * Chooses what to offer an installation (HANDOVER §8 "Update selection").
 *
 * - Only published, non-withdrawn releases with an artifact for the
 *   installation's exact target are offered.
 * - Only versions with strictly higher SemVer precedence than the current
 *   version are offered: no downgrades, also when a rollout is paused or
 *   revoked or the installation changed channels.
 * - An active rollout's candidate goes only to installations in its cohort;
 *   everyone else falls back to the channel baseline.
 * - In freshness mode `enforce`, a release missing from the
 *   channel's signed head is treated like a withdrawn one (ADR 0021).
 */
export function selectUpdate(input: SelectionInput): SelectionResult {
  const isNewer = (release: SelectableRelease): boolean =>
    compareVersions(release.version, input.currentVersion) > 0;
  const inHead = permittedBy(input.permitted);

  const options: { release: SelectableRelease; rolloutId: string | null }[] = [];
  let candidateOutsideCohort = false;
  const rollout = input.rollout;
  if (
    rollout &&
    isActiveRollout(rollout.status) &&
    offerable(rollout.release) &&
    inHead(rollout.release) &&
    isNewer(rollout.release)
  ) {
    const bucket = cohortBucket(rollout.rolloutId, rollout.cohortSalt, input.installationId);
    if (isInCohort(bucket, rollout.percentageBps)) {
      options.push({ release: rollout.release, rolloutId: rollout.rolloutId });
    } else {
      candidateOutsideCohort = true;
    }
  }
  if (
    input.baseline &&
    offerable(input.baseline) &&
    inHead(input.baseline) &&
    isNewer(input.baseline)
  ) {
    options.push({ release: input.baseline, rolloutId: null });
  }

  const compatible = options.filter((option) => supports(option.release, input.target));
  const best = compatible.reduce<(typeof compatible)[number] | null>(
    (chosen, option) =>
      !chosen || compareVersions(option.release.version, chosen.release.version) > 0
        ? option
        : chosen,
    null,
  );
  if (best) {
    return {
      kind: 'offer',
      releaseId: best.release.releaseId,
      rolloutId: best.rolloutId,
      currentReleaseRevoked: input.currentReleaseRevoked,
    };
  }
  if (input.currentReleaseRevoked) {
    return { kind: 'current_release_revoked' };
  }
  if (options.length > 0) {
    return { kind: 'unsupported_target' };
  }
  if (candidateOutsideCohort) {
    return { kind: 'no_eligible_update' };
  }
  return { kind: 'up_to_date' };
}
