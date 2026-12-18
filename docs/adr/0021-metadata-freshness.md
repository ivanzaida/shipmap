# ADR 0021: Metadata freshness and compromise resilience (TUF evaluation)

- **Status:** Accepted (2026-12-18): option B, implemented as described in
  "Implementation and deviations (as accepted)" at the end
- **Date:** 2026-12-18
- **Refines:** ADR 0004 (signing boundary), ADR 0009 (manifest v1), ADR 0010
  (client trust). Does not change any existing format or test vector.

## Context

ADR 0004 left a known gap: manifest signatures never expire, and it deferred
the decision to "evaluate TUF for stronger metadata freshness rather than
indefinitely extending bespoke crypto". HANDOVER §10 and §17 ask the same
question ("whether adopting TUF from the start is warranted"). This ADR is that
evaluation. The evaluation itself writes no code; option B was accepted and
implemented on 2026-12-18 (see the last section).

### What the client trusts today

- One signed document per release (`shipmap.manifest.v1`, ADR 0009). It names
  one application, one release, one version and the artifacts of every target.
  It has `issuedAt` but no expiry, no channel and no link to any other
  document. The API checks `issuedAt` at publish time only (not more than five
  minutes in the future); the client never looks at it.
- Keys are pinned in the application as a flat list
  (`ShipmapConfig::trusted_keys`). Any pinned key may sign any manifest; there
  are no roles and no thresholds. A manifest carries one signature.
- `verify_offer` (`crates/shipmap-updater/src/verify.rs`) accepts an offer if it
  is signed by a pinned key, names the configured application and the offered
  release, has the installation's exact target, is strictly newer than both the
  running version and the highest version ever confirmed, and is not too large.
- **Everything else about an offer is server-side and unsigned:** which
  releases are published, which are revoked, which channel an installation is
  in (assigned from its credential, not pinned in the app), which rollout
  stage and cohort applies, and whether an update exists at all
  (`up_to_date`, `no_eligible_update`, `current_release_revoked` are plain JSON
  statuses). ADR 0004 says so explicitly: the signature proves authenticity,
  "not current authorization".
- `ShipmapClient::initialize` does no network I/O; checks run on an
  application-owned background thread with connect and request timeouts, and
  failure of any check never affects startup (ADR 0010).

### The structural fact that shapes this decision

TUF assumes every client sees the same repository state: one "latest" that a
client can insist on. Shipmap deliberately does not work that way. Staged
rollouts, cohorts, private channels and health gates (M3, M6) mean that two
installations of the same version legitimately get different answers at the
same moment, and the server changes those answers automatically without any
publisher action. Whatever we adopt must therefore keep **eligibility
server-side and unsigned**, and can only make signed statements about what is
**permitted**, not about what a given installation should receive now. No
design in this ADR, including full TUF, lets a client prove that it is being
withheld a release it was entitled to; it can only prove that the server's view
of the world is no older than a known age.

## Threat analysis against the actual design

The attacker positions considered: **N** = network or CDN/storage attacker
(TLS is required in production, ADR 0004); **S** = compromised or malicious
Shipmap server/database (the self-hosted operator is often the publisher, but
an intruder in the API host is the case that matters); **K** = theft of a
publisher signing key. The TUF attack list is the one in the specification's
"Goals to protect against specific attacks" (version 1.0.37 of the spec,
checked 2026-12-18); the last four rows are Shipmap-specific.

| Threat                                           | Today                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Verdict      |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Arbitrary installation (N, S)                    | Pinned key, Ed25519 `verify_strict`, signed SHA-256 and size, re-hash before install, OS code signing (ADR 0010, 0013).                                                                                                                                                                                                                                                                                                                                     | Protected    |
| Wrong software installation (N, S)               | The manifest binds application ID, release ID, version and the exact target; the client checks all of them.                                                                                                                                                                                                                                                                                                                                                 | Protected    |
| Endless data, artifacts (N, S)                   | Download aborts at the signed size and at `max_artifact_size`.                                                                                                                                                                                                                                                                                                                                                                                              | Protected    |
| Endless data, API responses (N, S)               | `parse_response` calls `response.bytes()` with no size cap; only the 15 s total request timeout bounds it. TUF fixes a maximum size per metadata file.                                                                                                                                                                                                                                                                                                      | **Partial**  |
| Slow retrieval (N, S)                            | Connect, request and whole-download timeouts exist, but no minimum throughput; a trickling server holds a background thread up to 30 minutes per download. It cannot block startup.                                                                                                                                                                                                                                                                         | Partial      |
| Extraneous dependencies                          | Not applicable: one artifact per target, no dependency resolution.                                                                                                                                                                                                                                                                                                                                                                                          | N/A          |
| Rollback below what is installed (S)             | Strictly-newer check against the running and highest confirmed version (ADR 0010).                                                                                                                                                                                                                                                                                                                                                                          | Protected    |
| Rollback to an older but still newer release (S) | Client is at 1.0, latest is 3.0, the server offers a validly signed 2.0 that has a known vulnerability, or was revoked. It is newer than 1.0, so it passes. Repeating this after each install keeps the client perpetually one step behind.                                                                                                                                                                                                                 | **Not**      |
| Indefinite freeze (S, N via cache)               | The server answers `up_to_date` or replays an old offer forever. Nothing expires; the client cannot tell "no update" from "being withheld". This is the gap ADR 0004 and the threat model record.                                                                                                                                                                                                                                                           | **Not**      |
| Mix-and-match, between metadata files            | Not applicable today: each manifest is self-contained and names one release.                                                                                                                                                                                                                                                                                                                                                                                | N/A          |
| Mix-and-match, release and channel (S)           | Channel membership is unsigned and assigned by the server. A compromised server can offer a beta, internal or deprecated build, signed by the same key, to stable installations (and move an installation to another channel). The SDK's `channel` setting is only used at registration.                                                                                                                                                                    | **Not**      |
| Revocation not honored (S)                       | Revocation is a database row. A compromised server can keep offering a revoked release, or hide `current_release_revoked` (an unsigned status); the client has no signed revocation.                                                                                                                                                                                                                                                                        | **Not**      |
| Fast-forward (K)                                 | A thief of a release key signs `99999.0.0`; once installed it raises the highest confirmed version and legitimate releases are rejected as "not newer". Recovery needs a key change plus a manual reinstall. TUF mitigates the metadata form of this by resetting trusted state when keys rotate.                                                                                                                                                           | **Not**      |
| Key compromise: damage limit (K)                 | One flat key list; one stolen key is enough for anything (together with S or N). No thresholds, no role separation, no online/offline split.                                                                                                                                                                                                                                                                                                                | **Not**      |
| Key compromise: recovery and planned rotation    | ADR 0004 says "signed key transition or a new application release that pins the new key"; only the second exists. A lagging client is offered the latest release, signed by the new key it does not pin, and is stuck (`UntrustedKey`) unless the server happens to offer an intermediate release signed by the old key. Revoking a key in the API changes nothing on clients, because they pin. This is the strongest argument for a TUF-style root chain. | Weak         |
| Malicious mirror preventing updates              | One configured endpoint, no mirror list. A hostile endpoint can always deny service; the TUF goal is that the client notices, which is the freeze row above.                                                                                                                                                                                                                                                                                                | = freeze     |
| Clock manipulation (N via NTP, local)            | Not relevant today because nothing is time-bounded. Becomes relevant as soon as expiry is introduced (see "Clocks").                                                                                                                                                                                                                                                                                                                                        | Introduced   |
| Local state deleted (local attacker)             | Loses the highest-version record. Out of the update channel's scope (ADR 0010).                                                                                                                                                                                                                                                                                                                                                                             | Out of scope |

