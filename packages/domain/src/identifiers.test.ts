import { describe, expect, it } from 'vitest';
import { isValidSlug, normalizeEmail } from './identifiers';

describe('isValidSlug', () => {
  it.each(['ab', 'acme', 'acme-desktop', 'a1', '9lives'])('accepts %s', (slug) => {
    expect(isValidSlug(slug)).toBe(true);
  });

  it.each(['a', 'Acme', '-acme', 'acme-', 'ac_me', 'ac me', 'x'.repeat(64), ''])(
    'rejects %j',
    (slug) => {
      expect(isValidSlug(slug)).toBe(false);
    },
  );
});

describe('normalizeEmail', () => {
  it('trims and lowercases', () => {
    expect(normalizeEmail('  Alice@Example.COM ')).toBe('alice@example.com');
  });

  it.each(['', 'alice', '@example.com', 'alice@', 'a@b@c', 'al ice@example.com'])(
    'rejects %j',
    (value) => {
      expect(normalizeEmail(value)).toBeNull();
    },
  );
});
