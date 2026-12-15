import { constantTimeEqualHex, generateSecret, sha256Hex } from './secrets';

describe('secrets', () => {
  it('generates distinct 256-bit base64url secrets', () => {
    const a = generateSecret();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateSecret()).not.toBe(a);
  });

  it('compares hex digests in constant time and rejects length mismatches', () => {
    const digest = sha256Hex('value');
    expect(constantTimeEqualHex(digest, sha256Hex('value'))).toBe(true);
    expect(constantTimeEqualHex(digest, sha256Hex('other'))).toBe(false);
    expect(constantTimeEqualHex(digest, digest.slice(0, 10))).toBe(false);
    expect(constantTimeEqualHex('', '')).toBe(false);
  });
});
