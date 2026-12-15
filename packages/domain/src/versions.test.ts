import { describe, expect, it } from 'vitest';
import { compareVersions, parseVersion } from './versions';

describe('parseVersion', () => {
  it.each([
    ['1.0.0', '1.0.0'],
    ['1.4.0-beta.2', '1.4.0-beta.2'],
    ['2.0.0+build.7', '2.0.0'],
    ['2.0.0-rc.1+sha.abc', '2.0.0-rc.1'],
  ])('accepts %s with precedence key %s', (text, key) => {
    expect(parseVersion(text)).toEqual({ text, precedenceKey: key });
  });

  it.each(['v1.0.0', '1.0', '01.0.0', '1.0.0-01', ' 1.0.0', '1.0.0 ', '=1.0.0', '', 'latest'])(
    'rejects %j',
    (text) => {
      expect(parseVersion(text)).toBeNull();
    },
  );

  it('gives versions that differ only in build metadata the same precedence key', () => {
    expect(parseVersion('1.0.0+a')?.precedenceKey).toBe(parseVersion('1.0.0+b')?.precedenceKey);
  });
});

describe('compareVersions', () => {
  it('uses SemVer precedence, not string order', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBe(1);
    expect(compareVersions('1.0.0-alpha', '1.0.0')).toBe(-1);
    expect(compareVersions('1.0.0-alpha.10', '1.0.0-alpha.9')).toBe(1);
    expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0);
  });
});
