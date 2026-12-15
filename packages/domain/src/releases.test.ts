import { describe, expect, it } from 'vitest';
import {
  checkPublish,
  checkRevoke,
  compareTargets,
  isMutableRelease,
  isOfferable,
} from './releases';

describe('release lifecycle', () => {
  it('publishes only drafts', () => {
    expect(checkPublish('draft')).toBeNull();
    expect(checkPublish('published')).toBe('release_not_draft');
    expect(checkPublish('revoked')).toBe('release_not_draft');
  });

  it('revokes only published releases; revoked is terminal', () => {
    expect(checkRevoke('published')).toBeNull();
    expect(checkRevoke('draft')).toBe('release_not_published');
    expect(checkRevoke('revoked')).toBe('release_not_published');
  });

  it('allows changes only to drafts', () => {
    expect(isMutableRelease('draft')).toBe(true);
    expect(isMutableRelease('published')).toBe(false);
    expect(isMutableRelease('revoked')).toBe(false);
  });

  it('never offers revoked, draft or withdrawn releases', () => {
    expect(isOfferable('published', null)).toBe(true);
    expect(isOfferable('revoked', null)).toBe(false);
    expect(isOfferable('draft', null)).toBe(false);
    expect(isOfferable('published', new Date())).toBe(false);
  });
});

describe('compareTargets', () => {
  it('orders by platform, arch, then package type', () => {
    const targets = [
      { platform: 'windows', arch: 'x86_64', packageType: 'msi' },
      { platform: 'linux', arch: 'x86_64', packageType: 'deb' },
      { platform: 'linux', arch: 'aarch64', packageType: 'deb' },
      { platform: 'linux', arch: 'x86_64', packageType: 'appimage' },
    ] as const;
    expect(
      [...targets].sort(compareTargets).map((t) => `${t.platform}/${t.arch}/${t.packageType}`),
    ).toEqual([
      'linux/aarch64/deb',
      'linux/x86_64/appimage',
      'linux/x86_64/deb',
      'windows/x86_64/msi',
    ]);
  });
});
