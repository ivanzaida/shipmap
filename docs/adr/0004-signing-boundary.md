# ADR 0004: Publisher-owned signing keys and server-side verification only

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

Desktop updates are a high-value attack target. The handover requires Ed25519
signed update manifests with SHA-256 artifact integrity, deterministic
canonical serialization, and key custody that does not depend on trusting the
Shipmap server. Manifests can be served through a compromised CDN or storage
bucket, so clients must verify signatures with pinned public keys and must not
accept a key merely because the update API returned it.

## Decision

- Signing keys are owned by the application publisher. Private keys live in
  publisher-controlled offline or external-CI environments and are never
  uploaded to the Shipmap server or printed in logs. Publisher tooling (which
  may include an optional Shipmap CLI) generates keys outside the server.
- The canonical manifest is a versioned, deterministic byte format (e.g.
  RFC 8785 canonical JSON). It signs at least the manifest version,
  application ID, release ID, issued time, target tuple(s) (platform, arch,
  package type), artifact length and SHA-256 digest.
- The API stores public keys and validates the publisher-supplied signature,
  target metadata, digests and required artifacts before a release may be
  published. It does not hold or derive private keys.
- Signing keys rotate through a signed key transition or a new application
  release that pins the new key. The client trusts pinned keys only; the
  update API's advertised key list is not authoritative.
- The signature proves artifact authenticity and integrity, **not** current
  authorization. Revocation and eligibility are checked separately over TLS,
  and clients recheck before install when online.
- Production requires TLS. HTTP is allowed only for loopback during local
  development, and must be explicitly configured.
- The updater refuses to install unverified bytes and enforces app identity,
  target compatibility, version, signature, size and digest, path safety and
  local highest-installed-version checks. Manifest signatures do not replace
  OS-native code signing/notarization.
- Cross-language test vectors are shared between the TypeScript API and Rust
  SDK/updater before either side is considered complete. We evaluate TUF for
  stronger metadata freshness rather than indefinitely extending bespoke
  crypto.

## Consequences

- A compromised Shipmap server cannot forge a valid update without the
  publisher's private key, but it can still withhold or replay updates within
  the limits of TLS, pinned keys and client policy.
- Publisher or external-CI tooling must produce signatures before publish; the
  server can reject unsigned or mismatched releases without ever learning the
  private key. Artifact packaging and platform code signing happen in that
  external build pipeline, not in Shipmap (ADR 0007).
- Revocation cannot uninstall an already-installed update or immediately
  invalidate cached bytes; offline installations cannot be recalled. Recovery
  defaults to a higher-version signed build, not arbitrary downgrades.

## Alternatives considered

- **Server-held signing keys:** rejected; one server compromise would allow
  malicious updates for every application.
- **Trust-on-first-use public keys fetched from the update endpoint:** rejected;
  the same server that could be compromised would supply the malicious key.
- **Bespoke metadata expiry framework:** not started for M0; TUF evaluation is
  the preferred path if stronger freshness guarantees are needed.