What a freshness mechanism can and cannot fix, stated up front so the options
are judged fairly:

- **Fixes:** replay of old state past a known age (freeze bounded to the
  expiry window); release-channel binding; resurrecting revoked or delisted
  releases; going backwards in signed state; and, with key roles, limiting what
  a stolen online key can do.
- **Does not fix:** a server that simply says "not eligible" to an installation
  that is in fact entitled to a release within the validity window (cohorts are
  server-side by design); a stolen release key combined with a compromised
  server (that is arbitrary installation; only thresholds and OS code signing
  help); denial of service by the network.

## Constraints

1. **Publisher-owned keys, server verifies only** (ADR 0004). Any freshness
   statement must be signed by a key the publisher holds. A server-held
   timestamp key, TUF's usual online-role design, would give no protection
   against the adversary we care about, a compromised server, so it is
   rejected.
2. **Signing happens after the build, in the CLI** (ADR 0007). Shipmap adds no
   build or CI orchestration. A periodic re-signing job is therefore the
   publisher's own CI cron calling the CLI; Shipmap can only trigger it through
   existing signed outbound webhooks (ADR 0011).
3. **The SDK never blocks startup.** `initialize` stays network-free; freshness
   checks are local CPU work done inside `check_for_update` on the caller's
   background thread, and no check result may require a cached document to
   exist. The SDK stays synchronous, with no async runtime (ADR 0010).
4. **Published releases and manifests are immutable** (ADR 0009). Promotion,
   revocation and rollout state change after signing, so mutable facts cannot
   live in a release manifest.
5. **Test vectors are fixed** (`docs/test-vectors/*.json` are never edited).
   New formats get new vectors and new `schema` strings.
