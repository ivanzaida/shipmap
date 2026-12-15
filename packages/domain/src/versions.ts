import { SemVer, compare } from 'semver';

export interface ParsedVersion {
  /** The version exactly as published. */
  text: string;
  /**
   * The version without build metadata. Two versions have equal SemVer
   * precedence exactly when their precedence keys are equal, so a unique index
   * on this key rejects ambiguous versions such as `1.0.0+a` / `1.0.0+b`.
   */
  precedenceKey: string;
}

const MAX_VERSION_LENGTH = 128;

/** Parses strict SemVer 2.0.0 (no `v` prefix, no loose forms). */
export function parseVersion(text: string): ParsedVersion | null {
  if (text.length === 0 || text.length > MAX_VERSION_LENGTH || text.trim() !== text) {
    return null;
  }
  let parsed: SemVer;
  try {
    parsed = new SemVer(text, { loose: false });
  } catch {
    return null;
  }
  // `semver` normalizes some inputs; require the exact canonical text.
  const build = parsed.build.length > 0 ? `+${parsed.build.join('.')}` : '';
  if (`${parsed.version}${build}` !== text) {
    return null;
  }
  return { text, precedenceKey: parsed.version };
}

/** SemVer precedence comparison; build metadata is ignored. Never string order. */
export function compareVersions(a: string, b: string): number {
  return compare(a, b, { loose: false });
}
