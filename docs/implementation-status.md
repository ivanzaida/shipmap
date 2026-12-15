# Implementation status

Last updated: 2026-12-15

## Current milestone

**M2 — Release and artifact management: complete at the API level.**

M0 is complete; M1 and M2 are implemented in the API, schema, domain and
tests, and pass against real PostgreSQL and RustFS. The dashboard still shows
only the readiness panel (see "Next tasks"). M3 (client protocol and manual
rollouts) has not been started.

## Completed in M2

- **ADR 0009 — signed manifest v1:** canonical JSON (RFC 8785 restricted to
  objects, arrays, printable-ASCII strings and non-negative safe integers),
  Ed25519 over the exact submitted bytes, `keyId` = first 32 hex chars of
  SHA-256(raw public key), and the publish checks below.
- **Cross-language test vectors:** `docs/test-vectors/manifest-v1.json`
  (generated reproducibly by `scripts/generate-manifest-vectors.mjs`, test-only
  keys) with a valid vector and four negative ones (tampered bytes, flipped
  signature bit, other key, non-canonical bytes). Verified by the TypeScript
  domain tests (Node `crypto`) and by `shipmap-updater` in Rust
  (`ed25519-dalek` 2 `verify_strict`, `sha2`, `serde_json`).
- **Domain:** strict SemVer parsing and precedence keys (`semver`), release
  state rules (draft → published → revoked, revoked terminal), artifact
  targets (windows/macos/linux × x86_64/aarch64 × 11 package types), manifest
  canonicalization, parsing, signature verification and the
  manifest-vs-release comparison.
- **Schema (migration `CreateReleasesAndArtifacts1797465600000`):**
  `signing_keys`, `releases`, `artifacts`, `channel_releases`. A unique index
  on the build-metadata-free version rejects equal SemVer precedence.
  PostgreSQL triggers enforce immutability independently of the API: release
  identity never changes; status moves only draft → published → revoked; a
  published or revoked release's manifest, signature, key, notes and
  timestamps never change; releases are never deleted; artifacts can be
  inserted, changed or deleted only while their release is a draft; a
  finalized artifact's object key, size and digest never change; only
  published releases enter channels. Composite foreign keys keep artifacts,
  signing keys and channel entries inside their application.
- **Signing keys:** owners/admins register publisher Ed25519 public keys and
  revoke them (user sessions only). Private keys never reach the server.
- **Drafts and artifact handoff (ADR 0003/0007):** create drafts and edit
  their notes; declare an artifact (target, size, SHA-256) and receive a
  short-lived presigned `PUT` URL to a staging key; finalize copies the staged
  object to a fresh, never-reused object key and computes size and SHA-256 over
  that copy, so overwriting staging through a still-valid URL or racing two
  finalizations can never replace a finalized object. Mismatches leave the
  artifact pending with a `failureReason`. Drafts can delete artifacts.
  Uploads above `MAX_ARTIFACT_SIZE_BYTES` (default 4 GiB) are refused.
- **Publish:** requires an active key of the application, a valid signature,
  canonical v1 bytes, matching application/release/version, `issuedAt` at most
  5 minutes ahead, every artifact finalized and the manifest's artifact list
  equal to the finalized set (targets, sizes, digests). The exact bytes,
  digest, signature and key are stored and returned with the release.
- **Promotion and revocation:** published releases are promoted into channels
  of their application (idempotent, no re-upload). Global revocation is
  terminal and removes the release from `ChannelReleasesService.offerable`,
  the offer set M3 update selection will build on.
- **CI API keys on release routes:** the global guard now accepts `shm_…`
  keys. Release routes accept users or keys; a key sees only its own
  application (404 elsewhere) and needs the matching `releases.*` scope (403
  `insufficient_scope`). Administrative routes reject keys with 403
  `user_credentials_required`.
- **Configuration:** `S3_PUBLIC_ENDPOINT` (optional endpoint for presigned
  URLs), `UPLOAD_URL_TTL_SECONDS`, `MAX_ARTIFACT_SIZE_BYTES`. The S3 client
  sends checksums only when required, so presigned PUTs work against
  S3-compatible stores.

## Completed in M1

