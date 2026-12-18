// Generates docs/test-vectors/head-v1.json (ADR 0021).
//
// The keys below are TEST-ONLY and derived from public strings; never use them
// to sign real heads. Ed25519 is deterministic, so re-running this script
// reproduces the committed file byte for byte. Do not edit the output to make
// an implementation pass. The manifest vectors (manifest-v1.json) are only
// read: the offered release in these cases is their valid manifest.
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(repoRoot, 'docs/test-vectors/head-v1.json');
const manifestVectors = JSON.parse(
  readFileSync(resolve(repoRoot, 'docs/test-vectors/manifest-v1.json'), 'utf8'),
);

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function keyFromLabel(label) {
  const seed = createHash('sha256').update(label, 'utf8').digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKeyRaw = Buffer.from(
    createPublicKey(privateKey).export({ format: 'jwk' }).x,
    'base64url',
  );
  return {
    seedHex: seed.toString('hex'),
    privateKey,
    publicKey: publicKeyRaw.toString('base64url'),
    keyId: createHash('sha256').update(publicKeyRaw).digest('hex').slice(0, 32),
  };
}

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const signBytes = (key, bytes) => ({
  keyId: key.keyId,
  signature: b64u(sign(null, bytes, key.privateKey)),
});

const keys = {
  freshness: keyFromLabel('shipmap head vector freshness key 1 (TEST ONLY)'),
  freshnessNext: keyFromLabel('shipmap head vector freshness key 2 (TEST ONLY)'),
  // The manifest vectors' key: a release key must never verify a head.
  release: keyFromLabel('shipmap test vector key 1 (TEST ONLY)'),
};
if (keys.release.publicKey !== manifestVectors.key.publicKey) {
  throw new Error('release key does not match manifest-v1.json');
}

const applicationId = manifestVectors.valid.manifest.applicationId;
const channel = 'stable';
const manifestBytes = Buffer.from(manifestVectors.valid.canonical, 'base64url');
const offered = {
  releaseId: manifestVectors.valid.manifest.releaseId,
  version: manifestVectors.valid.manifest.version,
  manifestSha256: sha256(manifestBytes),
};
const older = {
  releaseId: 'f0e1d2c3-b4a5-4968-8776-655443322110',
  version: '1.3.0',
  manifestSha256: sha256(Buffer.from('shipmap head vector manifest 1.3.0 (TEST ONLY)', 'utf8')),
};

