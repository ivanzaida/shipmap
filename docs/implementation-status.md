# Implementation status

Last updated: 2026-12-15

## Current milestone

**M0 — Foundation: complete.**

M1 (identity, organizations, memberships and applications) is the next
milestone and has not been started.

## Completed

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
- Docker Compose local dependencies: PostgreSQL 17, Redis 7 and an
  S3-compatible LocalStack S3 endpoint with a bucket-creation init hook.
  `npm run setup` generates a git-ignored `.env` with local secrets.
- GitHub Actions CI workflow for Node checks/tests/build, Rust checks, and
  Compose configuration validation.
- `README.md`, `AGENTS.md`, `HANDOVER.md`, ADRs, API contract skeleton and an
  initial threat model.

## Product scope corrections recorded

- **ADR 0005:** MinIO no longer publishes publicly pullable official images, so
  local development uses LocalStack's S3 API as the S3-compatible endpoint.
  Application code still uses only the standard S3 API; no LocalStack-specific
  API is used.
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

## Verification performed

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

- The Docker daemon was not available in the development environment, so the
  Compose containers (PostgreSQL, Redis, LocalStack) were not pulled or
  started, and the full API/worker runtime against real Redis and S3 was not
  exercised. Only `docker compose config` was validated.
- The GitHub Actions workflow has not been executed on GitHub. Its Node job
  includes a PostgreSQL service and runs the database integration tests.
- The API/worker were not started as long-running processes against real
  dependencies; readiness failure modes are covered by unit/controller tests
  and the worker's connection lifecycle is not integration-tested.
- The web dashboard has been typechecked and built but not viewed in a
  browser; it currently shows only the API readiness panel.
- No signing, artifact upload, release, rollout or telemetry endpoints exist
  yet; these are M2–M6 work.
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
- LocalStack S3 emulator for local development: ADR 0005.
- Update-only telemetry; no product analytics, custom events or crash
  reporting: ADR 0006.
- Shipmap never participates in the build pipeline: ADR 0007.
- Dependency choices: TypeScript 5.9 with ts-jest/Jest 29 (ts-jest does not yet
  support TypeScript 6/7), NestJS 11, ESLint 10, React 19, Vite 7, MUI 7,
  TanStack Query 5, Zod 4, TypeORM 0.3, clap 4. Version ranges are pinned in
  `package-lock.json` and `Cargo.lock`.

## Blockers

None for M0. Runtime verification of the Compose services requires an
environment with a reachable Docker daemon.

## Next tasks (M1)

1. Password authentication with Argon2id, short-lived access JWTs and rotated,
   hashed refresh tokens; logout and session invalidation.
2. Organization, membership and permission model; Owner/Admin/Publisher/
   Analyst/Viewer capability checks; last-owner and privilege-escalation guards.
3. Application and channel CRUD, scoped CI API keys (hashed, expiring,
   revocable, shown once), audit logging and request IDs.
4. One-time initial-owner bootstrap command that is disabled after use.
5. Tenant-isolation negative tests and token-lifecycle tests.
