import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HEAD_MAX_RELEASES,
  canonicalHeadBytes,
  checkHeadSignatures,
  checkHeadSubmission,
  formatHeadTimestamp,
  headExpiryDue,
  headFreshness,
  parseHeadTimestamp,
  parseHeadV1,
  permittedHeadReleases,
  verifyHeadSubmission,
  type HeadReleaseFacts,
  type HeadSignature,
  type HeadV1,
  type RegisteredHeadKey,
  type SigningKeyPurpose,
} from './head';
import { decodePublicKey, sha256Hex, signingKeyId, verifyManifestSignature } from './manifest';

interface VectorKey {
  publicKey: string;
  keyId: string;
}
interface VectorCase {
  name: string;
  document: string;
  signatures: HeadSignature[];
  now: string;
  expect: string;
  detail: string | null;
  server: { storedSequence: number; expect: string } | null;
}
interface Vectors {
  keys: Record<string, VectorKey>;
  applicationId: string;
  channel: string;
  valid: { head: HeadV1; canonical: string; digest: string; signatures: HeadSignature[] };
  server: {
    keys: { name: string; purpose: SigningKeyPurpose }[];
    releases: Omit<HeadReleaseFacts, 'status'>[];
  };
  cases: VectorCase[];
}

const vectors = JSON.parse(
  readFileSync(join(__dirname, '../../../docs/test-vectors/head-v1.json'), 'utf8'),
) as Vectors;

const bytes = (b64u: string): Uint8Array => Buffer.from(b64u, 'base64url');
const publicKey = (name: string): Uint8Array => {
  const key = vectors.keys[name];
  const raw = key ? decodePublicKey(key.publicKey) : null;
  if (!raw) {
    throw new Error(`vector key ${name} does not decode`);
  }
  return raw;
};

const registered: RegisteredHeadKey[] = vectors.server.keys.map(({ name, purpose }) => ({
  keyId: vectors.keys[name]?.keyId ?? '',
  publicKey: publicKey(name),
  purpose,
  status: 'active',
}));
const releaseFacts = new Map<string, HeadReleaseFacts>(
  vectors.server.releases.map((release) => [
    release.releaseId,
    { ...release, status: 'published' },
  ]),
);

describe('channel head v1 shared test vectors (ADR 0021), server side', () => {
  it('derives every key id from its public key', () => {
    for (const name of Object.keys(vectors.keys)) {
      expect(signingKeyId(publicKey(name))).toBe(vectors.keys[name]?.keyId);
    }
  });

  it('serializes the valid head to exactly the canonical bytes', () => {
    expect(canonicalHeadBytes(vectors.valid.head).toString('base64url')).toBe(
      vectors.valid.canonical,
    );
    expect(sha256Hex(bytes(vectors.valid.canonical))).toBe(vectors.valid.digest);
    expect(parseHeadV1(bytes(vectors.valid.canonical))).toEqual({
      ok: true,
      head: vectors.valid.head,
      digest: vectors.valid.digest,
    });
  });

  for (const vector of vectors.cases) {
    const server = vector.server;
    if (!server) {
      continue;
    }
    it(`answers ${vector.name} with ${server.expect}`, () => {
      const result = verifyHeadSubmission(
        bytes(vector.document),
        vector.signatures,
        registered,
        {
          applicationId: vectors.applicationId,
          channel: vectors.channel,
          storedSequence: server.storedSequence,
          releases: releaseFacts,
          now: new Date(vector.now),
        },
        verifyManifestSignature,
      );
      expect(result.ok ? 'ok' : result.code).toBe(server.expect);
    });
  }

  it('parses the bytes of every client-side format case to the same detail', () => {
    const formatDetails = new Set([
      'non_canonical',
      'unknown_or_missing_field',
      'schema',
      'expiry_not_after_issue',
      'validity_too_long',
      'too_many_releases',
      'unsorted_or_duplicate_releases',
      'too_large',
    ]);
    const checked = vectors.cases.filter(
      (vector) => vector.detail !== null && formatDetails.has(vector.detail),
    );
    expect(checked.length).toBe(formatDetails.size);
    for (const vector of checked) {
      const parsed = parseHeadV1(bytes(vector.document));
      expect(parsed.ok ? 'ok' : parsed.detail, vector.name).toBe(vector.detail);
    }
  });

  it('refuses a revoked freshness key', () => {
    const valid = vectors.cases.find((vector) => vector.name === 'valid');
    if (!valid) throw new Error('missing valid vector');
    const result = verifyHeadSubmission(
      bytes(valid.document),
      valid.signatures,
      registered.map((key) => ({ ...key, status: 'revoked' as const })),
      {
        applicationId: vectors.applicationId,
        channel: vectors.channel,
        storedSequence: null,
        releases: releaseFacts,
        now: new Date(valid.now),
      },
      verifyManifestSignature,
    );
    expect(result).toEqual({ ok: false, code: 'signing_key_revoked' });
  });
});

