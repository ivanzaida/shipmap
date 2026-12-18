import { canonicalJson, decodeSignature, sha256Hex } from './manifest';
import { isValidSlug } from './identifiers';
import { compareVersions, parseVersion } from './versions';

/**
 * Signed, expiring channel head `shipmap.head.v1` (ADR 0021). One document
 * per application and channel lists the releases the publisher permits to be
 * offered in that channel now. Same encoding rules as manifest v1 (ADR 0009).
 * It is signed by `freshness` keys only; release keys never verify heads.
 */
export const HEAD_SCHEMA_V1 = 'shipmap.head.v1';
/** Largest head document accepted by the API and the client. */
export const HEAD_MAX_BYTES = 16 * 1024;
export const HEAD_MAX_RELEASES = 32;
export const HEAD_MAX_SIGNATURES = 2;
/** `expiresAt` is at most this long after `issuedAt`. */
export const HEAD_MAX_VALIDITY_SECONDS = 90 * 86_400;
/** The CLI's default validity and the recommended refresh interval. */
export const HEAD_DEFAULT_VALIDITY_SECONDS = 14 * 86_400;
export const HEAD_DEFAULT_REFRESH_SECONDS = 7 * 86_400;
/** The CLI refuses a validity shorter than this. */
export const HEAD_MIN_VALIDITY_SECONDS = 2 * 86_400;
/** The worker warns when the current head has less validity left than this. */
export const HEAD_EXPIRY_WARNING_SECONDS = 3 * 86_400;
/** An expired head is reported only this soon after expiring. */
export const HEAD_EXPIRED_NOTICE_SECONDS = 86_400;

export const FRESHNESS_MODES = ['off', 'monitor', 'enforce'] as const;
/** Server behavior only; clients decide their own policy in the application build. */
export type FreshnessMode = (typeof FRESHNESS_MODES)[number];

export const SIGNING_KEY_PURPOSES = ['release', 'freshness'] as const;
export type SigningKeyPurpose = (typeof SIGNING_KEY_PURPOSES)[number];

export interface HeadRelease {
  manifestSha256: string;
  releaseId: string;
  version: string;
}

export interface HeadV1 {
  schema: typeof HEAD_SCHEMA_V1;
  applicationId: string;
  channel: string;
  sequence: number;
  issuedAt: string;
  expiresAt: string;
  releases: HeadRelease[];
}

export interface HeadSignature {
  keyId: string;
  signature: string;
}

/**
 * Why head bytes were rejected. `detail` is a stable, fine-grained reason
 * for logs, tests and API problem details; the shared vectors use the same
 * names.
 */
export type HeadFormatDetail =
  | 'too_large'
  | 'not_json'
  | 'schema'
  | 'unknown_or_missing_field'
  | 'bad_field'
  | 'too_many_releases'
  | 'unsorted_or_duplicate_releases'
  | 'expiry_not_after_issue'
  | 'validity_too_long'
  | 'non_canonical';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const KEY_ID = /^[0-9a-f]{32}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => key in value);
}

/** Seconds since the epoch of an RFC 3339 `…Z` timestamp with second precision, or null. */
export function parseHeadTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  // Date.parse normalizes out-of-range fields (e.g. 25:00); round-trip to refuse them.
  if (Number.isNaN(ms) || new Date(ms).toISOString() !== value.replace('Z', '.000Z')) {
    return null;
  }
  return ms / 1000;
}

export function formatHeadTimestamp(seconds: number): string {
  return new Date(Math.floor(seconds) * 1000).toISOString().replace('.000Z', 'Z');
}

function parseRelease(value: unknown): HeadRelease | null {
  if (!isRecord(value) || !hasExactKeys(value, ['manifestSha256', 'releaseId', 'version'])) {
    return null;
  }
  const { manifestSha256, releaseId, version } = value;
  if (
    typeof manifestSha256 !== 'string' ||
    !SHA256_HEX.test(manifestSha256) ||
    typeof releaseId !== 'string' ||
    !UUID.test(releaseId) ||
    typeof version !== 'string' ||
    !parseVersion(version)
  ) {
    return null;
  }
  return { manifestSha256, releaseId, version };
}

