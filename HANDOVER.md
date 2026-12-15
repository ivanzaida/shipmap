# Shipmap — AI Engineering Handover

**Product:** Desktop application release management and update distribution platform  
**Status:** Greenfield / MVP specification  
**Working name:** Shipmap  
**Tagline:** Ship, track and control your application releases.

> **Scope update (2026-12-15):** Product analytics, custom events and crash
> reporting are removed from scope. Only the minimal update lifecycle
> telemetry required to operate updates and rollout health gates remains. See
> [ADR 0006](docs/adr/0006-update-only-telemetry.md).
>
> **Boundary (2026-12-15):** Shipmap never participates in the build pipeline;
> external systems build and hand it ready artifacts. See
> [ADR 0007](docs/adr/0007-outside-build-pipeline.md).

## 1. Mission

Build a self-hostable, framework-agnostic platform that lets software teams publish signed desktop application releases, distribute updates through channels, progressively expose releases to installations, revoke problematic releases, and measure release adoption and update health.

Shipmap is the release control plane, artifact distribution coordinator and update lifecycle recorder. Desktop applications integrate through a Rust SDK or the documented HTTP protocol. Shipmap does not compile third-party applications or require them to use a particular UI framework. Shipmap never participates in the build pipeline: it does not build, package, platform-sign or modify artifacts, run CI jobs or change build configuration. External build systems produce ready artifacts and hand them to Shipmap after the build.

### MVP requirements

- Authentication, organizations, memberships and role-based access control.
- Multiple applications per organization; Windows, macOS and Linux targets.
- Immutable releases with signed platform-specific artifacts and release notes.
- Named update channels (stable, beta, alpha, custom).
- Manual and scheduled percentage-based rollouts with deterministic installation cohorts.
- Pause, resume, revoke and explicitly authorized recovery releases.
- Installation registration, version adoption and update lifecycle telemetry (update attempts only).
- Web dashboard, optional post-build release-operations CLI and Rust SDK.
- Docker Compose deployment and S3-compatible storage.

### Non-goals for MVP

Feature flags, remote config, billing, licensing, delta patches, product analytics, session tracking, custom events, crash reporting, crash symbolication, remote code execution, MDM, arbitrary shell scripts, hosted SaaS billing and native installer construction. Do not build a custom installer format. Shipmap is not a build system or CI orchestrator: do not add build execution, pipeline configuration, artifact generation/modification or platform-binary signing. Support existing platform packaging via SDK adapters.

## 2. Proposed technical decisions

These are defaults for implementation, not immutable user-approved requirements. Record changes as ADRs before introducing substantial complexity.

| Area | Choice |
|---|---|
| API and worker | TypeScript, NestJS, modular monolith |
| Dashboard | React, Vite, MUI, TanStack Query |
| Database | PostgreSQL, TypeORM migrations |
| Jobs | Redis + BullMQ; DB remains authoritative |
| Artifacts | S3-compatible object store; MinIO for local development |
| SDK and CLI | Rust workspace; reqwest, serde, tokio, semver, clap |
| API contracts | OpenAPI; generated TypeScript and Rust-compatible contracts where practical |
| Auth | Password auth with Argon2id, short-lived access JWT, rotated refresh tokens |
| Signing | Ed25519 signed update manifests; SHA-256 artifact integrity |
| Analytics | PostgreSQL initially; isolate ingestion and query interfaces for optional ClickHouse later |
| Local runtime | Docker Compose, npm workspaces, Cargo workspace |

Use supported stable dependency versions and pin lockfiles. Use strict TypeScript; avoid `any`. Do not add Kubernetes, microservices or ClickHouse until justified by measured load.

## 3. Repository layout

```text
shipmap/
  apps/
    api/                  # NestJS HTTP API
    worker/               # rollout and aggregation job runner
    web/                  # dashboard
  packages/
    contracts/            # shared API DTO schemas and generated types
    domain/               # framework-independent domain logic
    database/             # entities, repositories and migrations
  crates/
    shipmap-sdk/          # registration, update check, update-attempt reporting
    shipmap-updater/      # download, verify, platform adapter interfaces
    shipmap-cli/          # post-build release-operations client (never a build tool)
  infra/
    docker/
  docs/
    adr/
    api/
    threat-model.md
  docker-compose.yml
  AGENTS.md
  README.md
  HANDOVER.md
```