// Canonical serializer for the v1 value domain (sorted keys, no whitespace,
// printable ASCII, non-negative integers). Written out here rather than
// imported from the implementation under test.
function canonical(value) {
  if (typeof value === 'string') {
    if (!/^[\x20-\x7e]*$/.test(value)) throw new Error('non-ASCII');
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('bad number');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`);
  return `{${entries.join(',')}}`;
}

const byId = (a, b) => (a.releaseId < b.releaseId ? -1 : 1);
const head = (overrides = {}) => ({
  applicationId,
  channel,
  expiresAt: '2027-01-01T00:00:00Z',
  issuedAt: '2026-12-18T00:00:00Z',
  releases: [offered, older].sort(byId),
  schema: 'shipmap.head.v1',
  sequence: 17,
  ...overrides,
});
const bytesOf = (document) => Buffer.from(canonical(document), 'utf8');

const NOW = '2026-12-20T00:00:00Z';
const validHead = head();
const validBytes = bytesOf(validHead);
const validSignatures = [signBytes(keys.freshness, validBytes)];
const sortedIds = (...names) => names.map((name) => keys[name].keyId).sort();

const floorAfter = (bytes, document, timeFloor = document.issuedAt, pinned = ['freshness']) => ({
  keySet: sortedIds(...pinned),
  channel,
  sequence: document.sequence,
  documentSha256: sha256(bytes),
  timeFloor,
});

// The facts the API holds for the server-side checks of these vectors: both
// listed releases are published, promoted to `stable` and not withdrawn.
const server = {
  keys: [
    { name: 'freshness', purpose: 'freshness' },
    { name: 'freshnessNext', purpose: 'freshness' },
    { name: 'release', purpose: 'release' },
  ],
  releases: [offered, older].map((release) => ({
    releaseId: release.releaseId,
    version: release.version,
    manifestDigest: release.manifestSha256,
    status: 'published',
    inChannel: true,
    withdrawn: false,
  })),
};

const cases = [];
function add(entry) {
  const document = entry.document ?? validBytes;
  cases.push({
    name: entry.name,
    reason: entry.reason,
    document: b64u(document),
    signatures: entry.signatures ?? [signBytes(keys.freshness, document)],
    pinned: entry.pinned ?? ['freshness'],
    channel,
    now: entry.now ?? NOW,
    floor: entry.floor ?? null,
    offer: entry.offer ?? null,
    expect: entry.expect,
    detail: entry.detail ?? null,
    newFloor: entry.newFloor ?? null,
    server: entry.server === undefined ? null : entry.server,
  });
}
const offer = { ...offered, manifest: b64u(manifestBytes) };
const validFloor = floorAfter(validBytes, validHead);

add({
  name: 'valid',
  reason: 'a fresh head signed by the pinned freshness key',
  signatures: validSignatures,
  expect: 'ok',
  newFloor: validFloor,
  server: { storedSequence: 16, expect: 'ok' },
});
add({
  name: 'valid_with_offer',
  reason: 'the offered release is listed with its manifest digest',
  offer,
  expect: 'ok',
  newFloor: validFloor,
});
{
  const tampered = Buffer.from(
    validBytes.toString('utf8').replace('"sequence":17', '"sequence":18'),
  );
  add({
    name: 'tampered_document',
    reason: 'head bytes changed after signing',
    document: tampered,
    signatures: validSignatures,
    expect: 'head_invalid',
    detail: 'signature_invalid',
    server: { storedSequence: 16, expect: 'signature_invalid' },
  });
}
{
  const flipped = Buffer.from(validSignatures[0].signature, 'base64url');
  flipped[0] ^= 0x01;
  add({
    name: 'flipped_signature_bit',
    reason: 'one bit of the signature flipped',
    signatures: [{ keyId: keys.freshness.keyId, signature: b64u(flipped) }],
    expect: 'head_invalid',
    detail: 'signature_invalid',
    server: { storedSequence: 16, expect: 'signature_invalid' },
  });
}
add({
  name: 'non_canonical_bytes',
  reason: 'correctly signed, but pretty-printed rather than canonical',
  document: Buffer.from(JSON.stringify(validHead, null, 2), 'utf8'),
  expect: 'head_invalid',
  detail: 'non_canonical',
  server: { storedSequence: 16, expect: 'invalid_head' },
});
add({
  name: 'unknown_field',
  reason: 'canonical and signed, but carries a field v1 does not define',
  document: bytesOf({ ...validHead, note: 'x' }),
  expect: 'head_invalid',
  detail: 'unknown_or_missing_field',
  server: { storedSequence: 16, expect: 'invalid_head' },
});
add({
  name: 'wrong_application',
  reason: 'signed head of another application',
  document: bytesOf(head({ applicationId: '11111111-2222-4333-8444-555555555555' })),
  expect: 'head_invalid',
  detail: 'wrong_application',
  server: { storedSequence: 16, expect: 'head_mismatch' },
});
add({
  name: 'wrong_channel',
  reason: 'signed head of another channel (mix-and-match)',
  document: bytesOf(head({ channel: 'beta' })),
  expect: 'head_invalid',
  detail: 'wrong_channel',
  server: { storedSequence: 16, expect: 'head_mismatch' },
});
add({
  name: 'signed_by_release_key',
  reason: 'role confusion: a release key never verifies a head',
  signatures: [signBytes(keys.release, validBytes)],
  expect: 'head_invalid',
  detail: 'untrusted_key',
  server: { storedSequence: 16, expect: 'wrong_key_purpose' },
});
add({
  name: 'manifest_replayed_as_head',
  reason: 'manifest v1 bytes signed by the freshness key; the schema string differs',
  document: manifestBytes,
  expect: 'head_invalid',
  detail: 'schema',
  server: { storedSequence: 16, expect: 'invalid_head' },
});
add({
  name: 'expired',
  reason: 'the clock is past expiresAt',
  now: '2027-01-02T00:00:00Z',
  expect: 'head_expired',
  server: { storedSequence: 16, expect: 'head_expired' },
});
add({
  name: 'expiry_before_issue',
  reason: 'expiresAt is not after issuedAt',
  document: bytesOf(head({ expiresAt: '2026-12-17T00:00:00Z' })),
  expect: 'head_invalid',
  detail: 'expiry_not_after_issue',
  server: { storedSequence: 16, expect: 'invalid_head' },
});
add({
  name: 'validity_over_90_days',
  reason: 'expiresAt is 91 days after issuedAt',
  document: bytesOf(head({ expiresAt: '2027-03-19T00:00:00Z' })),
  expect: 'head_invalid',
  detail: 'validity_too_long',
  server: { storedSequence: 16, expect: 'invalid_head' },
});
{
  const many = Array.from({ length: 33 }, (_, index) => {
    const hex = index.toString(16).padStart(12, '0');
    return {
      manifestSha256: sha256(Buffer.from(`release ${index}`)),
      releaseId: `00000000-0000-4000-8000-${hex}`,
      version: `1.0.${index}`,
    };
  });
  add({
    name: 'more_than_32_releases',
    reason: 'the head lists 33 releases',
    document: bytesOf(head({ releases: many })),
    expect: 'head_invalid',
    detail: 'too_many_releases',
    server: { storedSequence: 16, expect: 'invalid_head' },
  });
}
add({
  name: 'duplicate_release',
  reason: 'the same release listed twice',
  document: bytesOf(head({ releases: [offered, offered] })),
  expect: 'head_invalid',
  detail: 'unsorted_or_duplicate_releases',
  server: { storedSequence: 16, expect: 'invalid_head' },
});
{
  const document = head({ releases: [older] });
  const bytes = bytesOf(document);
  add({
    name: 'offer_not_listed',
    reason: 'the offer is validly signed but not in the channel head',
    document: bytes,
    offer,
    expect: 'offer_not_in_head',
  });
}
{
  const document = head({
    releases: [{ ...offered, manifestSha256: older.manifestSha256 }, older].sort(byId),
  });
  add({
    name: 'offer_listed_with_other_digest',
    reason: 'the offered release is listed, but with another manifest digest',
    document: bytesOf(document),
    offer,
    expect: 'offer_not_in_head',
    server: { storedSequence: 16, expect: 'release_not_permitted' },
  });
}
add({
  name: 'lower_sequence',
  reason: 'a head older than the one already seen',
  floor: { ...validFloor, sequence: 18, documentSha256: sha256(Buffer.from('seq 18')) },
  expect: 'head_rollback',
  detail: 'sequence_lower',
  server: { storedSequence: 18, expect: 'head_sequence_not_newer' },
});
add({
  name: 'equal_sequence_same_bytes',
  reason: 'the same head seen again',
  floor: validFloor,
  expect: 'ok',
  newFloor: validFloor,
});
add({
  name: 'equal_sequence_different_bytes',
  reason: 'equivocation: another document with the sequence already seen',
  floor: { ...validFloor, documentSha256: sha256(Buffer.from('another head 17')) },
  expect: 'head_rollback',
  detail: 'equivocation',
  server: { storedSequence: 17, expect: 'head_sequence_not_newer' },
});
{
  const signatures = [signBytes(keys.freshnessNext, validBytes)];
  add({
    name: 'rotated_key_resets_floor',
    reason:
      'the floor was written while another freshness key set was pinned (fast-forward recovery)',
    signatures,
    pinned: ['freshnessNext'],
    floor: {
      keySet: sortedIds('freshness'),
      channel,
      sequence: 9007199254740991,
      documentSha256: sha256(Buffer.from('fast-forwarded head')),
      timeFloor: '2026-12-21T00:00:00Z',
    },
    expect: 'ok',
    newFloor: floorAfter(validBytes, validHead, validHead.issuedAt, ['freshnessNext']),
  });
  add({
    name: 'same_key_set_keeps_floor',
    reason: 'with the same pinned key set the fast-forwarded floor still applies',
    signatures: validSignatures,
    floor: {
      keySet: sortedIds('freshness'),
      channel,
      sequence: 9007199254740991,
      documentSha256: sha256(Buffer.from('fast-forwarded head')),
      timeFloor: '2026-12-21T00:00:00Z',
    },
    expect: 'head_rollback',
    detail: 'sequence_lower',
  });
}
{
  const both = [signBytes(keys.freshness, validBytes), signBytes(keys.freshnessNext, validBytes)];
  add({
    name: 'rotation_old_pin',
    reason: 'signed by the old and the new key; the client pins only the old one',
    signatures: both,
    expect: 'ok',
    newFloor: validFloor,
    server: { storedSequence: 16, expect: 'ok' },
  });
  add({
    name: 'rotation_new_pin',
    reason: 'signed by the old and the new key; the client pins only the new one',
    signatures: both,
    pinned: ['freshnessNext'],
    expect: 'ok',
    newFloor: floorAfter(validBytes, validHead, validHead.issuedAt, ['freshnessNext']),
  });
}
{
  const garbage = Buffer.from(signBytes(keys.freshnessNext, validBytes).signature, 'base64url');
  garbage[10] ^= 0x40;
  add({
    name: 'unverifiable_extra_signature_ignored',
    reason: 'a second signature that does not verify is ignored by the client',
    signatures: [{ keyId: keys.freshnessNext.keyId, signature: b64u(garbage) }, validSignatures[0]],
    expect: 'ok',
    newFloor: validFloor,
    server: { storedSequence: 16, expect: 'signature_invalid' },
  });
}
add({
  name: 'clock_rolled_back',
  reason: 'the system clock is before the time floor; fixed_now uses the floor',
  now: '2026-12-20T00:00:00Z',
  floor: {
    ...validFloor,
    sequence: 16,
    documentSha256: sha256(Buffer.from('seq 16')),
    timeFloor: '2027-01-05T00:00:00Z',
  },
  expect: 'head_expired',
});
{
  const document = head({ issuedAt: '2027-01-10T00:00:00Z', expiresAt: '2027-01-20T00:00:00Z' });
  const bytes = bytesOf(document);
  add({
    name: 'floor_advance_clamped',
    reason: 'issuedAt far ahead of the clock moves the time floor only to clock + 1 day',
    document: bytes,
    expect: 'ok',
    newFloor: floorAfter(bytes, document, '2026-12-21T00:00:00Z'),
    server: { storedSequence: 16, expect: 'issued_in_future' },
  });
}
{
  const big = Buffer.alloc(16 * 1024 + 1, 0x20);
  add({
    name: 'too_large',
    reason: 'more than 16 KiB of head bytes',
    document: big,
    expect: 'head_invalid',
    detail: 'too_large',
  });
}

const vectors = {
  description:
    'Shipmap signed channel head v1 test vectors (ADR 0021). Keys are TEST ONLY. ' +
    'Generated by scripts/generate-head-vectors.mjs; do not edit by hand.',
  keys: Object.fromEntries(
    Object.entries(keys).map(([name, key]) => [
      name,
      { seedHex: key.seedHex, publicKey: key.publicKey, keyId: key.keyId },
    ]),
  ),
  applicationId,
  channel,
  valid: {
    head: validHead,
    canonical: b64u(validBytes),
    digest: sha256(validBytes),
    signatures: validSignatures,
  },
  server,
  cases,
};

// Formatted with the repository's Prettier settings so `format:check` passes
// on the committed file without hand edits.
const options = (await resolveConfig(target)) ?? {};
writeFileSync(
  target,
  await format(JSON.stringify(vectors, null, 2), { ...options, filepath: target }),
  'utf8',
);
console.log(`Wrote ${target}`);