- **Domain (`@shipmap/domain`):** explicit role → permission matrix for
  Owner/Admin/Publisher/Analyst/Viewer (HANDOVER §5) and a pure
  `evaluateMembershipChange` rule: only owners grant or modify ownership,
  nobody changes their own role, and the last owner can be neither demoted nor
  removed. Slug validation and email normalization. 89 unit tests, including
  every cell of the role matrix.
- **Schema (migration `CreateIdentityAndTenancy1797379200000`):** `users`,
  `auth_sessions`, `refresh_tokens`, `organizations`, `memberships`,
  `applications`, `channels`, `api_keys`, `audit_logs` and the singleton
  `system_bootstrap`. Composite foreign keys enforce in the database that an
  application's default channel belongs to that application and that an API
  key's application belongs to the key's organization; role, scope, status and
  singleton CHECK constraints. `created_at` columns use millisecond precision
  so cursor pagination is exact.
- **Authentication:** Argon2id password hashing (`@node-rs/argon2`, OWASP
  baseline m=19 MiB, t=2, p=1) with timing equalization for unknown accounts;
  HS256 access JWTs (`@nestjs/jwt`, 15 min default) bound to a server-side
  session that is checked on every request; single-use refresh tokens stored as
  SHA-256 hashes and rotated on refresh, where replaying a used token revokes
  the whole session; logout revokes the session immediately; fixed-window login
  rate limiting in Redis per account and per IP. Routes are authenticated by a
  global guard; only `/healthz`, `/readyz` and `/v1/auth/*` are public.
- **Tenancy and access:** every resource route resolves the organization that
  actually owns the resource and checks the caller's membership. Missing
  resources and resources in other tenants both return `404 not_found`;
  members without the permission get `403`. Membership changes lock the
  organization row so concurrent requests cannot remove the last owner.
- **Endpoints (`/v1`):** `auth/login|refresh|logout|activate`, `me`,
  `organizations` (list/create/get/rename), `organizations/:orgId/members`
  (list/add/change role/remove), `organizations/:orgId/applications`
  (list/create; a `stable` default channel is created with each app),
  `applications/:appId` (get/update), `applications/:appId/channels`
  (list/create), `channels/:channelId`, `applications/:appId/api-keys`
  (list/create), `api-keys/:apiKeyId/revoke` and `organizations/:orgId/audit`.
  All lists are cursor-paginated. Documented in `docs/api/openapi.yaml`.
- **Members without an account:** adding an unknown email creates a pending
  user and returns a one-time activation token (7 days) for out-of-band
  delivery; `POST /v1/auth/activate` sets the password once.
- **CI API keys:** application-scoped, scopes limited to `releases.read`,
  `releases.write`, `releases.publish`, mandatory expiry (1–365 days),
  revocable, secret (`shm_<id>_<256-bit secret>`) shown once and stored as a
  SHA-256 hash. `ApiKeysService.verify` authenticates a key for a required
  scope; no route accepts API keys yet (publishing routes arrive in M2).
- **Audit and request IDs:** privileged mutations write an audit record in the
  same transaction (actor, tenant, action, resource, request ID, sanitized
  before/after; credential-like keys are rejected). Every response carries
  `X-Request-Id` (a well-formed inbound value is reused) and every error uses
  the `{code,message,requestId,details?}` envelope.
- **Bootstrap:** `SHIPMAP_BOOTSTRAP_PASSWORD=... npm run bootstrap:owner -w
@shipmap/api -- --email ... --name ... --org-slug ... --org-name ...` creates
  the first owner and organization once; the `system_bootstrap` singleton row
  makes any later run fail without changes. The password is never accepted as
  an argument.
- **Configuration:** new `JWT_ACCESS_SECRET` (≥ 32 chars, placeholder values
  rejected; generated by `npm run setup`), token/session TTLs and login rate
  limit settings in `.env.example`.

## Completed in M0

- npm workspace with strict TypeScript, ESLint, Prettier and project-level
  scripts for build, typecheck, lint, formatting and tests.
- Minimal NestJS API with validated environment configuration and
  `GET /healthz` / `GET /readyz`. Readiness checks PostgreSQL, Redis and the
  configured S3 bucket and returns `503` with per-dependency status when a
  dependency fails.