6. **Desktop clocks are unreliable** (TUF's own spec lists "support for bogus
   clocks" as an open question).
7. **Eligibility stays in `selectUpdate`**, with the server remaining the only
   place that picks an offer for an installation (AGENTS.md).
8. **No cryptographic primitives of our own, vetted libraries only**; the new
   code must reuse Ed25519, JCS bytes and the existing verification paths.

## Options

### A. Full TUF

Publisher side: the CLI (Rust) would build a TUF repository per application
with the four top-level roles. The `tough` crate has an `editor` module
(`pub mod editor`) and the same project ships `tuftool`, so signing could live
in `shipmap-cli`. The release manifest v1 bytes would be the target files.
Root is offline and embedded in the application; targets are signed with the
release key; snapshot and timestamp are signed by online keys held in the
publisher's CI. The server stores and serves the metadata files as opaque
static files (it never holds keys). The client would use `tough`'s
`RepositoryLoader`.

What it gives that option B does not:

- Thresholds and multiple keys per role, a defined **root rotation chain**
  (N+1 signed by a threshold of N's keys and of its own), and automatic reset
  of trusted state when timestamp or snapshot keys rotate. This is the only
  option that answers key compromise and planned rotation properly.
- Delegations by path, which could scope a CI key to one channel.
- Consistent snapshots, a published specification and independent
  implementations (python-tuf is the reference implementation).

What it costs or does not give:

- **It does not solve the cohort problem** (see Context). Rollouts, cohorts
  and health gates stay outside TUF; the server would still choose which signed
  target to hand to which installation, so TUF's guarantee reduces to "the
  repository state you were given is not older than the timestamp expiry",
  the same as option B. Putting rollout state into targets metadata would make
  every rollout stage change a publisher signature, which contradicts automatic
  health-gated rollouts.
- **Library mismatch** (verified below): `tough` 0.24.1's
  `RepositoryLoader::load` is `async` on tokio (with `async-trait`, `futures`),
  and it depends on `aws-lc-rs` (a C-based crypto library) where the updater
  uses pure-Rust `ed25519-dalek`. ADR 0010 decided on a synchronous SDK with no
  required runtime. We would have to run a private runtime inside the SDK or
  reverse that decision. `rust-tuf` (crate `tuf`) describes itself as beta and
  not production-suitable, with an unstable API.
- **A second signature and canonicalization system.** TUF signs "canonical JSON"
  in the OLPC dialect (spec §Object format; `tough` uses `olpc-cjson`) with
  its own key-ID derivation, while Shipmap v1 uses RFC 8785 and its own key
  IDs. Two formats and two verifiers would have to be kept consistent in
  TypeScript (API publish checks) and Rust, with cross-language vectors for
  both.
- Publisher ceremony: root key custody and rotation, four roles' keys, a
  re-signing cron for timestamp and snapshot after every publish (publish would
  no longer be one CLI call), and a root chain to store, serve and test.
- The TypeScript API would need to validate TUF metadata on upload. `tuf-js` and
  `@tufjs/models` exist (npm, active releases in November 2026), but the
  sources checked describe a JavaScript client; I did not verify
  repository-authoring support in them.
- Rough order of magnitude: two to three times option B (8 to 12 weeks of focused work) including the CLI, server storage and routes, SDK rewrite of the check path, migration and vectors. This is an estimate, not a measurement.

### B. A signed, expiring "channel head" statement (recommended)

Add one new signed document type, mutable, per application and channel, signed
by a separate **freshness** key, and make the client require it. It is a
deliberately TUF-shaped, collapsed design: timestamp and snapshot become one
document, there is no targets role (the immutable v1 manifests are the targets,
referenced by digest), and root is replaced by key pinning that already exists.
Full description below. In brief:

- It binds **channel to release** (fixes channel mix-and-match, revoked and
  delisted resurrection, rollback to a delisted release).
- It **expires** and has a **monotonic sequence** (bounds freeze to the
  validity window; rejects replay of older heads).
- Its key is a different role from release keys, so the online key that keeps
  it fresh cannot sign installable code.
- It leaves manifests, test vectors and the cohort logic unchanged.

Costs: about 4 weeks (estimate, range 3.5 to 5) across API, CLI, SDK, dashboard and docs; a
recurring publisher operation (a CI cron); a new failure mode (expired head
stops updates in enforce mode). It does **not** add thresholds, a root chain or
key rotation (see "Keys, compromise and rotation").

Why a new document and not a "manifest v2": the freshness facts change after
the manifest is signed, and published releases are immutable (ADR 0009). A v2
manifest would be needed only for something that must be bound at signing time
(for example an embedded key transition), and nothing here needs that. Keeping
`shipmap.manifest.v1` as is also means every existing release, vector and
installation keeps working.

### C. Do nothing

Keep the documented residual risk. Cost zero; the table above shows seven
"Not" rows stay open, including the practical **rollback to an older, newer-
than-installed release** and **channel mixing**, which need only a compromised
API server and no stolen key. Reasonable if Shipmap is only for publishers who
accept "a hacked update server can freeze or pin my users to an old release,
and can push my beta to production users". It would make the HANDOVER's
"replay/downgrade" row look more complete than it is. Not recommended as the
end state, but it is the right choice if the publisher population is small and
staging-only for the near term.

## Verified facts about TUF and libraries

Checked on 2026-12-18 from primary sources (specification text, crates.io and
npm and PyPI registries, GitHub repository metadata). I read source files and
metadata only; I did not build or run any library, so behavior beyond what is
quoted is unverified.

| Item                        | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TUF specification           | Version 1.0.37 (`theupdateframework/specification`, `tuf-spec.md`); roles: root, targets, snapshot, timestamp, optional mirrors; every role has a threshold and an `expires` time, and clients must not trust an expired file.                                                                                                                                                                                                                                                                                                                                                                         |
| Timestamp role              | an automated process periodically signs a short statement about the snapshot, its key is kept online, and the spec says online keys must not be used for any role clients ultimately trust for files they install.                                                                                                                                                                                                                                                                                                                                                                                     |
| Client workflow             | Fixes an "update start time" once; rollback check is "new version must not be lower than trusted"; equal version means stop without error; an expired timestamp aborts the update cycle and is reported as a possible freeze attack; rotation of timestamp or snapshot keys deletes trusted state of the old roles.                                                                                                                                                                                                                                                                                    |
| Freeze via root withholding | Spec: an attacker controlling the repository can withhold new root metadata without compromising keys, and the effect is limited by the expiry of the latest root metadata the client holds.                                                                                                                                                                                                                                                                                                                                                                                                           |
| Clocks                      | Spec section "Support for bogus clocks" lists wrong user clocks as an open question and suggests an application-enabled mode for them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Canonical form              | TUF signs the "canonical JSON" dialect (OLPC wiki), not RFC 8785.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `tough` (awslabs)           | Crate `tough` 0.24.1 released 2026-12-08, 36 versions since 2019-06, about 3.6 M downloads, MIT or Apache-2.0, repo not archived, last push 2026-12-08. Client library; `tuftool` is the CLI. Supports Ed25519, RSA, ECDSA keys. `ExpirationEnforcement::Safe` is the default and its docs say this mode is required to get TUF security guarantees (the alternative is `Unsafe`). `RepositoryLoader::load` is `async`. Depends on `tokio`, `async-trait`, `aws-lc-rs`, `rustls`, `olpc-cjson`; `reqwest` is an optional `http` feature. Has an `editor` module for creating and editing repositories. |
| `tuf` / rust-tuf            | Crate `tuf` latest `0.3.0-beta14` (2025-10-20), 2017 origin, about 45 k downloads. README: beta software, may not be suitable for production, unstable API that can change even in patch releases. Repository under `theupdateframework`, commits as recent as 2026-08.                                                                                                                                                                                                                                                                                                                                |
| `python-tuf`                | Reference implementation; `tuf` 7.0.1 (released 2026-09-01), repo active (push 2026-12-16), Apache-2.0. Components: `tuf.api.metadata`, `tuf.ngclient`, and a `tuf.repository` module the README says is not part of the stable API. Useful as an independent oracle for vectors, not as a runtime dependency here.                                                                                                                                                                                                                                                                                    |
| `tuf-js`                    | npm `tuf-js` 6.0.3 and `@tufjs/models` 5.0.3 (both 2026-11-19), described as a JavaScript implementation of TUF; server-side authoring support not verified.                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## Decision

Adopt **option B** in phases, with enforcement opt-in per application and
decided by the application build, not by the server. Revisit full TUF (option
A) when a trigger in "Revisit triggers" fires. Accepted and implemented on
2026-12-18; applications that keep `FreshnessPolicy::Off` keep the behavior of
option C.

Independent of the choice, two small changes are worth doing now because they
close real gaps cheaply and need no new format (both done 2026-12-18:
`ShipmapConfig::max_response_size`, default 1 MiB, refuses larger bodies
without buffering them; `ShipmapConfig::channel` and the SDK example and
README now say to name the channel):

1. Cap response bodies in the SDK (`parse_response` and the offer path), for
   example 1 MiB for API JSON, with a configurable limit.
2. Document that applications should pin `channel` in `ShipmapConfig`, since
   today the server decides the channel.

## Design sketch of option B

### The document: `shipmap.head.v1`

One per application and channel; same encoding rules as ADR 0009 (RFC 8785
canonical bytes, only objects, arrays, ASCII strings and non-negative safe
integers; timestamps as UTC RFC 3339 strings; no floats, booleans or null;
unknown fields rejected; the API stores and serves the exact bytes).

```json
{
  "applicationId": "<uuid>",
  "channel": "<channel name>",
  "expiresAt": "2027-01-01T00:00:00Z",
  "issuedAt": "2026-12-18T00:00:00Z",
  "releases": [
    {
      "manifestSha256": "<64 lowercase hex>",
      "releaseId": "<uuid>",
      "version": "1.4.0"
    }
  ],
  "schema": "shipmap.head.v1",
  "sequence": 17
}
```

- `releases` is the set the **publisher permits to be offered** in this channel
  now: published, promoted to the channel and not revoked, newest 32 at most,
  sorted by `releaseId`. `manifestSha256` is the existing stored
  `manifestDigest` (SHA-256 of the signed manifest bytes), so the head pins the
  exact manifest and no mix of heads and manifests is possible.
- It says nothing about rollout stages or cohorts. Rollout progress and health
  gates change without re-signing.
- `sequence` increases with every new head for the channel; `expiresAt` is
  after `issuedAt`, at most 90 days later; the CLI default is 14 days.
- Carried in an envelope `{ document, signatures: [{ keyId, signature }] }` with one or two signatures (two only while a freshness key is being rotated). Signed by keys registered with `purpose: freshness`. Release keys never
  verify heads and freshness keys never verify manifests. The distinct `schema`
  string inside the signed bytes prevents a manifest being replayed as a head.

### Client verification (new `shipmap-updater` module, pure and testable)

`fixed_now = max(system clock, time_floor)` is read once per check, as the TUF
spec does for its fixed update start time. Then, in order:

1. At least one signature must come from a pinned **freshness** key (never a release key, never a key sent by the server); unverifiable extra signatures are ignored.
2. Size cap (16 KiB), Ed25519 `verify_strict`, canonical check, schema.
3. `applicationId` is the configured application; `channel` equals the pinned
   channel (or, if the application did not pin one, the channel recorded at
   registration; see open questions).
4. Rollback: compare with the persisted floor for the pinned freshness key set.
   Lower `sequence` is rejected; equal `sequence` must have identical bytes
   (digest), else rejected (equivocation); higher is accepted.
5. Expiry: `fixed_now < expiresAt`.
6. If an offer is present: the offered release must be listed with identical
   `releaseId`, `version` and the SHA-256 of the offered manifest bytes. An
   offer outside the head is rejected, however valid its signature.
7. Persist the new floor atomically (state file), then run the unchanged v1
   verification (ADR 0010). `VerifiedOffer` can only be built with a passing
   head check when the policy requires one, keeping "nothing but
   `VerifiedArtifact` reaches an installer".

A head with a valid signature is also required for `up_to_date`,
`no_eligible_update` and `current_release_revoked` responses, otherwise those
answers are as trustworthy as today's. Failures map to bounded reason codes:
`head_missing`, `head_expired`, `head_rollback`, `head_invalid`,
`offer_not_in_head`.

**Policy is local and ratcheted.** `FreshnessPolicy` is one of `Off`
(default, behavior unchanged), `Monitor` (verify and record the result, never
block) and `Enforce` (reject offers and treat other statuses as unverified
when a check fails). It is fixed in the application build, never taken from
the server. Once an installation has accepted any valid head for a channel it
persists `head_seen`; a later response without a head is then `head_missing`,
so a server cannot switch freshness off by simply omitting it.

**No startup dependency.** `initialize` only reads the floor from the state
file (new `serde(default)` fields; unknown fields are tolerated, so state
written by a newer SDK still loads in an older one). Nothing is fetched at
startup and no cached head is needed to run.

**SDK surface** (additive): `ShipmapConfig::freshness_keys`,
`ShipmapConfig::freshness: FreshnessPolicy`; `UpdateCheck::MetadataStale
{ reason }` returned only under `Enforce`; `ShipmapClient::freshness_status()`
returning the last result, the floor, days since the last valid head and
whether the channel's head lists a newer version than the one running (an
informational lag signal for the application's own UI, not a security
decision, since staged rollouts make it legitimate).

### Clocks

- Expiry uses the local clock, so a clock set far ahead causes false expiry and
  one set far behind extends the window. Both are inherent (TUF's spec calls
  bogus clocks an open question).
- **Time floor:** the client persists the highest `issuedAt` of any head it has
  verified and uses `max(clock, floor)` as "now". A clock rolled back after a
  fresh head was seen cannot revive an expired head. The floor is advanced
  only from signed data and never beyond `system clock + 1 day`, so a stolen
  freshness key cannot brick clients by signing a far-future `issuedAt`.
- **Margin instead of tolerance:** publishers refresh well before expiry (the CLI refuses an expiry shorter than 2 days and warns when the refresh interval is more than half of the validity), so a client clock error smaller than the remaining validity (days)
  has no effect, and we add no grace period that a server could exploit.
- **Never trust server time.** The `Date` header is not used for any decision
  (a compromised server would just lie to extend the window); it may be used
  to label a diagnostic ("your clock differs from the server by N hours") but
  never to change the outcome.
- A clock far ahead gives `head_expired`: the SDK reports it as a stale-metadata
  result and the application can show "check your date and time". Updates
  are delayed, never installed unsafely.

### Keys, compromise and rotation

- Two roles in the pinned configuration: `trusted_keys` (release, as today) and
  `freshness_keys` (new). The API registers a key with `purpose`
  (`release` or `freshness`, default `release`).
- **Release key** may stay offline or in CI as today. **Freshness key** lives
  in the publisher's CI where a cron runs `shipmap head refresh`. Its
  compromise (even with a compromised server) can only freeze, replay or
  re-list releases the release key has already signed; it can resurrect a
  once-signed old or revoked release that is still newer than a client's
  version, and it cannot introduce new code. This is the same trade-off as
  TUF's timestamp role, and it is strictly better than today, where no
  freshness exists.
- **Fast-forward resilience:** the persisted floor records the set of freshness key IDs pinned when it was written; when the pinned set changes (an application release pins a new key) the floor is discarded. A head signed by a stolen key at sequence 2^53 − 1 therefore no longer jams clients forever once the key is replaced. This mirrors the TUF client step that deletes trusted state when timestamp and snapshot keys rotate.
- **Rotating a freshness key:** ship an application release that pins old and new freshness keys; meanwhile the publisher signs every head with **both** keys (hence the signature list), so clients that still pin only the old key keep verifying. Once the new pin is widely adopted, drop the old key from both the pins and the heads. This tolerates lagging clients across one rotation hop only; it is not a chain, and a client that skipped two application releases can be left behind.
- **Release key compromise and thresholds are not improved by phase 1.**
  A lagging-client rotation gap remains (a client that pins only the old key
  and is offered a release signed by the new one is stuck). Closing it needs a
  signed key-set chain equivalent to TUF root rotation. That is the biggest
  reason to adopt full TUF later and is listed as a revisit trigger; it is
  intentionally not designed here.

### Server (API, database, worker)

- Migration: `signing_keys.purpose` (`release` | `freshness`); `channel_heads`
  table (organization and application IDs, channel, sequence, exact bytes,
  signature, key ID, `issuedAt`, `expiresAt`, SHA-256, created time) with a
  unique `(channel, sequence)`; retain history for the audit log. Per-application
  `freshness_mode` (`off`, `monitor`, `enforce`) controls only **server**
  behavior (below); clients decide their own policy.
- Routes, all resolving their tenant through `AccessService` and added to the
  cross-tenant probe lists in the `m*.integration.test.ts` suites:
  - `GET /v1/applications/{id}/channels/{name}/head-draft`: an unsigned
    template of the current permitted set (permission `releases.publish`).
  - `PUT /v1/applications/{id}/channels/{name}/head`: submit signed bytes.
    Checked in one transaction under the channel lock (lock order channel →
    release → rollout, AGENTS.md): key is active and `freshness`; signature;
    canonical bytes and schema; application and channel match; sequence strictly
    above the stored one; `issuedAt` not more than 5 minutes in the future and
    `expiresAt` within 90 days; every listed release exists, is published,
    promoted to this channel, not revoked, and its digest equals the stored
    `manifestDigest`; at most 32 entries. The server verifies and stores; it
    never signs.
  - `GET /v1/client/updates/check` gains an optional `head` object
    (`document`, `signature`, `keyId`) in **every** status. Old SDKs ignore it
    (they deserialize into structs without `deny_unknown_fields`; this must be
    covered by a test against the current SDK).
- `selectUpdate` gains one eligibility input: when the application's mode is
  not `off`, only releases in the current head are candidates. This keeps the
  server from producing offers its own enforcing clients would reject, and
  keeps the rule in the pure domain function.
- Outbox events: `channel_head.refresh_needed` (after publish, promote or
  revoke changes the permitted set; delivered through the existing signed
  webhooks so the publisher's CI can run `shipmap head refresh`) and
  `channel_head.expiring` (worker, with the existing alert fan-out and
  `alertRecipients`). A head that expires in enforce mode stops all updates for
  that channel, so alerts are required, not optional.
- Dashboard: the channel page shows head sequence, expiry and a warning;
  settings show the freshness mode. Role permissions follow the API's.
- Docs: `docs/api/openapi.yaml`, `README.md`, `docs/operations.md` (refresh
  cron, runbook for an expired head), `docs/threat-model.md`.

### CLI (`shipmap-cli`, post-build release operations only)

- `shipmap key generate` already emits a key; registration gains
  `--purpose freshness`.
- `shipmap head show <channel>`.
- `shipmap head sign <channel> --key <file> --release-key <public key>`
  `[--expires-in 14d]`: fetches the draft, **does not trust it**: re-fetches
  each listed manifest, verifies it with the release public key the publisher
  supplies, checks its digest, builds the head locally, signs, uploads.
  (Same principle as ADR 0010: the CLI never signs what the server reports.)
- `shipmap head refresh`: cron-safe. By default it only re-signs the previous
  head's set with a higher sequence and a new expiry and may **remove**
  releases the server marks revoked. It adds a release only when asked
  (`--add <releaseId>`, or every permitted one with `--allow-changes`), and a
  signer state (`--state`) stops it from signing on from an older head than
  it last stored (see deviation 12). This stops a server compromised at
  refresh time from tricking an automatic job into re-listing an old
  vulnerable release.
- `shipmap release publish` may take `--sign-head` to do both when the release
  and freshness keys are in the same CI job.

### Migration path

1. **Server first, no behavior change:** migration and routes ship with
   `freshness_mode=off` for every application. Check responses omit `head`
   unless a head exists. Old SDKs are unaffected, manifest v1 is untouched.
2. **SDK and updater release** (a new `shipmap-sdk` version) with
   `FreshnessPolicy::Off` by default. Existing installations get it only when
   the host application ships a build with the new SDK, delivered through the
   normal update flow, so protection grows with adoption and nothing breaks
   for installations that never update.
3. **Publisher onboarding:** register a freshness key, set up the refresh cron,
   publish the first head, set the server mode to `monitor`.
4. **Application release N** pins `freshness_keys` with policy `Monitor`.
   No installation is blocked; the application sees the result through `freshness_status()`. Phase 1 adds no telemetry (ADR 0006); whether a bounded code for head failures should join the update lifecycle reports is an open question.
5. **Application release N+1**, shipped once N is widely adopted, sets
   `Enforce`. Installations still on N are not blocked; those on N+1 reject
   offers without a fresh head. Server mode moves to `enforce` last (it only
   narrows what the server offers).
6. **Rollback plan:** the policy is a build-time setting, so recovery from a
   publisher who lost the freshness key is a new application build that pins a
   new freshness key (the floor reset above); installations on an enforcing
   build with an expired head cannot receive it through the update channel and
   need a manual download. This is the principal operational risk and the
   reason enforcement is opt-in and gated behind monitor mode and alerts.

### Test vectors

New file `docs/test-vectors/head-v1.json`, generated deterministically by
`scripts/generate-head-vectors.mjs` (Ed25519 is deterministic), consumed by the
TypeScript domain tests (API publish checks) and the Rust `shipmap-updater`
tests. It never changes `manifest-v1.json` or `cohort-v1.json`. It contains a
test-only freshness key distinct from the manifest vectors' key, a valid head
with canonical bytes and signature, and a fixed "now" for every case. Negative
cases, each with its expected error code: tampered bytes, flipped signature
bit, non-canonical bytes, unknown field, wrong application, wrong channel,
signed by a release key (role confusion), signed by the freshness key but
carrying manifest schema bytes, expired, expiry before issue, validity over 90
days, more than 32 releases, duplicate release, offered release not listed,
listed with a different manifest digest, lower sequence, equal sequence with
different bytes, floor from a different (rotated) key resets, and the time
floor cases (clock rolled back, floor advance clamped).

### Cost (estimate, one engineer, focused)

| Area                                                              | Work                           |
| ----------------------------------------------------------------- | ------------------------------ |
| Domain functions and vectors (TS and Rust)                        | 3 days                         |
| API: migration, key purpose, routes, `selectUpdate`, outbox, docs | 5 days                         |
| Worker: expiring alerts and webhook trigger                       | 1 day                          |
| CLI: `head show/sign/refresh`, publish flag, verification         | 3 days                         |
| SDK and updater: policy, state, verification, status API          | 3 days                         |
| Dashboard: channel head view and settings                         | 2 days                         |
| Integration and end-to-end tests, tenant probes, migration tests  | 3 days                         |
| Documentation, threat model, runbook                              | 1 day                          |
| **Total**                                                         | about 4 weeks (range 3.5 to 5) |

## Consequences

- If adopted and enforced, the freeze window for a compromised server is
  bounded by the head's validity, a compromised server can no longer offer
  releases outside the signed channel set, resurrect revoked releases or pin
  clients to a delisted older release, and a stolen online key cannot sign
  installable code.
- Publishers take on a recurring duty (a refresh job) and a new way to stop
  their own updates (an expired head). Mitigations are alerts, long default
  validity, monitor mode and the `refresh_needed` webhook.
- Promote, revoke and publish now require a publisher signature before the
  change takes effect for enforcing clients; a dashboard-only workflow depends
  on the CI webhook. Server-side revocation still acts immediately as the
  first line (new offers stop); the head is the second line against a server
  that ignores its own revocations.
- Residual risks that remain after phase 1 (to be copied into the threat model
  if accepted): the server can still withhold an entitled release within the
  validity window; a release-key thief plus a server compromise is full
  compromise; no thresholds; no release-key rotation chain; a freshness-key
  thief can re-list previously signed releases; clients on pre-adoption
  builds, or on `Off`/`Monitor`, are unprotected; a bad clock causes false
  expiry.
- Telemetry stays update-lifecycle only (ADR 0006); phase 1 adds none.

## Revisit triggers (move to full TUF)

Open a new ADR proposing option A, using the vectors and the head's semantics
as the migration oracle, when any of these holds:

1. A customer needs multi-party signing (thresholds) or a defined,
   documented release-key rotation and compromise-recovery chain.
2. Shipmap is operated as a multi-tenant hosted service whose publishers
   expect TUF compliance or independent client implementations.
3. Per-channel delegation of signing authority is required.
4. `tough` offers a supported synchronous or runtime-free client, or ADR 0010's
   synchronous-API decision is reversed for other reasons.

Because the head is built from TUF's semantics (monotonic version, expiry,
digest-pinned targets, separate online role), the mapping is direct: head ≈
timestamp plus snapshot, v1 manifests ≈ targets, pinned keys ≈ a degenerate
root.

## Open questions

1. **Channel identity.** The SDK's `channel` is a name used at registration
   and the server assigns the channel afterwards. Should registration return
   the channel and the SDK persist and pin it, and what happens on
   administrator reassignment or renaming (a re-signed head and an SDK reset
   path)? Phase 1 can require `channel` to be pinned when freshness is on.
2. **Per-channel versus per-application heads.** Per-application is simpler
   (promotion would not need a signature) but loses channel binding, the main
   gain. Recommended: per channel. The cost is the promote/revoke signature.
3. **Default validity and refresh interval** (14 days and 7 days proposed) for
   products whose users start the app rarely; expiry only constrains replay,
   not offline use, because heads arrive with each check.
4. **Whether to sign revocations separately** (a `revoked` list) so offline
   clients can act on them. Out of scope; ADR 0004 keeps revocation online.
5. **Lag signal threshold** for the application UI.
6. **Head-failure reporting.** Check-time failures happen before any update attempt exists, so the current `update.verification.failed` report (tied to an attempt) does not fit. Either add a bounded code to a new lifecycle state (needs an ADR 0006 review) or keep head status local to the application.

## Alternatives considered

- **Server-held timestamp key (TUF's usual online role):** rejected; a
  compromised server would sign fresh statements for stale state, defeating
  the purpose and breaking ADR 0004.
- **Expiry inside each release manifest (manifest v2 with `expiresAt`):**
  rejected; releases are immutable and must stay installable for recovery and
  for lagging clients, and a re-signed release would be a new release.
- **Using the manifest's existing `issuedAt` with a client maximum age:**
  rejected; it would stop clients offered an older but legitimate release
  during a staged rollout and says nothing about newer state.
- **Trusting the server's `Date` header for expiry:** rejected; attacker
  controlled.
- **Detecting withholding from cohort data:** not possible; cohorts are
  server-side and unsigned by design.
- **Enforcement controlled by the server:** rejected; an attacker would turn
  it off. The policy is pinned in the application build with a persisted
  ratchet.

## Sources

- TUF specification 1.0.37, `tuf-spec.md` in
  <https://github.com/theupdateframework/specification> (threat goals,
  roles, client workflow, root rotation, "Support for bogus clocks").
- `tough` 0.24.1: crates.io metadata and dependency list, source files
  `tough/src/lib.rs` and `tough/src/schema/key.rs` in
  <https://github.com/awslabs/tough>.
- `tuf` 0.3.0-beta14 and its README in
  <https://github.com/theupdateframework/rust-tuf>.
- `python-tuf` README, PyPI and GitHub release metadata in
  <https://github.com/theupdateframework/python-tuf>.
- `tuf-js` and `@tufjs/models` on the npm registry.
- Repository code read for this evaluation: `crates/shipmap-updater/src/verify.rs`,
  `crates/shipmap-sdk/src/{client,config,state}.rs`,
  `apps/api/src/updates/updates.service.ts`, `docs/threat-model.md`.

## Implementation and deviations (as accepted)

Accepted on 2026-12-18 and built as the design sketch above, with the open
questions answered by their recommendations: heads per channel; phase 1
requires `channel` pinned in `ShipmapConfig` whenever the policy is not `Off`
(`initialize` refuses otherwise); 14 days of validity and a 7-day refresh as
defaults; no signed revocation list; no new telemetry (head status stays local
to the application through `freshness_status()`, ADR 0006). Where the code
differs from the sketch, the code is as follows:

1. **Server `monitor` does not narrow offers.** The sketch is inconsistent:
   its `selectUpdate` bullet narrows "when the application's mode is not
   `off`", while migration step 5 moves the server to `enforce` last because
   "it only narrows what the server offers". Only `enforce` narrows. In every
   mode a head is served once the channel has one; `monitor` (like
   `enforce`) also records `channel_head.refresh_needed` for channels that
   have no head yet, and the dashboard warns about drift.
2. **Baseline under `enforce`.** The channel baseline becomes the highest
   approved release the head lists (pure `channelBaseline`), so a rollout
   that completed before the head was refreshed falls back to the previous
   approved release instead of offering nothing. Rollout candidates outside
   the head are skipped like withdrawn ones (`selectUpdate` input
   `permitted`).
3. **Envelope everywhere.** Update checks carry `head` as the same
   `{ document, signatures: [{ keyId, signature }] }` envelope that is
   uploaded (not `document`, `signature`, `keyId`), and `channel_heads`
   stores `signatures` as a JSON array of one or two entries instead of one
   signature and key ID column. It also stores `channel_slug`,
   `release_ids`, who uploaded it and the expiry alert stage. The check
   route stays `POST /v1/client/updates/check`.
4. **Routes.** Channels are addressed by slug, the name the document
   carries; besides `head-draft` (`releases.publish`) and `PUT head`
   (`releases.publish`), `GET head` (current head, unsigned permitted set
   and `inSync`) and `GET heads` (history) need `releases.read`. Every route
   resolves its tenant through `AccessService`; probes are in
   `apps/api/src/m21.integration.test.ts`.
5. **Server checks.** Stricter than the client: every signature in an
   uploaded envelope must be by a registered, active `freshness` key of the
   application and verify (the client ignores unverifiable extras); an
   already expired head is refused (`head_expired`); a release key gives
   `wrong_key_purpose`. Refusals are 422 `invalid_head` (with `detail`),
   `unknown_signing_key`, `wrong_key_purpose`, `signing_key_revoked`,
   `signature_invalid`, `head_mismatch`, `issued_in_future`, `head_expired`,
   `release_not_permitted` (with `problems`) and 409
   `head_sequence_not_newer`. Key purposes are fixed (a trigger refuses
   changing one) and a release can be published only with a `release` key
   (API check and a trigger on `releases`).
6. **Format details.** `sequence` is 1 to 2^53 − 1; an empty `releases` list
   is valid (nothing permitted); `channel` is a slug. Bounded client codes:
   format, signature, unpinned key, application and channel all map to
   `head_invalid`; a lower sequence and an equal sequence with different
   bytes (equivocation) both to `head_rollback`. A finer `detail` (same
   names in TypeScript, Rust and `docs/test-vectors/head-v1.json`) is for
   logs and tests only.
7. **Floor identity.** The persisted floor is discarded when the pinned
   freshness key set **or the pinned channel** changes. A concurrent check
   never moves a stored floor backwards. Under `Monitor` a valid head that
   does not list the offer is recorded as `offer_not_in_head` and the floor
   is not advanced. `Enforce` requires a valid head for every status,
   including `unsupported_target`.
8. **Refresh events.** `channel_head.refresh_needed` is recorded when a
   promotion (including the one a rollout start makes), a withdrawal or a
   revocation changes a channel's permitted set; publishing alone does not
   (a published release is in no channel until promoted).
   `channel_head.expiring` is recorded by the worker 3 days before and on
   expiry of a channel's current head (once each), delivered as a webhook and
   as the alert `channel_head.expiring` (default on for owners and admins)
   through `fanOutAlerts`.
9. **CLI.** There is no `key register` command (registration needs a user
   with `applications.manage`, which CI API keys never have), so the purpose
   is chosen in the dashboard or `POST …/signing-keys` with
   `"purpose": "freshness"`. `head sign` and `head refresh` derive the
   sequence from the current head verified with the publisher's own
   freshness key (not from the draft); `head sign --sequence` overrides it
   for recovery. `refresh` also drops withdrawn releases (a removal can only
   deny an offer) and, when the previous head listed nothing, adds nothing
   without `--allow-changes`. `release publish --sign-head` also promotes the
   release to `--channel`, because a head may only list promoted releases.
10. **Vectors.** `docs/test-vectors/head-v1.json` carries, per case, the
    client expectation and, where it applies, the server's expected code;
    `scripts/generate-head-vectors.mjs` formats its output with the
    repository's Prettier settings so the file is reproducible and passes
    `format:check`.
11. **Dashboard.** Built in plain MUI without a Pencil design yet: the
    Channels page shows each channel's signed head (status, expiry, keys,
    listed releases, drift, history), application settings choose the
    server mode, signing keys get a purpose.