The API owns authorization and invariants. The worker may import shared application services but must not bypass invariants by writing directly to release tables. The Rust SDK must remain UI-independent.

## 4. System architecture

```mermaid
flowchart TD
  UI[React dashboard] --> API[NestJS API]
  CI[External build pipeline] --> API
  CLI[Release-operations CLI] --> API
  SDK[Desktop Rust SDK / HTTP clients] --> API
  API --> PG[(PostgreSQL)]
  API --> S3[(S3-compatible artifacts)]
  API --> Q[(Redis / BullMQ)]
  Q --> W[Worker]
  W --> PG
  SDK --> CDN[Artifact storage / CDN]
  CDN --> S3
```

Use separate admin, publishing and public-client route groups. Artifact downloads bypass the API data plane using short-lived presigned URLs. Signed manifests bind artifact digests rather than temporary URLs. All tenant ownership and release eligibility checks occur before issuing a URL.

## 5. Identity and authorization

Organization is the tenant boundary. An organization can own many applications. A user can belong to multiple organizations. Scope every administrative read and write to a verified membership, never to an organization ID supplied by the client alone.

| Capability | Owner | Admin | Publisher | Analyst | Viewer |
|---|---|---|---|---|---|
| Manage organization / ownership | Yes | No | No | No | No |
| Manage memberships / credentials | Yes | Yes* | No | No | No |
| Manage applications/channels | Yes | Yes | No | No | No |
| Create/upload/sign releases | Yes | Yes | Yes | No | No |
| Publish/promote/pause/revoke | Yes | Yes | Yes | No | No |
| View release metrics | Yes | Yes | Yes | Yes | Limited |
| View releases | Yes | Yes | Yes | Yes | Yes |

*Admins cannot grant ownership, escalate their own privileges, or remove the last owner. Model permissions explicitly rather than scattering role-name comparisons.

Credential classes:

- Human access and refresh tokens: hashed refresh secrets, rotation, session invalidation, rate limiting.
- CI API keys: scoped per application and permission, hashed at rest, expiration and revocation; display secret once.
- Public application identifier: safe to embed; never an admin secret.
- Installation credential: generated by server upon registration, scoped to one installation, not a human identity. Public app registration is abuse-prone; apply quotas and rate limits. Do not treat installation credentials as proof of a trusted device.

Audit all privileged mutations with actor, tenant, action, resource, timestamp, request ID and sanitized before/after details. Never log credentials.

## 6. Domain and data model

Use UUID primary keys, UTC timestamptz, migrations, foreign keys, unique constraints and explicit indexes. Add tenant/application IDs to high-volume records for scoped queries. Validate cross-tenant relationships at database and service layers.

| Entity | Key attributes |
|---|---|
| Organization | id, slug, name, createdAt |
| User | id, normalizedEmail, passwordHash, status |
| Membership | organizationId, userId, role; unique pair |
| ApiKey | organizationId, applicationId, secretHash, scopes, expiresAt, revokedAt |
| Application | organizationId, slug, name, registrationEnabled, defaultChannelId |
| SigningKey | applicationId, keyId, publicKey, status, validity dates |
| Channel | applicationId, slug, name; unique app + slug |
| Release | applicationId, version, status, notes, manifestDigest, createdBy, publishedAt, revokedAt |
| Artifact | releaseId, platform, arch, packageType, objectKey, sizeBytes, sha256, signature metadata, status |
| ChannelRelease | channelId, releaseId, promotedAt, withdrawnAt |
| Rollout | channelId, releaseId, baselineReleaseId, status, percentageBps, policy, policyVersion, cohortSalt, nextEvaluationAt |
| RolloutStage | rolloutId, ordinal, targetBps, minimumDuration, gate configuration, reachedAt |
| Installation | applicationId, installationId, credentialHash, channelId, platform, arch, currentVersion, lastSeenAt |
| UpdateAttempt | applicationId, installationId, attemptId, sourceVersion, targetReleaseId, rolloutId, state, timestamps, errorCode |
| AuditLog | organizationId, actorType, actorId, action, resourceId, details, createdAt |
| Outbox | id, eventType, payload, createdAt, processedAt |

Important constraints:

- Release version is unique within an application; never overwrite a published version or artifact. Use SemVer precedence, never string ordering. Disallow equal-precedence versions for the MVP (including versions differing only in build metadata) to prevent ambiguity.
- Artifact target tuple (release, platform, arch, package type) is unique. Select only supported, explicitly requested compatible targets.
- Allow at most one active rollout per channel; serialize starts and promotions using DB transactions and locks. A release may belong to multiple channels.
- Store rollout percentages as integer basis points from 0 to 10000; do not use floats for cohort decisions.
- Update attempt reports are idempotent and unique by application + attemptId (scoped to the installation); final outcomes are counted once. Installation IDs remain stable across upgrades.
- Keep published/revoked metadata for audit and recovery; garbage-collect unreferenced objects separately after a retention period.

## 7. Release lifecycle

Release states: `DRAFT -> PUBLISHED -> REVOKED`. Revoked is terminal; never silently republish the same release. A published release is immutable; changes to its executable content require a new version. Channel membership is separate from release state.

1. Publisher creates a draft and supplies version and notes.
2. API issues scoped upload URLs to a staging object key.
3. The external build pipeline or an operator uploads the already-built artifact, then requests finalization. Server verifies object size and digest (do not assume S3 ETag equals SHA-256), and finalizes to immutable storage. Retry safely.
4. Publisher/CI tooling outside Shipmap generates and signs the canonical manifest with a release signing key. API validates signature, target metadata, hashes and required artifacts before publishing.
5. Publisher promotes the published release into a channel, specifying a rollout policy and baseline. Publishing alone does not offer the release to clients.
6. Rollout starts and expands only when its policy allows. At 100%, it becomes the channel's stable baseline.
7. Revocation removes the release from all future eligibility decisions, stops associated rollouts and returns affected channels to the latest explicitly approved safe baseline, or no update if none exists.

Pause stops cohort expansion; existing eligible clients remain eligible. Provide a separate **stop distribution** action (withdraw from channel) to prevent new offers without globally revoking a release. Clearly expose the distinction in UI and API.

Revocation cannot uninstall an update, invalidate cached copies or guarantee that already-issued URLs stop working immediately. Use short-lived URLs and recheck authorization/eligibility immediately before install when online. Offline installations cannot be recalled. For recovery, publish a higher-version signed build containing known-good code by default; arbitrary downgrades are not part of the MVP.

## 8. Deterministic rollout engine

Each rollout has a persisted random cohort salt, unique rollout ID and integer percentage. Eligible installations must not be reshuffled on each poll or stage transition.

```text
input = UTF8("shipmap-rollout-v1:" + rolloutId + ":" + cohortSalt + ":" + installationId)
hash = SHA256(input)
bucket = uint64_big_endian(hash[0..8]) % 10000
eligible = bucket < percentageBps
```

Use canonical UUID text and a base64url-encoded salt. Implement identical test vectors in TypeScript and Rust (server is authoritative). With 0 bps nobody qualifies; with 10000 everyone qualifies. Cohorts only expand when increasing percentages. A statistical 10% cohort is not an exact 10% of a small population; distinguish eligibility from actual installed adoption in the UI.

### Example automatic policy

```json
{
  "stages": [
    {"targetBps": 500, "minimumDurationSeconds": 7200},
    {"targetBps": 1500, "minimumDurationSeconds": 14400},
    {"targetBps": 3000, "minimumDurationSeconds": 21600},
    {"targetBps": 5000, "minimumDurationSeconds": 43200},
    {"targetBps": 10000, "minimumDurationSeconds": 0}
  ],
  "healthGates": {
    "windowSeconds": 7200,
    "minimumCompletedAttempts": 100,
    "maxFailureRateBps": 500,
    "onInsufficientData": "hold",
    "onThresholdExceeded": "pause"
  }
}
```

Durations are per-stage dwell times, not absolute offsets. Values are illustrative and configurable. Stage zero starts immediately. After its minimum dwell time, evaluate fresh update telemetry for the current rollout/stage; advance only if gates pass. A time-only rollout is also valid if explicitly configured without gates. Low traffic must not auto-pass a configured gate. Treat stale or missing data as unknown; hold rather than advance. Terminal failure rate uses distinct terminal update attempts, not repeated report rows; define minimum sample size. Track overdue incomplete attempts separately and hold when configured coverage requirements fail. Product analytics, crash rates and other product-usage signals are not rollout gates.

### Rollout state machine