- Minimal NestJS worker that validates its environment, connects to PostgreSQL
  and Redis, and exits cleanly on shutdown. No job processors are registered in
  M0.
- React + Vite + MUI + TanStack Query dashboard scaffold showing API readiness.
- Shared `@shipmap/contracts` zod schemas and inferred types for health and the
  standard error envelope.
- `@shipmap/domain` package boundary (domain rules begin in M1).
- `@shipmap/database` TypeORM data source, outbox entity, the first migration
  and migration CLI commands (`run`, `revert`, `show`); the outbox table is
  infrastructure for later transactional jobs.
- Rust workspace with minimal `shipmap-sdk`, `shipmap-updater` and
  `shipmap-cli` crates. The CLI has clap-based parsing and a `--version` flag;
  no release commands exist yet.
- Docker Compose local dependencies: PostgreSQL 17, Redis 7 and RustFS as the
  S3-compatible endpoint, with a one-shot `s3-init` job that creates the bucket.
  `npm run setup` generates a git-ignored `.env` with local secrets.
- GitHub Actions CI workflow for Node checks/tests/build, Rust checks, and
  Compose configuration validation.
- `README.md`, `AGENTS.md`, `HANDOVER.md`, ADRs, API contract skeleton and an
  initial threat model.

## Product scope corrections recorded

- **ADR 0008 (supersedes ADR 0005):** MinIO no longer publishes publicly
  pullable official images and LocalStack `stable` refuses to start without a
  license token, so local development uses RustFS (`rustfs/rustfs:1.0.7`).
  Application code still uses only the standard S3 API; no RustFS-specific API
  is used.
- **ADR 0006:** product analytics, session tracking, custom events and crash
  reporting are removed. Only update lifecycle telemetry (update attempts) and
  installation/version registration remain, with strict schemas and no
  arbitrary event properties. The generic `Event` entity, event endpoints,
  Events dashboard and SDK `track`/`flush` APIs are removed from the product
  specification.
- **ADR 0007:** Shipmap never participates in the build pipeline. External
  systems (for example GitHub Actions) build and platform-sign artifacts and
  hand them over ready; Shipmap verifies the handoff, stores artifacts and
  manages releases, channels and rollouts. The CLI is an optional post-build
  release-operations client, not a build tool.

## M2 verification performed

Run on Windows with Node.js 24.13.1 against the Docker Compose PostgreSQL 17
and RustFS 1.0.7 services (scratch database `shipmap_test`, bucket
`shipmap-test`).

| Check                                                       | Result                                                                                                                                                            |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `npm run format:check`, `npm run typecheck` | Passed                                                                                                                                                            |
| `npm test` with `TEST_DATABASE_URL` and `TEST_S3_*`         | Passed: 219 tests (contracts 9, domain 123, database integration 15, API 69 including 21 M1 and 24 M2 HTTP integration tests, worker 3)                           |
| `cargo fmt` / `cargo clippy -D warnings` / `cargo test`     | Passed: 7 Rust tests, including the shared manifest vectors                                                                                                       |
| Migration round trip on `shipmap_test`                      | `revert` → `run` of the M2 migration succeeded                                                                                                                    |
| Mutation checks                                             | Disabling signature verification failed 7 M2 tests; disabling the API-key application binding failed 2; changes reverted                                          |
| `npm run build`                                             | Packages, API and worker built; web `vite build` still fails with the environmental esbuild temp-file error (`Access is denied`) described in the M1 verification |

The M2 suite (`apps/api/src/m2.integration.test.ts`) uploads real bytes
through presigned URLs to RustFS and signs manifests with freshly generated
Ed25519 keys. It covers key registration rules, strict versions and equal
precedence, API-key scopes and binding, the full upload → finalize → publish →
promote → revoke path, digest/size/missing-upload/oversize rejection,
non-replacement of finalized objects after staging is overwritten, draft
artifact deletion, every publish rejection (unknown or revoked key, bad
signature, tampered bytes, non-canonical bytes, wrong digest/target/missing
target, wrong release/version/application, future `issuedAt`, no artifacts,
pending artifacts, double publish), immutability of published releases, 11
release-route probes from another tenant and from a foreign API key, and audit
entries with the acting principal type.

