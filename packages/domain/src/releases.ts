export const RELEASE_STATUSES = ['draft', 'published', 'revoked'] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export const PLATFORMS = ['windows', 'macos', 'linux'] as const;
export type Platform = (typeof PLATFORMS)[number];

export const ARCHITECTURES = ['x86_64', 'aarch64'] as const;
export type Architecture = (typeof ARCHITECTURES)[number];

/** Installer/package formats produced by external build pipelines (ADR 0007). */
export const PACKAGE_TYPES = [
  'msi',
  'msix',
  'nsis',
  'dmg',
  'pkg',
  'app-tar-gz',
  'appimage',
  'deb',
  'rpm',
  'tar-gz',
  'zip',
] as const;
export type PackageType = (typeof PACKAGE_TYPES)[number];

export interface ArtifactTarget {
  platform: Platform;
  arch: Architecture;
  packageType: PackageType;
}

export function targetKey(target: ArtifactTarget): string {
  return `${target.platform}/${target.arch}/${target.packageType}`;
}

/** Orders targets by platform, then arch, then package type (ADR 0009). */
export function compareTargets(a: ArtifactTarget, b: ArtifactTarget): number {
  return (
    compareAscii(a.platform, b.platform) ||
    compareAscii(a.arch, b.arch) ||
    compareAscii(a.packageType, b.packageType)
  );
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export type ReleaseTransitionDenial = 'release_not_draft' | 'release_not_published';

/** Draft → published → revoked. Revoked is terminal; nothing returns to draft. */
export function checkPublish(status: ReleaseStatus): ReleaseTransitionDenial | null {
  return status === 'draft' ? null : 'release_not_draft';
}

export function checkRevoke(status: ReleaseStatus): ReleaseTransitionDenial | null {
  return status === 'published' ? null : 'release_not_published';
}

/** Artifacts and notes can change only while the release is a draft. */
export function isMutableRelease(status: ReleaseStatus): boolean {
  return status === 'draft';
}

/**
 * Whether a release in a channel may be offered to clients at all. Revoked,
 * draft and withdrawn releases are never offerable. Rollout eligibility is
 * evaluated on top of this in M3.
 */
export function isOfferable(status: ReleaseStatus, withdrawnAt: Date | null): boolean {
  return status === 'published' && withdrawnAt === null;
}
