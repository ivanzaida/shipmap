import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { cohortBucket } from './cohort';
import type { ArtifactTarget } from './releases';
import {
  channelBaseline,
  selectUpdate,
  type SelectableRelease,
  type SelectionInput,
} from './selection';

const win: ArtifactTarget = { platform: 'windows', arch: 'x86_64', packageType: 'msi' };
const mac: ArtifactTarget = { platform: 'macos', arch: 'aarch64', packageType: 'dmg' };

function release(version: string, overrides: Partial<SelectableRelease> = {}): SelectableRelease {
  return {
    releaseId: `r-${version}`,
    version,
    status: 'published',
    withdrawn: false,
    targets: [win],
    ...overrides,
  };
}

const rolloutId = randomUUID();
const salt = 'AAAAAAAAAAAAAAAAAAAAAA';

/** Finds an installation whose bucket is inside / outside a percentage. */
function installation(inside: boolean, bps: number): string {
  for (;;) {
    const id = randomUUID();
    if (cohortBucket(rolloutId, salt, id) < bps === inside) {
      return id;
    }
  }
}

function input(overrides: Partial<SelectionInput>): SelectionInput {
  return {
    installationId: randomUUID(),
    currentVersion: '1.0.0',
    target: win,
    baseline: null,
    rollout: null,
    currentReleaseRevoked: false,
    ...overrides,
  };
}

const rollout = (
  r: SelectableRelease,
  percentageBps: number,
  status: 'running' | 'paused' | 'cancelled' | 'revoked' | 'completed' = 'running',
) => ({
  rolloutId,
  status,
  percentageBps,
  cohortSalt: salt,
  release: r,
});