`SCHEDULED -> RUNNING <-> PAUSED -> COMPLETED` with terminal `CANCELLED` and `REVOKED` states from nonterminal states. Withdrawal cancels an active rollout. A paused rollout retains its percentage and does not auto-advance until resumed. Resume requires explicit authorization; restart dwell measurement at resume. On completion, atomically promote the candidate to baseline and clear active rollout.

### Scheduler correctness

- Worker evaluates due rollouts periodically (e.g., 60 seconds); DB stores next evaluation time.
- Lock rollout row and channel row in a consistent order; verify state and policy version before transition.
- Write stage transition and outbox/audit record atomically. Duplicate or retried jobs must be idempotent.
- Recover after worker restart from persisted state; do not skip health-gated stages after downtime.
- Manual increase must be authorized and audited; bypassing gates requires an explicit reason. Do not reduce percentage implicitly.

### Update selection

1. Validate installation credential; derive app, allowed channel and target from registered installation, subject to channel selection policy.
2. Record last-seen/current version with throttled writes. Resolve channel and active rollout from a consistent snapshot.
3. Reject revoked, withdrawn, unsigned, incompatible and not-published releases.
4. If candidate is eligible for the installation and newer than current version, select it; otherwise evaluate channel baseline.
5. If the client is already on the candidate, do not offer a downgrade even when paused/revoked or switching channels. Return a revocation warning where applicable.
6. Return signed manifest and scoped download URL, or explicit no-update response. Recheck state at URL issuance; race windows remain possible with issued URLs.

Channels: applications choose whether clients can opt into public channels; private channels require a scoped enrollment token or administrator assignment. Never let a request freely select a private channel. Promote the same immutable release between channels without re-uploading artifacts.

## 9. HTTP API contract

Version all endpoints under `/v1`. JSON unless uploading binary data. Standard error shape: `{code,message,requestId,details?}`. Validate schemas, bound payloads, cursor-paginate lists. Use idempotency keys for retryable mutation endpoints.

| Method | Endpoint (relative to /v1) | Purpose |
|---|---|---|
| POST | /auth/login, /auth/refresh, /auth/logout | Sessions |
| GET | /me | Current identity and memberships |
| GET/POST | /organizations | List/create tenants |
| GET/POST | /organizations/:orgId/members | Membership management |
| GET/POST | /organizations/:orgId/applications | Application management |
| GET/POST | /applications/:appId/channels | Channels |
| GET/POST | /applications/:appId/releases | Release list/create draft |
| POST | /releases/:releaseId/artifacts/uploads | Prepare upload |
| POST | /artifacts/:artifactId/finalize | Verify and finalize upload |
| POST | /releases/:releaseId/publish | Validate signed manifest and publish |
| POST | /releases/:releaseId/revoke | Globally revoke release |
| POST | /channels/:channelId/rollouts | Promote/start rollout |
| POST | /rollouts/:id/pause, /resume, /advance, /cancel | Manage rollout |
| POST | /channels/:channelId/releases/:releaseId/withdraw | Stop distribution |
| GET | /applications/:appId/metrics/overview | Active installs and version adoption |
| GET | /applications/:appId/metrics/updates | Update health and rollout metrics |
| GET | /organizations/:orgId/audit | Audit history |
| POST | /client/installations | Register installation |
| POST | /client/updates/check | Resolve eligible update |
| POST | /client/updates/authorize | Recheck offer before install |
| POST | /client/update-attempts | Report idempotent update attempt state |

Every resource route resolves and authorizes its actual owning tenant. The endpoint list is a contract draft; define precise OpenAPI schemas, status codes, rate limits and pagination before implementation.

### Example update check

```json
{
  "currentVersion": "1.2.0",
  "platform": "windows",
  "arch": "x86_64",
  "packageType": "msi",
  "sdkVersion": "0.1.0"
}
```

Installation identity and channel are derived from the installation credential, not from an untrusted body override.

```json
{
  "status": "update_available",
  "releaseId": "<uuid>",
  "rolloutId": "<uuid>",
  "manifest": "<base64url canonical manifest bytes>",
  "signature": "<base64url Ed25519 signature>",
  "keyId": "<key id>",
  "downloadUrl": "<short-lived HTTPS URL>",
  "downloadUrlExpiresAt": "<UTC timestamp>"
}
```