## M1 verification performed

Run on Windows with Node.js 24.13.1 against the Docker Compose PostgreSQL 17
service, using the scratch database `shipmap_test`.

| Check                                                       | Result                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `npm run format:check`, `npm run typecheck` | Passed                                                                                                                                                                                                                                                                                   |
| `npm test` with `TEST_DATABASE_URL=.../shipmap_test`        | Passed: 153 tests (contracts 9, domain 89, database integration 8, API 44 including 21 HTTP + PostgreSQL integration tests, worker 3)                                                                                                                                                    |
| Migration round trip on `shipmap_test`                      | `run` → `revert` → `run` all succeeded                                                                                                                                                                                                                                                   |
| Mutation check of the tenant-isolation test                 | Temporarily granting non-members access to applications made the isolation test fail on `GET /v1/applications/:id`; change reverted                                                                                                                                                      |
| `cargo fmt` / `cargo clippy -D warnings` / `cargo test`     | Passed (no Rust changes in M1)                                                                                                                                                                                                                                                           |
| `npm run build`                                             | Packages, API and worker built. **Web `vite build` failed in this environment**: esbuild could not delete its own temp file (`Access is denied`) — reproduced with M0's contracts too and with another `TEMP` directory, so it is environmental, not caused by M1. Web typecheck passed. |

The API integration suite (`apps/api/src/m1.integration.test.ts`) boots the
full Nest application over HTTP against real PostgreSQL. It covers credential
rejection, forged/missing tokens, refresh rotation and reuse-triggered session
revocation, refresh expiry, logout, login rate limiting, request IDs, 17
cross-tenant probes (every M1 resource route returns 404 and changes nothing),
the role matrix over HTTP, privilege escalation and last-owner guards,
immediate effect of member removal, pending-account activation and expiry, API
key scopes/expiry/revocation/tampering, pagination and audit content, and
one-time bootstrap. Redis is replaced by an in-memory rate limiter in that
suite; the suite resets the schema and refuses to run unless the database name
contains `test`.

## M0 verification performed

Run on Windows with Node.js 24.13.1, npm 11.8.0, Rust 1.92.0-nightly,
PostgreSQL 18.4 (temporary local instance) and Docker CLI 27.0.3. Commands were
run from the repository root unless noted.

| Check                                                                                 | Result                                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `npm ci --no-audit --no-fund`                                                         | Passed (860 packages installed from `package-lock.json`)                                                     |
| `npm run lint`                                                                        | Passed                                                                                                       |
| `npm run format:check`                                                                | Passed                                                                                                       |
| `npm run typecheck`                                                                   | Passed for packages, API, worker and web                                                                     |
| `npm test` with `TEST_DATABASE_URL` pointing at a temporary PostgreSQL 18.4 database  | Passed: 21 tests (contracts 5, database integration 2, API 11, worker 3); `@shipmap/domain` has no tests yet |
| `npm run build`                                                                       | Passed for all packages, API, worker and web (Vite production build)                                         |
| `cargo fmt --all -- --check`                                                          | Passed                                                                                                       |
| `cargo clippy --workspace --all-targets -- -D warnings`                               | Passed                                                                                                       |
| `cargo test --workspace`                                                              | Passed (3 unit tests across the workspace)                                                                   |
| `npm run db:show` / `db:migrate` / `db:show` / `db:revert` against a scratch database | Passed; migration applied, reported up to date, and reverted                                                 |
| `docker compose config --quiet` with `.env` generated by `npm run setup`              | Passed                                                                                                       |

The database integration test ran real migrations against PostgreSQL 18.4 and
inserted/read back an outbox row. The API health routes were exercised through
a Nest application with mocked dependency checks (HTTP status, body and
`Cache-Control: no-store`). No browser UI verification was performed.

## Not verified / known gaps

- The GitHub Actions workflow has not been executed on GitHub. Its Node job
  includes a PostgreSQL service and runs the database integration tests.
- The worker was not started as a long-running process against real
  dependencies; its connection lifecycle is not integration-tested.

