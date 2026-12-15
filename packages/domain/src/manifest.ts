import { createHash, createPublicKey, verify } from 'node:crypto';
import {
  ARCHITECTURES,
  PACKAGE_TYPES,
  PLATFORMS,
  compareTargets,
  targetKey,
  type ArtifactTarget,
} from './releases';
import { parseVersion } from './versions';

/** Signed release manifest v1 (ADR 0009). */
export const MANIFEST_SCHEMA_V1 = 'shipmap.manifest.v1';

export interface ManifestArtifact extends ArtifactTarget {
  size: number;
  sha256: string;
}

export interface ManifestV1 {
  schema: typeof MANIFEST_SCHEMA_V1;
  applicationId: string;
  releaseId: string;
  version: string;
  issuedAt: string;
  artifacts: ManifestArtifact[];
}

export type ManifestError = 'invalid_manifest' | 'non_canonical_manifest';

const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const ISSUED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/**
 * RFC 8785 canonical JSON for the value types manifest v1 allows: objects,
 * arrays, printable-ASCII strings and non-negative safe integers. For those
 * types JCS is exactly sorted-key, whitespace-free `JSON.stringify` output.
 * Anything else throws rather than guessing.
 */
export function canonicalJson(value: unknown): string {
  if (typeof value === 'string') {
    if (!PRINTABLE_ASCII.test(value)) {
      throw new TypeError('Canonical manifest strings must be printable ASCII');
    }
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('Canonical manifest numbers must be non-negative safe integers');
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${canonicalJson(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  throw new TypeError(`Unsupported canonical manifest value: ${typeof value}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => key in value);
}

function includes<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function parseArtifact(value: unknown): ManifestArtifact | null {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ['platform', 'arch', 'packageType', 'size', 'sha256'])
  ) {
    return null;
  }
  const { platform, arch, packageType, size, sha256 } = value;
  if (
    !includes(PLATFORMS, platform) ||
    !includes(ARCHITECTURES, arch) ||
    !includes(PACKAGE_TYPES, packageType) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    typeof sha256 !== 'string' ||
    !SHA256_HEX.test(sha256)
  ) {
    return null;
  }
  return { platform, arch, packageType, size, sha256 };
}

/**
 * Parses manifest bytes, enforcing the v1 schema and that the bytes are
 * already canonical. Does not check the signature.
 */
export function parseManifestV1(
  bytes: Uint8Array,
): { ok: true; manifest: ManifestV1 } | { ok: false; error: ManifestError } {
  let text: string;
  let raw: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'invalid_manifest' };
  }
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, ['schema', 'applicationId', 'releaseId', 'version', 'issuedAt', 'artifacts'])
  ) {
    return { ok: false, error: 'invalid_manifest' };
  }
  const { schema, applicationId, releaseId, version, issuedAt, artifacts } = raw;
  if (
    schema !== MANIFEST_SCHEMA_V1 ||
    typeof applicationId !== 'string' ||
    !UUID.test(applicationId) ||
    typeof releaseId !== 'string' ||
    !UUID.test(releaseId) ||
    typeof version !== 'string' ||
    !parseVersion(version) ||
    typeof issuedAt !== 'string' ||
    !ISSUED_AT.test(issuedAt) ||
    Number.isNaN(Date.parse(issuedAt)) ||
    !Array.isArray(artifacts) ||
    artifacts.length === 0
  ) {
    return { ok: false, error: 'invalid_manifest' };
  }
  const parsedArtifacts: ManifestArtifact[] = [];
  for (const item of artifacts) {
    const artifact = parseArtifact(item);
    if (!artifact) {
      return { ok: false, error: 'invalid_manifest' };
    }
    parsedArtifacts.push(artifact);
  }
  for (let index = 1; index < parsedArtifacts.length; index += 1) {
    const previous = parsedArtifacts[index - 1];
    const current = parsedArtifacts[index];
    if (!previous || !current || compareTargets(previous, current) >= 0) {
      // Unsorted or duplicate targets.
      return { ok: false, error: 'invalid_manifest' };
    }
  }

  let canonical: string;
  try {
    canonical = canonicalJson(raw);
  } catch {
    return { ok: false, error: 'invalid_manifest' };
  }
  if (canonical !== text) {
    return { ok: false, error: 'non_canonical_manifest' };
  }
  return {
    ok: true,
    manifest: {
      schema: MANIFEST_SCHEMA_V1,
      applicationId,
      releaseId,
      version,
      issuedAt,
      artifacts: parsedArtifacts,
    },
  };
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** First 32 hex characters of SHA-256 over the raw 32-byte public key. */
export function signingKeyId(publicKeyRaw: Uint8Array): string {
  return sha256Hex(publicKeyRaw).slice(0, 32);
}

/** Decodes a base64url (unpadded) Ed25519 public key; null unless exactly 32 bytes. */
export function decodePublicKey(encoded: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) {
    return null;
  }
  const bytes = Buffer.from(encoded, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === encoded ? bytes : null;
}

/** Decodes a base64url (unpadded) Ed25519 signature; null unless exactly 64 bytes. */
export function decodeSignature(encoded: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]{86}$/.test(encoded)) {
    return null;
  }
  const bytes = Buffer.from(encoded, 'base64url');
  return bytes.length === 64 && bytes.toString('base64url') === encoded ? bytes : null;
}

/** Ed25519 (RFC 8032, pure) verification via Node's OpenSSL-backed crypto. */
export function verifyManifestSignature(
  publicKeyRaw: Uint8Array,
  manifestBytes: Uint8Array,
  signature: Uint8Array,
): boolean {
  if (publicKeyRaw.length !== 32 || signature.length !== 64) {
    return false;
  }
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(publicKeyRaw).toString('base64url') },
      format: 'jwk',
    });
    return verify(null, manifestBytes, key, signature);
  } catch {
    return false;
  }
}

export type ManifestMismatch =
  | 'application_mismatch'
  | 'release_mismatch'
  | 'version_mismatch'
  | 'issued_in_future'
  | 'artifact_set_mismatch';

export interface ReleaseFacts {
  applicationId: string;
  releaseId: string;
  version: string;
  artifacts: ManifestArtifact[];
}

const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** Checks a parsed manifest against the draft it claims to describe. */
export function checkManifestAgainstRelease(
  manifest: ManifestV1,
  release: ReleaseFacts,
  now: Date,
): ManifestMismatch[] {
  const problems: ManifestMismatch[] = [];
  if (manifest.applicationId !== release.applicationId) {
    problems.push('application_mismatch');
  }
  if (manifest.releaseId !== release.releaseId) {
    problems.push('release_mismatch');
  }
  if (manifest.version !== release.version) {
    problems.push('version_mismatch');
  }
  if (Date.parse(manifest.issuedAt) > now.getTime() + MAX_FUTURE_SKEW_MS) {
    problems.push('issued_in_future');
  }
  const expected = new Map(
    release.artifacts.map((artifact) => [
      targetKey(artifact),
      `${artifact.size}:${artifact.sha256}`,
    ]),
  );
  const sameSet =
    manifest.artifacts.length === expected.size &&
    manifest.artifacts.every(
      (artifact) => expected.get(targetKey(artifact)) === `${artifact.size}:${artifact.sha256}`,
    );
  if (!sameSet) {
    problems.push('artifact_set_mismatch');
  }
  return problems;
}