Alternative statuses: `up_to_date`, `no_eligible_update`, `unsupported_target`, `current_release_revoked`. The latter may additionally include a valid recovery update. Define response as a discriminated union. Use `Cache-Control: no-store` for personalized check responses.

## 10. Update trust and SDK

Use a versioned, deterministic signing format (e.g., RFC 8785 canonical JSON bytes) and Ed25519. Publish reference test vectors. Sign version, application ID, release ID, issued time, target artifact list, platform/arch/package type, length and SHA-256 digest. Signing keys are owned by the application publisher; prefer offline/CI signing, not server-held private keys. Public keys are pinned in the application; never trust a newly supplied key merely because the update API returned it. Key rotation requires a trusted signed key transition or application release that pins the new key. Document key compromise recovery. Manifest signatures do not prove that a release is still authorized: current eligibility/revocation is checked separately over HTTPS. Production must have TLS; local development can explicitly allow HTTP only for loopback.

The SDK must never install unverified bytes. Validate app identity, target, version, signature, artifact size and SHA-256; protect against path traversal, excessive file size, symlink substitution and race conditions. Preserve a locally persisted highest successfully installed version; reject older versions. Use OS-native code signing/notarization where required; manifest signatures are additional, not a substitute. The MVP may use a vetted updater implementation/platform adapter rather than designing executable replacement from scratch.

SDK interface (illustrative Rust):

```rust
pub struct ShipmapConfig {
    pub endpoint: String,
    pub application_id: String,
    pub current_version: semver::Version,
    pub trusted_keys: Vec<TrustedKey>,
}

impl ShipmapClient {
    pub async fn initialize(config: ShipmapConfig) -> Result<Self, ShipmapError>;
    pub async fn check_for_update(&self) -> Result<UpdateCheck, ShipmapError>;
    pub async fn download(&self, offer: &UpdateOffer) -> Result<VerifiedArtifact, ShipmapError>;
}
```

These are interface signatures, not directly compilable function definitions; implement with proper bodies and platform-specific types. VerifiedArtifact should be constructible only by verification code. Use an adapter for install/launch, handle locked binaries and preserve user data. Store installation ID/credential and pending attempts in app-scoped durable storage, not machine hardware fingerprints. Use OS credential storage when practical. Detect successful update on the next launch and link it to persisted attempt ID. Never block application startup on Shipmap availability. Poll with jitter, timeouts and exponential backoff. Update-attempt reporting is built into the SDK/updater's update flow and is limited to the documented update lifecycle states; there is no generic event-tracking API. Persist a bounded queue of pending update-attempt reports, retry with deduplication, and respect configured opt-out. No embedded publisher credentials in applications.

Threats to cover: cross-tenant data leakage, credential theft, malicious artifacts, malicious storage/CDN, forged update reports, replay/downgrade, revoked-release races, object replacement, malicious installer paths and denial of service. Add tests and documented residual risks. For stronger production update metadata freshness and compromise resilience, evaluate The Update Framework (TUF) rather than extending bespoke crypto indefinitely.

## 11. Update telemetry and release metrics

Shipmap records only the update lifecycle outcomes needed to operate updates and
rollout health gates. Applications cannot submit arbitrary events, custom
properties, session/usage data or crash reports.

Update lifecycle states (strict built-in schemas only):

- `update.download.started`, `update.download.completed`
- `update.verification.failed`
- `update.install.started`, `update.install.succeeded`, `update.install.failed`
- The server may record `update.check.completed` / `update.offered` itself from the update check endpoint; the client does not supply arbitrary event names.

An update-attempt report carries attemptId (UUID), state, occurredAt, SDK version, app version, optional release/rollout IDs and a bounded errorCode. Server sets receivedAt and derives application/installation from authentication. Validate release/rollout associations and cap client timestamp skew. Update-attempt projection is idempotent, accepts out-of-order states and distinguishes intermediate failure from terminal outcome. Count final outcomes per attempt exactly once. Never trust update telemetry for security decisions; health gates are operational signals and vulnerable to abuse.

Metrics:

| Metric | Definition |
|---|---|
| Active installations | Distinct installations with last-seen in selected time window |
| Version adoption | Distribution of latest observed version among active installs |
| Target exposure | Rollout eligibility percentage; estimate of active compatible eligible installs if computed |
| Observed adoption | Distinct active installs reporting candidate version / active compatible installations in channel |
| Update success rate | Successful terminal attempts / all terminal attempts |
| Update failure rate | Failed terminal attempts / all terminal attempts |
| Pending attempts | Started attempts without a terminal result; track timeout and age separately |