describe('selectUpdate', () => {
  it('is up to date with nothing newer', () => {
    expect(selectUpdate(input({ baseline: release('1.0.0') }))).toEqual({ kind: 'up_to_date' });
    expect(selectUpdate(input({}))).toEqual({ kind: 'up_to_date' });
  });

  it('offers a newer baseline to everyone', () => {
    expect(selectUpdate(input({ baseline: release('1.1.0') }))).toEqual({
      kind: 'offer',
      releaseId: 'r-1.1.0',
      rolloutId: null,
      currentReleaseRevoked: false,
    });
  });

  it('offers the rollout candidate only inside the cohort', () => {
    const candidate = release('2.0.0');
    const base = release('1.1.0');
    const inside = installation(true, 1000);
    const outside = installation(false, 1000);
    expect(
      selectUpdate(
        input({ installationId: inside, baseline: base, rollout: rollout(candidate, 1000) }),
      ),
    ).toMatchObject({
      kind: 'offer',
      releaseId: 'r-2.0.0',
      rolloutId,
    });
    expect(
      selectUpdate(
        input({ installationId: outside, baseline: base, rollout: rollout(candidate, 1000) }),
      ),
    ).toMatchObject({
      kind: 'offer',
      releaseId: 'r-1.1.0',
      rolloutId: null,
    });
    expect(
      selectUpdate(
        input({
          installationId: outside,
          currentVersion: '1.1.0',
          baseline: base,
          rollout: rollout(candidate, 1000),
        }),
      ),
    ).toEqual({
      kind: 'no_eligible_update',
    });
  });

  it('offers the candidate to nobody at 0 bps and to everybody at 10000 bps', () => {
    const candidate = release('2.0.0');
    for (let i = 0; i < 200; i += 1) {
      const id = randomUUID();
      expect(selectUpdate(input({ installationId: id, rollout: rollout(candidate, 0) })).kind).toBe(
        'no_eligible_update',
      );
      expect(
        selectUpdate(input({ installationId: id, rollout: rollout(candidate, 10000) })),
      ).toMatchObject({ kind: 'offer', releaseId: 'r-2.0.0' });
    }
  });

  it('keeps eligible installations eligible while paused, but not after cancel or revoke', () => {
    const candidate = release('2.0.0');
    const inside = installation(true, 5000);
    expect(
      selectUpdate(input({ installationId: inside, rollout: rollout(candidate, 5000, 'paused') })),
    ).toMatchObject({ kind: 'offer' });
    expect(
      selectUpdate(
        input({ installationId: inside, rollout: rollout(candidate, 5000, 'cancelled') }),
      ).kind,
    ).toBe('up_to_date');
    expect(
      selectUpdate(
        input({
          installationId: inside,
          rollout: rollout(release('2.0.0', { status: 'revoked' }), 5000, 'running'),
        }),
      ).kind,
    ).toBe('up_to_date');
  });

  it('never offers revoked, withdrawn or draft releases', () => {
    for (const baseline of [
      release('3.0.0', { status: 'revoked' }),
      release('3.0.0', { withdrawn: true }),
      release('3.0.0', { status: 'draft' }),
    ]) {
      expect(selectUpdate(input({ baseline })).kind).toBe('up_to_date');
    }
  });

  it('never offers a downgrade or the same version, using SemVer precedence', () => {
    const inside = installation(true, 10000);
    for (const currentVersion of ['2.0.0', '2.0.0+other-build', '2.0.1', '10.0.0']) {
      expect(
        selectUpdate(
          input({
            installationId: inside,
            currentVersion,
            baseline: release('1.9.0'),
            rollout: rollout(release('2.0.0'), 10000),
          }),
        ).kind,
      ).toBe('up_to_date');
    }
    expect(
      selectUpdate(input({ currentVersion: '1.9.0', baseline: release('1.10.0') })),
    ).toMatchObject({ releaseId: 'r-1.10.0' });
    expect(
      selectUpdate(input({ currentVersion: '2.0.0-rc.1', baseline: release('2.0.0') })),
    ).toMatchObject({ releaseId: 'r-2.0.0' });
  });

  it('selects only compatible targets', () => {
    expect(selectUpdate(input({ target: mac, baseline: release('1.1.0') })).kind).toBe(
      'unsupported_target',
    );
    expect(
      selectUpdate(input({ target: mac, baseline: release('1.1.0', { targets: [win, mac] }) })),
    ).toMatchObject({ kind: 'offer' });
    // An incompatible candidate falls back to a compatible baseline.
    const inside = installation(true, 10000);
    expect(
      selectUpdate(
        input({
          installationId: inside,
          target: mac,
          baseline: release('1.1.0', { targets: [mac] }),
          rollout: rollout(release('2.0.0'), 10000),
        }),
      ),
    ).toMatchObject({ kind: 'offer', releaseId: 'r-1.1.0', rolloutId: null });
  });

  it('reports a revoked current release, with a recovery offer when one exists', () => {
    expect(selectUpdate(input({ currentReleaseRevoked: true }))).toEqual({
      kind: 'current_release_revoked',
    });
    expect(
      selectUpdate(input({ currentReleaseRevoked: true, baseline: release('1.0.1') })),
    ).toEqual({
      kind: 'offer',
      releaseId: 'r-1.0.1',
      rolloutId: null,
      currentReleaseRevoked: true,
    });
  });

  describe('with a signed channel head (ADR 0021)', () => {
    it('falls back to the highest approved release the head lists', () => {
      const approved = [release('1.0.0'), release('1.2.0'), release('1.1.0')];
      expect(channelBaseline(approved)?.version).toBe('1.2.0');
      expect(channelBaseline(approved, new Set(['r-1.0.0', 'r-1.1.0']))?.version).toBe('1.1.0');
      expect(channelBaseline(approved, new Set())).toBeNull();
      expect(channelBaseline([])).toBeNull();
    });

    it('offers only releases the head lists', () => {
      const baseline = release('2.0.0');
      const candidate = release('3.0.0');
      const id = installation(true, 5000);
      const both = input({
        installationId: id,
        baseline,
        rollout: rollout(candidate, 5000),
      });
      expect(selectUpdate({ ...both, permitted: new Set([baseline.releaseId]) })).toMatchObject({
        kind: 'offer',
        releaseId: baseline.releaseId,
      });
      expect(
        selectUpdate({ ...both, permitted: new Set([baseline.releaseId, candidate.releaseId]) }),
      ).toMatchObject({ kind: 'offer', releaseId: candidate.releaseId });
      // `null` means freshness mode off: no narrowing.
      expect(selectUpdate({ ...both, permitted: null })).toMatchObject({
        releaseId: candidate.releaseId,
      });
    });

    it('offers nothing while no head exists', () => {
      expect(selectUpdate(input({ baseline: release('2.0.0'), permitted: new Set() }))).toEqual({
        kind: 'up_to_date',
      });
      expect(
        selectUpdate(
          input({ baseline: release('2.0.0'), permitted: new Set(), currentReleaseRevoked: true }),
        ),
      ).toEqual({ kind: 'current_release_revoked' });
    });
  });
});