12. **Amended after an independent review (2026-12-18).** The first
    implementation let a compromised server steer the publisher's own
    signing job: the CLI signed on from whatever current head the server
    showed (an old but genuine one, or none at all) and `refresh` added any
    release-signed, higher-version release the server listed. Changed:
    - **Signer state.** `head sign`, `head refresh` and `release publish
--sign-head` require a state file (`--state` / `--head-state`,
      `SHIPMAP_HEAD_STATE`) recording the last head each signer stored per
      channel. A server head that is older, differs at the same sequence, or
      is missing is refused (exit 3); a newer one verified with the
      publisher's key is accepted (another job of the publisher signed it).
      Without a record (first use), an expired current head is refused
      unless `--accept-current-head`. Jobs should share one state file; a job
      with an older file is protected only up to what it last stored.
    - **First heads are explicit.** With no head on the server, `head sign`
      and `release publish --sign-head` need `--first-head`; the latter then
      lists only the release just published.
    - **Additions are explicit.** `refresh` adds only releases named with
      `--add` (or all with `--allow-changes`); others the server lists are
      reported and left out, which can only narrow. `release publish
--sign-head` adds only the release it published. A promotion therefore
      needs `head refresh --add <releaseId>` (the `refresh_needed` webhook
      says which).
    - **Server sequence.** The highest accepted sequence is kept per
      application and channel slug (`channel_head_sequences`), so deleting
      and recreating a channel does not reopen older sequences. An owner or
      admin can reset a jammed sequence with
      `POST …/channels/{slug}/head/reset-sequence?confirm=<slug>` (audited
      `channel_head.sequence_reset`), which removes the channel's stored
      heads.
    - **Expired heads in `enforce`.** The server offers nothing from an
      expired head (it still serves the head, so clients report
      `head_expired`).
      Residual: removals still depend on the server reporting them; a server
      compromised before a revocation can keep a revoked release in the
      publisher's refreshed heads by not marking it, until a person signs from
      a reviewed list. An offer held in memory is not re-checked against the
      head's expiry before download (bounded by the process lifetime).