Display metric denominators, window, freshness and missing data. Never equate eligible cohorts, offers, downloads and installations. For stage gates, filter candidate release, rollout and relevant stage observation window; define how in-flight attempts from earlier stages are assigned and deduplicated. Separate update-report ingestion from metrics queries via a domain interface. Start with indexed PostgreSQL and incremental aggregates; measure before moving to ClickHouse. Set configurable retention (e.g., raw 90 days, aggregates 365 days) and expose per-app telemetry controls. Do not collect PII, secrets, machine fingerprints, stack traces or application-defined properties. Limit update-report payload size, batch size and per-installation/app ingestion rates. Support installation deletion and document data retention.

## 12. Dashboard requirements

- Sign in; organization switcher; application switcher.
- Overview: active installations, adoption by version, platform split, update success/failure and recent releases.
- Releases: list, create draft, artifact status, signatures, notes, channel membership, publish/revoke actions with confirmation.
- Channels: active baseline, candidate, history, visibility and rollout status.
- Rollout details: stage timeline, eligible percentage, observed adoption, health metrics, pause/resume/manual advance/cancel, decision history.
- Installations: pseudonymous ID, platform, version, channel, last seen; paginated filters.
- Settings: users, roles, API keys, signing keys, retention and application configuration.
- Audit log: filter by actor, resource and action.

Use loading, error, empty and permission-denied states. Mutations must invalidate relevant queries and handle conflicts. Destructive actions require explicit confirmation, especially global revocation. Display UTC-backed dates in the user's timezone.

## 13. Artifact handoff, CLI and external CI

Shipmap never invokes, configures or modifies a build pipeline. An external
system (for example GitHub Actions) builds and OS-signs the platform artifact,
then hands the finished artifact to Shipmap after the build. Shipmap validates
the handoff, stores the artifact and manages releases and distribution. It does
not compile, package, trigger builds or alter build output.

The CLI below is an optional post-build release-operations client. An operator
or an external CI job may run it after building; Shipmap provides no
build-system plugin and takes no control of the pipeline.

```bash
shipmap auth login                     # human login; optional for first MVP
shipmap key generate                   # local key generation, private key never uploaded
shipmap release create --app my-app --version 1.4.0
shipmap artifact upload --release <id> --platform windows --arch x86_64 --type msi ./app.msi
shipmap release publish --release <id> --signing-key ./release.key
shipmap rollout start --release <id> --channel beta --percentage 10
shipmap rollout status --id <id>
shipmap rollout pause --id <id>
shipmap release revoke --release <id> --reason 'Regression'
```

The CLI authenticates with `SHIPMAP_API_KEY` when invoked from external
automation and supports `--json`, deterministic exit codes, non-interactive
mode and retry-safe idempotency. Do not log secrets. The external pipeline
builds and OS-signs artifacts; after the build it hands over the ready
artifact and release metadata. Manifest signing happens in publisher-controlled
tooling (offline or in the external CI) before publish; Shipmap validates
signatures, digests and target coverage. Promotion is explicit (or a separate
step in the external pipeline). A failed multi-target upload must leave a
draft, not publish a partial release unless explicitly configured target
coverage is satisfied.

## 14. Operations

Docker Compose services: API, worker, web/reverse proxy, PostgreSQL, Redis and S3-compatible storage for local development (currently a LocalStack emulator; see ADR 0005). Production supports external managed PostgreSQL/Redis/S3-compatible storage and TLS reverse proxy. Define health/readiness endpoints; readiness verifies critical dependencies. Run migrations as a single explicit deployment job. Validate env vars on startup. Do not commit secrets or default production credentials. Configure CORS, upload/download origins, rate limits, request size, bounded timeouts, connection pools and structured logs with request IDs. Monitor queue lag, rollout evaluation failures, update-report rejection rate, database growth and API latency. Back up metadata and artifact storage; test restoration. Bootstrap initial owner via one-time command, then disable bootstrap path.

## 15. Delivery plan and acceptance criteria

### M0 — Foundation
- Initialize workspace, Docker Compose, CI, lint/typecheck, migrations, health endpoint and AGENTS.md.
- Acceptance: fresh clone boots locally; CI checks pass; no hardcoded secrets.