export type HeadParseResult =
  { ok: true; head: HeadV1; digest: string } | { ok: false; detail: HeadFormatDetail };

/**
 * Parses head bytes, enforcing the v1 schema, its structural limits and that
 * the bytes are canonical. Does not check signatures, application, channel,
 * sequence or expiry against a clock.
 */
export function parseHeadV1(bytes: Uint8Array): HeadParseResult {
  if (bytes.length > HEAD_MAX_BYTES) {
    return { ok: false, detail: 'too_large' };
  }
  let text: string;
  let raw: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    raw = JSON.parse(text);
  } catch {
    return { ok: false, detail: 'not_json' };
  }
  if (!isRecord(raw)) {
    return { ok: false, detail: 'not_json' };
  }
  if (raw.schema !== HEAD_SCHEMA_V1) {
    return { ok: false, detail: 'schema' };
  }
  if (
    !hasExactKeys(raw, [
      'schema',
      'applicationId',
      'channel',
      'sequence',
      'issuedAt',
      'expiresAt',
      'releases',
    ])
  ) {
    return { ok: false, detail: 'unknown_or_missing_field' };
  }
  const { applicationId, channel, sequence, issuedAt, expiresAt, releases } = raw;
  const issued = parseHeadTimestamp(issuedAt);
  const expires = parseHeadTimestamp(expiresAt);
  if (
    typeof applicationId !== 'string' ||
    !UUID.test(applicationId) ||
    typeof channel !== 'string' ||
    !isValidSlug(channel) ||
    typeof sequence !== 'number' ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    issued === null ||
    expires === null ||
    typeof issuedAt !== 'string' ||
    typeof expiresAt !== 'string' ||
    !Array.isArray(releases)
  ) {
    return { ok: false, detail: 'bad_field' };
  }
  if (releases.length > HEAD_MAX_RELEASES) {
    return { ok: false, detail: 'too_many_releases' };
  }
  const parsed: HeadRelease[] = [];
  for (const item of releases) {
    const release = parseRelease(item);
    if (!release) {
      return { ok: false, detail: 'bad_field' };
    }
    parsed.push(release);
  }
  for (let index = 1; index < parsed.length; index += 1) {
    const previous = parsed[index - 1];
    const current = parsed[index];
    if (!previous || !current || previous.releaseId >= current.releaseId) {
      return { ok: false, detail: 'unsorted_or_duplicate_releases' };
    }
  }
  if (expires <= issued) {
    return { ok: false, detail: 'expiry_not_after_issue' };
  }
  if (expires - issued > HEAD_MAX_VALIDITY_SECONDS) {
    return { ok: false, detail: 'validity_too_long' };
  }
  let canonical: string;
  try {
    canonical = canonicalJson(raw);
  } catch {
    return { ok: false, detail: 'bad_field' };
  }
  if (canonical !== text) {
    return { ok: false, detail: 'non_canonical' };
  }
  return {
    ok: true,
    head: {
      schema: HEAD_SCHEMA_V1,
      applicationId,
      channel,
      sequence,
      issuedAt,
      expiresAt,
      releases: parsed,
    },
    digest: sha256Hex(bytes),
  };
}

/** Canonical bytes of a head; releases are sorted by `releaseId` first. */
export function canonicalHeadBytes(head: HeadV1): Buffer {
  const sorted: HeadV1 = {
    ...head,
    releases: [...head.releases].sort((a, b) =>
      a.releaseId < b.releaseId ? -1 : a.releaseId > b.releaseId ? 1 : 0,
    ),
  };
  return Buffer.from(canonicalJson(sorted), 'utf8');
}

export interface PermittedCandidate extends HeadRelease {
  /** Published, promoted to the channel and neither withdrawn nor revoked. */
  permitted: boolean;
}

