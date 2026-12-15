/**
 * Validation and normalization for human-chosen identifiers.
 */

/** Lowercase, 2–63 chars, letters/digits/hyphen, no leading/trailing hyphen. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function isValidSlug(value: string): boolean {
  return value.length >= 2 && SLUG_PATTERN.test(value);
}

/**
 * Normalizes an email address for identity lookups: trims surrounding
 * whitespace and lowercases the whole address. Returns null when the value is
 * not a plausible single address.
 */
export function normalizeEmail(value: string): string | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 254) {
    return null;
  }
  const at = trimmed.indexOf('@');
  if (at <= 0 || at !== trimmed.lastIndexOf('@') || at === trimmed.length - 1) {
    return null;
  }
  if (/\s/.test(trimmed)) {
    return null;
  }
  return trimmed;
}