Compose runtime check (2026-12-15, Docker 27.0.3): `postgres`, `redis` and
`s3` (RustFS 1.0.7) reached `healthy`, `s3-init` exited 0 after creating the
`shipmap` bucket, migrations reported up to date, and the built API started
against those services returned `200 {"status":"ok"}` from `GET /readyz` with
database, Redis and storage all `ok`.

- The web dashboard has no sign-in or M1 management screens; it still shows
  only the API readiness panel and was not viewed in a browser.
- The web production build was not re-verified after M1 (environmental esbuild
  temp-file failure described above).
- The Redis-backed rate limiter is not integration-tested against real Redis;
  the integration suite uses the in-memory implementation.
- The GitHub Actions configuration added in M1/M2 (database `shipmap_test`,
  RustFS service container and `TEST_S3_*`) has not run on GitHub; the RustFS
  service definition in particular is unverified in that environment.
- Not implemented in M1: password change/reset, disabling users, session
  listing and deleting organizations/applications/channels.
- M2 gaps: finalize hashes the artifact synchronously inside the API request
  (fine for the 4 GiB default bound, but a worker job would be better for very
  large files); abandoned staging objects and objects of deleted draft
  artifacts are not garbage-collected yet; there is no channel withdrawal,
  rollout or update-offer endpoint (M3); the Rust side only verifies
  signatures and canonical form — full manifest interpretation, download and
  install are M4; there is no TUF-style metadata freshness (ADR 0004).
- Adding a member by email reveals whether that email already has an account
  on the instance (no activation token is returned for existing accounts).
- No rollout, client update, update-attempt or metrics endpoints exist yet;
  these are M3–M6 work.
- The local verification used a temporary PostgreSQL instance created outside
  the project (data and logs under the git-ignored `.tmp/`), not a production
  setup.

## Decisions

- Modular monolith with separately deployed API and worker: ADR 0001.
- Organization-scoped tenancy with explicit membership/permission checks:
  ADR 0002.
- S3-compatible, immutable artifact storage and short-lived presigned URLs:
  ADR 0003.
- Publisher-owned Ed25519 signing keys; server stores public keys and verifies
  only: ADR 0004.
- RustFS for local S3-compatible storage: ADR 0008 (supersedes ADR 0005).
- Update-only telemetry; no product analytics, custom events or crash
  reporting: ADR 0006.
- Shipmap never participates in the build pipeline: ADR 0007.
- Dependency choices: TypeScript 5.9 with ts-jest/Jest 29 (ts-jest does not yet
  support TypeScript 6/7), NestJS 11, ESLint 10, React 19, Vite 7, MUI 7,
  TanStack Query 5, Zod 4, TypeORM 0.3, clap 4. Version ranges are pinned in
  `package-lock.json` and `Cargo.lock`.

- M1 authentication: Argon2id via `@node-rs/argon2` (prebuilt N-API, no
  node-gyp) and HS256 JWTs via `@nestjs/jwt`/`jsonwebtoken`; `jose` 6 was not
  used because it is ESM-only and incompatible with the CommonJS Jest setup.
  Refresh, activation and API-key secrets are 256-bit random values hashed with
  SHA-256 (they are not passwords).
- Non-members get `404`, members without permission get `403`.
- Signed manifest v1 format: ADR 0009. Rust verification uses `ed25519-dalek`
  2.x rather than the just-released 3.0 to stay on the widely reviewed API.
- Artifact objects are written once to random, never-reused keys; finalize
  hashes the copy rather than the writable staging object.

## Blockers

None. The web production build needs an environment where esbuild can remove
its temp files (see verification).

## Next tasks

1. M3: installation registration and credentials, the deterministic cohort
   function with TypeScript/Rust test vectors, baseline selection, manual
   rollouts (start, increase, pause, resume, cancel), channel withdrawal,
   update check/authorize endpoints issuing presigned download URLs, and
   concurrent rollout start protection.
2. Follow-ups: dashboard sign-in and management screens; password change and
   user disabling; `RedisRateLimiter` integration test; garbage collection of
   orphaned staging/artifact objects; moving large-artifact hashing to the
   worker.
