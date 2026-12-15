# ADR 0009: Signed release manifest format v1

- **Status:** Accepted
- **Date:** 2026-12-15
- **Refines:** ADR 0004 (signing boundary)

## Context

ADR 0004 requires a versioned, deterministic manifest signed with Ed25519 by
publisher-controlled tooling, verified by the API before publish and by the
Rust updater before install, with test vectors shared by TypeScript and Rust.
M2 introduces publishing, so the byte format, key identifiers and verification
rules must be fixed now.

## Decision

### Signed bytes

The signature covers the exact manifest bytes the publisher submits. The API
stores those bytes unchanged and later serves them to clients, so verifiers
never re-serialize before verifying.

The bytes must be the RFC 8785 (JCS) canonical form of the manifest object.
Manifest v1 restricts its values so that JCS reduces to a simple rule:

- values are objects, arrays, strings and non-negative safe integers
  (`0 … 2^53 − 1`) only — no floats, booleans or `null`;
- every string consists of printable ASCII (`0x20`–`0x7E`) only;
- objects are serialized with keys sorted by code unit, no insignificant
  whitespace, and strings escaped as ECMAScript `JSON.stringify` does (for
  printable ASCII only `"` and `\` are escaped).

The API rejects bytes that are not valid UTF-8 JSON, do not match the schema,
or differ from their own canonical re-serialization (`non_canonical_manifest`).
This removes any ambiguity about what was signed.

### Manifest v1 schema

```json
{
  "applicationId": "<uuid>",
  "artifacts": [
    {
      "arch": "x86_64",
      "packageType": "msi",
      "platform": "windows",
      "sha256": "<64 lowercase hex>",
      "size": 123456
    }
  ],
  "issuedAt": "2026-12-15T10:00:00Z",
  "releaseId": "<uuid>",
  "schema": "shipmap.manifest.v1",
  "version": "1.4.0"
}
```

- `schema` is exactly `shipmap.manifest.v1`; unknown fields are rejected.
- `applicationId`, `releaseId`: canonical lowercase UUID text.
- `version`: strict SemVer 2.0.0 text without a `v` prefix, identical to the
  draft's version.
- `issuedAt`: UTC RFC 3339 timestamp with second precision and `Z`.
- `artifacts`: one entry per target, sorted by `platform`, then `arch`, then
  `packageType`; no duplicate targets. `platform` ∈ {`windows`, `macos`,
  `linux`}, `arch` ∈ {`x86_64`, `aarch64`}, `packageType` ∈ the package types
  accepted by the API. `size` is the byte length and `sha256` the lowercase hex
  SHA-256 of the artifact.

### Keys and signatures

- Algorithm: Ed25519 (RFC 8032), pure mode, no context or prehash.
- Public keys are registered per application as the raw 32-byte key,
  base64url-encoded without padding.
- `keyId` = the first 32 lowercase hex characters of SHA-256 of the raw 32-byte
  public key. Clients and the API derive it independently; it is an identifier,
  not a trust anchor.
- Signatures are the raw 64 bytes, base64url without padding.
- The API verifies with Node's built-in `crypto.verify` (OpenSSL). The Rust
  updater verifies with `ed25519-dalek` `verify_strict`. No cryptographic
  primitive is implemented in Shipmap.

### Publish checks

A draft is published only if, in one transaction with the release row locked:

1. the referenced key belongs to the release's application and is active;
2. the signature verifies over the submitted bytes;
3. the bytes are canonical and match the v1 schema;
4. `applicationId`, `releaseId` and `version` equal the draft's values;
5. `issuedAt` is not more than 5 minutes in the future;
6. the artifact list equals the release's finalized artifacts exactly (same
   target set, sizes and digests), and no artifact is still pending.

The stored `manifestDigest` is the SHA-256 of the manifest bytes.

### Test vectors

`docs/test-vectors/manifest-v1.json` holds a fixed test-only key, a manifest,
its canonical bytes, the signature and negative cases. The TypeScript domain
tests and the Rust `shipmap-updater` tests both verify every vector. The file
is generated once by `scripts/generate-manifest-vectors.mjs` (Ed25519 is
deterministic, so regeneration is reproducible) and must never be changed to
make an implementation pass.

## Consequences

- Clients verify the stored bytes directly; a server or CDN that alters a
  manifest breaks the signature.
- Publisher tooling must emit canonical bytes. Any JCS implementation works,
  and for v1 a sorted-key compact serializer over the restricted value types
  is equivalent.
- The signature does not prove current authorization; revocation and
  eligibility are checked separately (ADR 0004).
- A manifest names exactly one release. Re-signing after publish is impossible
  because published releases are immutable; a corrected build is a new
  version.
- A future v2 (for example TUF metadata or key-transition records) gets a new
  `schema` value and its own vectors.

## Alternatives considered

- **Server-side canonicalization of submitted JSON:** rejected; the server
  would sign-check bytes the publisher never saw.
- **General JCS with floats and Unicode:** unnecessary for the manifest and a
  source of cross-language number/escaping divergence.
- **Signing a hash of a detached artifact list:** rejected; one self-describing
  signed document is simpler for clients to verify.
