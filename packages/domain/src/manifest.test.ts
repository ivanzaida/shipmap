import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  checkManifestAgainstRelease,
  decodePublicKey,
  decodeSignature,
  parseManifestV1,
  sha256Hex,
  signingKeyId,
  verifyManifestSignature,
  type ManifestV1,
} from './manifest';

interface Vectors {
  key: { publicKey: string; keyId: string };
  otherKey: { publicKey: string; keyId: string };
  valid: { manifest: ManifestV1; canonical: string; manifestDigest: string; signature: string };
  invalid: { name: string; canonical: string; signature: string; expect: string }[];
}

const vectors = JSON.parse(
  readFileSync(join(__dirname, '../../../docs/test-vectors/manifest-v1.json'), 'utf8'),
) as Vectors;

const bytes = (b64u: string): Uint8Array => Buffer.from(b64u, 'base64url');
const publicKey = (): Uint8Array => {
  const key = decodePublicKey(vectors.key.publicKey);
  if (!key) {
    throw new Error('vector public key does not decode');
  }
  return key;
};

/** The full client-side verification order: signature first, then format. */
function verifyVector(canonical: string, signature: string): string {
  const sig = decodeSignature(signature);
  if (!sig || !verifyManifestSignature(publicKey(), bytes(canonical), sig)) {
    return 'signature_invalid';
  }
  const parsed = parseManifestV1(bytes(canonical));
  return parsed.ok ? 'ok' : parsed.error;
}

describe('manifest v1 shared test vectors (ADR 0009)', () => {
  it('derives the key id from the public key', () => {
    expect(signingKeyId(publicKey())).toBe(vectors.key.keyId);
  });

  it('serializes the manifest to exactly the canonical bytes', () => {
    expect(canonicalJson(vectors.valid.manifest)).toBe(
      Buffer.from(vectors.valid.canonical, 'base64url').toString('utf8'),
    );
    expect(sha256Hex(bytes(vectors.valid.canonical))).toBe(vectors.valid.manifestDigest);
  });

  it('verifies and parses the valid vector', () => {
    expect(verifyVector(vectors.valid.canonical, vectors.valid.signature)).toBe('ok');
    const parsed = parseManifestV1(bytes(vectors.valid.canonical));
    expect(parsed).toEqual({ ok: true, manifest: vectors.valid.manifest });
  });

  for (const vector of vectors.invalid) {
    it(`rejects ${vector.name} as ${vector.expect}`, () => {
      expect(verifyVector(vector.canonical, vector.signature)).toBe(vector.expect);
    });
  }
});

describe('parseManifestV1', () => {
  const valid = vectors.valid.manifest;
  const encode = (value: unknown): Uint8Array => Buffer.from(JSON.stringify(value), 'utf8');
  const canonicalBytes = (value: unknown): Uint8Array => Buffer.from(canonicalJson(value), 'utf8');

  it('rejects unknown fields, wrong schema and malformed values', () => {
    const cases: unknown[] = [
      { ...valid, extra: 'x' },
      { ...valid, schema: 'shipmap.manifest.v2' },
      { ...valid, version: 'v1.4.0' },
      { ...valid, applicationId: valid.applicationId.toUpperCase() },
      { ...valid, issuedAt: '2026-12-15T10:00:00.000Z' },
      { ...valid, artifacts: [] },
      { ...valid, artifacts: [{ ...valid.artifacts[0], size: 0 }] },
      { ...valid, artifacts: [{ ...valid.artifacts[0], sha256: 'ABC' }] },
      { ...valid, artifacts: [{ ...valid.artifacts[0], platform: 'android' }] },
    ];
    for (const value of cases) {
      expect(parseManifestV1(canonicalBytes(value))).toEqual({
        ok: false,
        error: 'invalid_manifest',
      });
    }
  });

  it('rejects unsorted or duplicate artifact targets', () => {
    const [first, second] = valid.artifacts;
    expect(parseManifestV1(canonicalBytes({ ...valid, artifacts: [second, first] }))).toEqual({
      ok: false,
      error: 'invalid_manifest',
    });
    expect(parseManifestV1(canonicalBytes({ ...valid, artifacts: [first, first] }))).toEqual({
      ok: false,
      error: 'invalid_manifest',
    });
  });

  it('rejects non-canonical key order and invalid UTF-8', () => {
    expect(parseManifestV1(encode(valid))).toEqual({ ok: false, error: 'non_canonical_manifest' });
    expect(parseManifestV1(Uint8Array.from([0xff, 0xfe]))).toEqual({
      ok: false,
      error: 'invalid_manifest',
    });
  });
});

describe('checkManifestAgainstRelease', () => {
  const manifest = vectors.valid.manifest;
  const facts = {
    applicationId: manifest.applicationId,
    releaseId: manifest.releaseId,
    version: manifest.version,
    artifacts: manifest.artifacts,
  };
  const now = new Date('2026-12-15T10:00:00Z');

  it('accepts a manifest that matches the draft exactly', () => {
    expect(checkManifestAgainstRelease(manifest, facts, now)).toEqual([]);
  });

  it('reports identity, version, time and artifact mismatches', () => {
    expect(
      checkManifestAgainstRelease(
        manifest,
        {
          applicationId: '00000000-0000-4000-8000-000000000000',
          releaseId: '00000000-0000-4000-8000-000000000001',
          version: '1.4.0',
          artifacts: manifest.artifacts.slice(0, 1),
        },
        new Date('2026-12-15T09:00:00Z'),
      ),
    ).toEqual([
      'application_mismatch',
      'release_mismatch',
      'version_mismatch',
      'issued_in_future',
      'artifact_set_mismatch',
    ]);
  });

  it('detects a digest or size that differs from the finalized artifact', () => {
    const [first, second] = manifest.artifacts;
    if (!first || !second) {
      throw new Error('vector needs two artifacts');
    }
    expect(
      checkManifestAgainstRelease(
        manifest,
        { ...facts, artifacts: [{ ...first, size: first.size + 1 }, second] },
        now,
      ),
    ).toEqual(['artifact_set_mismatch']);
    expect(
      checkManifestAgainstRelease(
        manifest,
        { ...facts, artifacts: [first, { ...second, sha256: '0'.repeat(64) }] },
        now,
      ),
    ).toEqual(['artifact_set_mismatch']);
  });
});

describe('key and signature decoding', () => {
  it('rejects padded, wrong-length and non-base64url values', () => {
    expect(decodePublicKey(`${vectors.key.publicKey}=`)).toBeNull();
    expect(decodePublicKey(vectors.key.publicKey.slice(1))).toBeNull();
    expect(decodePublicKey('+'.repeat(43))).toBeNull();
    expect(decodeSignature(vectors.valid.signature.slice(2))).toBeNull();
  });
});