/**
 * The releases a channel head may list now: permitted ones, the newest
 * {@link HEAD_MAX_RELEASES} by SemVer precedence, sorted by `releaseId`.
 */
export function permittedHeadReleases(candidates: readonly PermittedCandidate[]): HeadRelease[] {
  return candidates
    .filter((candidate) => candidate.permitted)
    .sort((a, b) => compareVersions(b.version, a.version))
    .slice(0, HEAD_MAX_RELEASES)
    .map(({ manifestSha256, releaseId, version }) => ({ manifestSha256, releaseId, version }))
    .sort((a, b) => (a.releaseId < b.releaseId ? -1 : a.releaseId > b.releaseId ? 1 : 0));
}

/** Envelope signatures: one or two, distinct key ids, well-formed values. */
export function checkHeadSignatures(signatures: readonly HeadSignature[]): boolean {
  if (signatures.length < 1 || signatures.length > HEAD_MAX_SIGNATURES) {
    return false;
  }
  const ids = new Set(signatures.map((entry) => entry.keyId));
  return (
    ids.size === signatures.length &&
    signatures.every((entry) => KEY_ID.test(entry.keyId) && decodeSignature(entry.signature))
  );
}

/** Why a listed release cannot be in this channel's head. */
export type HeadReleaseProblem =
  | 'not_found'
  | 'not_published'
  | 'not_in_channel'
  | 'withdrawn'
  | 'version_mismatch'
  | 'digest_mismatch';

export interface HeadReleaseFacts {
  releaseId: string;
  version: string;
  status: 'draft' | 'published' | 'revoked';
  manifestDigest: string | null;
  inChannel: boolean;
  withdrawn: boolean;
}

export type HeadSubmissionProblem =
  | { code: 'head_mismatch'; field: 'applicationId' | 'channel' }
  | { code: 'head_sequence_not_newer'; storedSequence: number }
  | { code: 'issued_in_future' }
  | { code: 'head_expired' }
  | { code: 'release_not_permitted'; releaseId: string; problem: HeadReleaseProblem };

const MAX_FUTURE_SKEW_SECONDS = 5 * 60;

/**
 * Server-side checks of a parsed, signature-verified head (ADR 0021, `PUT
 * …/head`): it names this application and channel, its sequence is strictly
 * above the stored one, `issuedAt` is not more than 5 minutes ahead, it has
 * not expired, and every listed release exists, is published, promoted to
 * this channel and not withdrawn, with the stored manifest digest.
 */
export function checkHeadSubmission(
  head: HeadV1,
  context: {
    applicationId: string;
    channel: string;
    storedSequence: number | null;
    releases: ReadonlyMap<string, HeadReleaseFacts>;
    now: Date;
  },
): HeadSubmissionProblem[] {
  const problems: HeadSubmissionProblem[] = [];
  if (head.applicationId !== context.applicationId) {
    problems.push({ code: 'head_mismatch', field: 'applicationId' });
  }
  if (head.channel !== context.channel) {
    problems.push({ code: 'head_mismatch', field: 'channel' });
  }
  if (context.storedSequence !== null && head.sequence <= context.storedSequence) {
    problems.push({ code: 'head_sequence_not_newer', storedSequence: context.storedSequence });
  }
  const now = context.now.getTime() / 1000;
  if ((parseHeadTimestamp(head.issuedAt) ?? 0) > now + MAX_FUTURE_SKEW_SECONDS) {
    problems.push({ code: 'issued_in_future' });
  }
  if ((parseHeadTimestamp(head.expiresAt) ?? 0) <= now) {
    problems.push({ code: 'head_expired' });
  }
  for (const listed of head.releases) {
    const facts = context.releases.get(listed.releaseId);
    const problem: HeadReleaseProblem | null = !facts
      ? 'not_found'
      : facts.status !== 'published'
        ? 'not_published'
        : !facts.inChannel
          ? 'not_in_channel'
          : facts.withdrawn
            ? 'withdrawn'
            : facts.version !== listed.version
              ? 'version_mismatch'
              : facts.manifestDigest !== listed.manifestSha256
                ? 'digest_mismatch'
                : null;
    if (problem) {
      problems.push({ code: 'release_not_permitted', releaseId: listed.releaseId, problem });
    }
  }
  return problems;
}