### M1 — Identity, tenants and apps
- Login, refresh rotation, organizations/membership/RBAC, scoped API keys, app/channel CRUD and audit trail.
- Acceptance: tenant A cannot read or mutate tenant B by guessing resource IDs; role matrix and token lifecycle tests pass.

### M2 — Release and artifact management
- Drafts, presigned uploads, integrity verification, signed manifests, publish, promotion, global revocation and immutable objects.
- Acceptance: invalid signature/hash, wrong target and duplicate version are rejected; published artifacts cannot be replaced; revoke excludes candidate from new offers.

### M3 — Client protocol and manual rollouts
- Registration, stable cohort function, baseline selection, manual percentage increase, pause, withdrawal and recovery.
- Acceptance: deterministic cohorts, exact 0/100 behavior, monotonic inclusion, compatible target selection, no unintended downgrades, concurrent rollout start protection.

### M4 — SDK, updater and CLI
- Rust client, artifact verification, one real platform adapter (Windows MSI or selected target), optional post-build release-operations CLI, next-launch success confirmation. Expand macOS/Linux adapters after initial end-to-end success.
- Acceptance: signed v1 update to v2 end-to-end; corrupted artifact never reaches installer; network failure does not block startup; SDK integration example builds.

### M5 — Update telemetry, dashboard and release metrics
- Idempotent update-attempt reporting, deduplication, attempt projection, retention and version/update dashboards.
- Acceptance: duplicate/out-of-order update reports do not inflate metrics; denominators visible; tenant isolation tested; bounded ingest under load.

### M6 — Automatic rollout and hardening
- Persisted stages, scheduler, health gates, audit and alerts in dashboard; recovery and operational docs.
- Acceptance: test clock proves minimum dwell times; insufficient/stale data holds; threshold breaches pause; retries/restarts never double-advance; revocation races handled; backup/restore tested.

## 16. Engineering rules for AI agents

1. Inspect repository and existing conventions before changing files; if greenfield, create M0 first. Do not assume any scaffold already exists.
2. Treat this handover as product intent. Record architecture decisions and deviations in ADRs. Do not expand scope without justification.
3. Work milestone by milestone in small, tested changes. Update README, API contracts and migration docs alongside code.
4. Strict TypeScript and idiomatic Rust; avoid `any`, unchecked panics on runtime paths, unsafe Rust unless explicitly justified and reviewed. Prefer explicit domain types and typed errors.
5. Domain functions should be pure where possible. Use transactions for state changes; enforce invariants server-side and in DB constraints.
6. Do not invent dependencies, APIs or cryptographic guarantees. Verify dependency docs before integration. Use vetted crypto libraries; never implement cryptographic primitives.
7. Unit-test cohort and state-machine logic; integration-test with PostgreSQL and S3-compatible storage; use cross-language signing test vectors and real SDK/update tests.
8. Security-sensitive paths require negative tests. Never expose secrets or weaken signature checks to make integration tests pass.
9. Run relevant lint/typecheck/test/build commands before declaring work complete. Report actual command results and untested areas honestly.
10. Maintain `docs/implementation-status.md`: completed, in progress, blockers, decisions and next tasks. Keep it current after each milestone.

### First implementation task

Create M0 only: workspace, minimal API/worker/web/SDK/CLI scaffolds, Compose dependencies, environment validation, health/readiness, CI and migration infrastructure. Establish strict typing and tests. Add architecture ADRs for modular monolith, tenant model, storage and signing boundary. Do not build UI polish or speculative abstractions before a working local development environment exists.

## 17. Open decisions

- Final product name, domain, trademark and package namespace availability (not confirmed).
- Exact first platform/installer adapter and desired integration targets (native Rust, Tauri, Electron, etc.). Default proposal: native Rust SDK plus Windows MSI reference adapter; document other integrations without claiming they work.
- Public vs private application enrollment policies; public registration is the default proposal with controlled channel access.
- Exact retention and opt-out behavior for update-attempt reporting and privacy requirements.
- Production signing/key custody and whether adopting TUF from the start is warranted for target customers.
- Whether self-hosted is the only distribution model or hosted SaaS will follow. MVP assumes self-hosted first.

No implementation, repository, infrastructure or external accounts have been created by this document. It is a proposed engineering specification for an AI coding agent.