/** Sorted-key JSON without the canonical value-domain checks, to build bad inputs. */
function sortedJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(sortedJson).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, item]) => `${JSON.stringify(key)}:${sortedJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

describe('parseHeadV1', () => {
  const valid = vectors.valid.head;
  const encode = (value: HeadV1): Uint8Array => canonicalHeadBytes(value);

  it('rejects malformed fields', () => {
    const cases: [Partial<Record<keyof HeadV1, unknown>>, string][] = [
      [{ sequence: 0 }, 'bad_field'],
      [{ sequence: 1.5 }, 'bad_field'],
      [{ channel: 'Stable' }, 'bad_field'],
      [{ channel: 'a' }, 'bad_field'],
      [{ applicationId: '6F1C2A3E-8B4D-4C5E-9F60-718293A4B5C6' }, 'bad_field'],
      [{ issuedAt: '2026-12-18T00:00:00.000Z' }, 'bad_field'],
      [{ issuedAt: '2026-12-18T25:00:00Z' }, 'bad_field'],
      [{ releases: [{ ...valid.releases[0], version: 'v1.0.0' }] }, 'bad_field'],
      [{ releases: [{ ...valid.releases[0], extra: 'x' }] }, 'bad_field'],
      [{ schema: 'shipmap.manifest.v1' }, 'schema'],
    ];
    for (const [overrides, detail] of cases) {
      const text = sortedJson({ ...valid, ...overrides });
      const parsed = parseHeadV1(Buffer.from(text, 'utf8'));
      expect(parsed.ok ? 'ok' : parsed.detail, JSON.stringify(overrides)).toBe(detail);
    }
  });

  it('accepts an empty release list and exactly 90 days of validity', () => {
    const parsed = parseHeadV1(
      encode({ ...valid, releases: [], expiresAt: '2027-03-18T00:00:00Z' }),
    );
    expect(parsed.ok).toBe(true);
  });

  it('rejects unsorted releases even when canonical', () => {
    const reversed = [...valid.releases].reverse();
    const unsorted = Buffer.from(
      canonicalHeadBytes({ ...valid, releases: [] })
        .toString('utf8')
        .replace(
          '"releases":[]',
          `"releases":[${reversed
            .map(
              (r) =>
                `{"manifestSha256":"${r.manifestSha256}","releaseId":"${r.releaseId}","version":"${r.version}"}`,
            )
            .join(',')}]`,
        ),
      'utf8',
    );
    const parsed = parseHeadV1(unsorted);
    expect(parsed.ok ? 'ok' : parsed.detail).toBe('unsorted_or_duplicate_releases');
  });
});

describe('timestamps', () => {
  it('round-trips RFC 3339 seconds and refuses anything else', () => {
    expect(parseHeadTimestamp('2027-01-01T00:00:00Z')).toBe(1798761600);
    expect(formatHeadTimestamp(1798761600)).toBe('2027-01-01T00:00:00Z');
    expect(parseHeadTimestamp('2027-02-30T00:00:00Z')).toBeNull();
    expect(parseHeadTimestamp('2027-01-01 00:00:00Z')).toBeNull();
    expect(parseHeadTimestamp(5)).toBeNull();
  });
});

describe('checkHeadSignatures', () => {
  const signature = vectors.valid.signatures[0];
  if (!signature) throw new Error('missing signature');

  it('wants one or two well-formed signatures by distinct keys', () => {
    expect(checkHeadSignatures([signature])).toBe(true);
    expect(checkHeadSignatures([])).toBe(false);
    expect(checkHeadSignatures([signature, signature])).toBe(false);
    expect(
      checkHeadSignatures([
        signature,
        { ...signature, keyId: 'a'.repeat(32) },
        { ...signature, keyId: 'b'.repeat(32) },
      ]),
    ).toBe(false);
    expect(checkHeadSignatures([{ ...signature, keyId: 'ABC' }])).toBe(false);
    expect(checkHeadSignatures([{ ...signature, signature: 'xyz' }])).toBe(false);
  });
});

describe('checkHeadSubmission', () => {
  const head = vectors.valid.head;
  const now = new Date('2026-12-20T00:00:00Z');
  const context = (overrides: Partial<Parameters<typeof checkHeadSubmission>[1]> = {}) => ({
    applicationId: vectors.applicationId,
    channel: vectors.channel,
    storedSequence: null,
    releases: releaseFacts,
    now,
    ...overrides,
  });

  it('accepts the first head of a channel', () => {
    expect(checkHeadSubmission(head, context())).toEqual([]);
  });

  it('names every release problem', () => {
    const [first, second] = head.releases;
    if (!first || !second) throw new Error('vector head lists two releases');
    const facts = (overrides: Partial<HeadReleaseFacts>): HeadReleaseFacts => ({
      releaseId: first.releaseId,
      version: first.version,
      status: 'published',
      manifestDigest: first.manifestSha256,
      inChannel: true,
      withdrawn: false,
      ...overrides,
    });
    const expectProblem = (overrides: Partial<HeadReleaseFacts> | null, problem: string) => {
      const releases = new Map(releaseFacts);
      if (overrides) {
        releases.set(first.releaseId, facts(overrides));
      } else {
        releases.delete(first.releaseId);
      }
      expect(checkHeadSubmission(head, context({ releases }))).toEqual([
        { code: 'release_not_permitted', releaseId: first.releaseId, problem },
      ]);
    };
    expectProblem(null, 'not_found');
    expectProblem({ status: 'revoked' }, 'not_published');
    expectProblem({ status: 'draft' }, 'not_published');
    expectProblem({ inChannel: false }, 'not_in_channel');
    expectProblem({ withdrawn: true }, 'withdrawn');
    expectProblem({ version: '9.9.9' }, 'version_mismatch');
    expectProblem({ manifestDigest: second.manifestSha256 }, 'digest_mismatch');
  });

  it('allows issuedAt up to five minutes ahead', () => {
    const at = (iso: string) => checkHeadSubmission(head, context({ now: new Date(iso) }));
    expect(at('2026-12-17T23:55:00Z')).toEqual([]);
    expect(at('2026-12-17T23:54:59Z')).toEqual([{ code: 'issued_in_future' }]);
  });
});

describe('permittedHeadReleases', () => {
  it('keeps the newest 32 permitted releases, sorted by release id', () => {
    const candidates = Array.from({ length: 40 }, (_, index) => ({
      releaseId: `00000000-0000-4000-8000-${(1000 - index).toString().padStart(12, '0')}`,
      version: `1.0.${index}`,
      manifestSha256: 'a'.repeat(64),
      permitted: index !== 39,
    }));
    const result = permittedHeadReleases(candidates);
    expect(result).toHaveLength(HEAD_MAX_RELEASES);
    expect(result.map((release) => release.version)).not.toContain('1.0.39');
    expect(result.map((release) => release.version)).toContain('1.0.38');
    expect(result.map((release) => release.version)).not.toContain('1.0.6');
    const ids = result.map((release) => release.releaseId);
    expect(ids).toEqual([...ids].sort());
  });
});

describe('head expiry', () => {
  const expiresAt = new Date('2027-01-01T00:00:00Z');
  const at = (iso: string) => new Date(iso);

  it('classifies freshness', () => {
    expect(headFreshness(expiresAt, at('2026-12-20T00:00:00Z'))).toBe('fresh');
    expect(headFreshness(expiresAt, at('2026-12-29T00:00:00Z'))).toBe('expiring');
    expect(headFreshness(expiresAt, at('2027-01-01T00:00:00Z'))).toBe('expired');
  });

  it('warns once three days ahead and once on expiry, never for old heads', () => {
    expect(headExpiryDue(expiresAt, 0, at('2026-12-28T00:00:00Z'))).toBeNull();
    expect(headExpiryDue(expiresAt, 0, at('2026-12-29T00:00:00Z'))).toBe(1);
    expect(headExpiryDue(expiresAt, 1, at('2026-12-30T00:00:00Z'))).toBeNull();
    expect(headExpiryDue(expiresAt, 1, at('2027-01-01T01:00:00Z'))).toBe(2);
    expect(headExpiryDue(expiresAt, 0, at('2027-01-01T01:00:00Z'))).toBe(2);
    expect(headExpiryDue(expiresAt, 2, at('2027-01-01T01:00:00Z'))).toBeNull();
    expect(headExpiryDue(expiresAt, 0, at('2027-01-03T00:00:00Z'))).toBeNull();
  });
});