/** How a stored head looks to the dashboard and the worker. */
export type HeadFreshness = 'fresh' | 'expiring' | 'expired';

export function headFreshness(expiresAt: Date, now: Date): HeadFreshness {
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) {
    return 'expired';
  }
  return left <= HEAD_EXPIRY_WARNING_SECONDS * 1000 ? 'expiring' : 'fresh';
}

/** 0: nothing sent yet, 1: the expiring warning, 2: the expired notice. */
export type HeadExpiryStage = 0 | 1 | 2;

/** The expiry alert the channel's current head is due for now, or null. */
export function headExpiryDue(expiresAt: Date, sent: HeadExpiryStage, now: Date): 1 | 2 | null {
  const left = expiresAt.getTime() - now.getTime();
  if (left <= 0) {
    return sent < 2 && -left < HEAD_EXPIRED_NOTICE_SECONDS * 1000 ? 2 : null;
  }
  return sent < 1 && left <= HEAD_EXPIRY_WARNING_SECONDS * 1000 ? 1 : null;
}

export interface RegisteredHeadKey {
  keyId: string;
  /** Raw 32-byte Ed25519 public key. */
  publicKey: Uint8Array;
  purpose: SigningKeyPurpose;
  status: 'active' | 'revoked';
}

export type HeadVerificationCode =
  | 'invalid_head'
  | 'unknown_signing_key'
  | 'wrong_key_purpose'
  | 'signing_key_revoked'
  | 'signature_invalid'
  | HeadSubmissionProblem['code'];

export type HeadVerification =
  | { ok: true; head: HeadV1; digest: string; keyIds: string[] }
  | {
      ok: false;
      code: HeadVerificationCode;
      detail?: HeadFormatDetail;
      problems?: HeadSubmissionProblem[];
    };

/**
 * Everything the API checks before storing a head, in order: the envelope,
 * then every signature (an active, registered `freshness` key of the
 * application; release keys are refused), then the bytes, then the facts in
 * {@link checkHeadSubmission}. The server verifies and stores; it never signs.
 */
export function verifyHeadSubmission(
  document: Uint8Array,
  signatures: readonly HeadSignature[],
  keys: readonly RegisteredHeadKey[],
  context: Parameters<typeof checkHeadSubmission>[1],
  verify: (publicKey: Uint8Array, bytes: Uint8Array, signature: Uint8Array) => boolean,
): HeadVerification {
  if (document.length > HEAD_MAX_BYTES) {
    return { ok: false, code: 'invalid_head', detail: 'too_large' };
  }
  if (!checkHeadSignatures(signatures)) {
    // One or two well-formed signatures by distinct keys.
    return { ok: false, code: 'invalid_head' };
  }
  for (const entry of signatures) {
    const key = keys.find((candidate) => candidate.keyId === entry.keyId);
    if (!key) {
      return { ok: false, code: 'unknown_signing_key' };
    }
    if (key.purpose !== 'freshness') {
      return { ok: false, code: 'wrong_key_purpose' };
    }
    if (key.status !== 'active') {
      return { ok: false, code: 'signing_key_revoked' };
    }
    const signature = decodeSignature(entry.signature);
    if (!signature || !verify(key.publicKey, document, signature)) {
      return { ok: false, code: 'signature_invalid' };
    }
  }
  const parsed = parseHeadV1(document);
  if (!parsed.ok) {
    return { ok: false, code: 'invalid_head', detail: parsed.detail };
  }
  const problems = checkHeadSubmission(parsed.head, context);
  const first = problems[0];
  if (first) {
    return { ok: false, code: first.code, problems };
  }
  return {
    ok: true,
    head: parsed.head,
    digest: parsed.digest,
    keyIds: signatures.map((entry) => entry.keyId),
  };
}
