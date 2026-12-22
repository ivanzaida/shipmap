# AGENTS.md

Instructions for AI agents working in this repository.

## Start here

1. Read [HANDOVER.md](HANDOVER.md) for product intent and acceptance criteria.
2. Read [docs/implementation-status.md](docs/implementation-status.md) for the
   current milestone, completed work and blockers.
3. Read the relevant ADRs under [docs/adr](docs/adr) before changing
   architecture, storage, tenancy or signing behavior.
4. Inspect the existing code and conventions before editing. Do not assume a
   scaffold contains what the handover proposes.

## Current phase

All MVP milestones M0–M6 are complete: identity and tenancy, releases and
artifacts, the client protocol, manual and automatic rollouts with health
gates, the Rust SDK, updater (Windows MSI, macOS and Linux adapters, ADR 0013/0014) and CLI, update-attempt
telemetry with release metrics, the dashboard and operations docs
([docs/operations.md](docs/operations.md)). Rollout decisions live in the pure
`evaluateRollout` domain function and are applied only by `runDueRollouts`
under row locks; keep the lock order channel → release → rollout in every
path that changes rollouts. Attempt projection
lives in the pure `mergeAttempt` domain function; never count raw reports. Client-side trust rules are fixed
by ADR 0010: never let anything but `VerifiedArtifact` reach an installer. Every new resource
route must resolve its owning tenant through `AccessService` and be added to a
cross-tenant probe list in the `apps/api/src/m*.integration.test.ts` suites.
The signed manifest format is fixed by ADR 0009 and the cohort function by
HANDOVER §8; never edit the files in `docs/test-vectors/` to make an
implementation pass. Update selection lives in the pure `selectUpdate` domain
function; keep eligibility rules there, not in services. Signed channel heads
(ADR 0021) are signed only by publisher `freshness` keys, never by Shipmap and
never by release keys; the server's `freshness_mode` only narrows offers
(`enforce`), while clients take their policy from the application build, and
`docs/test-vectors/head-v1.json` is fixed like the manifest vectors. The dashboard's
`apps/web/src/auth/permissions.ts` only hides controls; never rely on it for
authorization, and keep it in step with the API's role permissions. Do not
start UI polish or speculative abstractions before a milestone calls for them.

Account email (ADR 0012) is optional and goes only through the
`email_messages` queue, written in the transaction of the change that causes
it and sent by the worker; never send mail from a request, never log bodies,
recipients or links, and keep one-time tokens after `#` in links. Alerts
are fanned out by the worker from outbox events (`fanOutAlerts`) to the
recipients `alertRecipients` returns; record new alertable changes as outbox
events with their actor instead of queuing alert email in a request.

Product analytics, session tracking, custom events and crash reporting are out
of scope; external crash tools integrate only through the SDK's local
`update_context`, signed outbound webhooks fed by the outbox, and the
incoming webhooks that can only pause a channel's rollout (ADR 0011) — never
by sending crash data to Shipmap. Only the minimal update lifecycle telemetry required for update
operation and rollout health gates remains (ADR 0006). Do not add generic
event-tracking APIs, arbitrary event properties or crash uploads.

Shipmap never participates in the build pipeline: external systems build and
platform-sign artifacts and hand them over ready. Do not add build execution,
CI orchestration, artifact compilation/modification, platform-binary signing or
build-system plugins to this repository; the CLI is an optional post-build
release-operations client, not a build tool (ADR 0007).

Work milestone by milestone in small, tested changes. Update `README.md`,
`docs/api/openapi.yaml`, migrations and `docs/implementation-status.md` as the
behavior changes.

## Repository map

- `apps/api` — NestJS HTTP API. It owns authorization and application
  invariants. Health/readiness lives here.
- `apps/worker` — background job runner. It may import shared application
  services but must not bypass invariants by writing release tables directly.
- `apps/web` — React + Vite + MUI + TanStack Query dashboard.
- `packages/contracts` — shared zod schemas and inferred API types.
- `packages/domain` — pure, framework-independent domain rules.
- `packages/database` — TypeORM entities, repositories and migrations.
- `crates/shipmap-sdk` — Rust client SDK; must stay UI-independent.
- `crates/shipmap-updater` — artifact download/verification and platform
  adapter interfaces.
- `crates/shipmap-cli` — optional post-build release-operations `shipmap` CLI;
  never a build tool or CI orchestrator.

## Commands to run before declaring work complete

```bash
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

`npm test` runs the database integration test only when `TEST_DATABASE_URL` is
set; the release/rollout suites also need `TEST_S3_*`, and the Rust end-to-end
suite additionally `TEST_RUST_E2E=1`; the Redis rate-limiter test needs
`TEST_REDIS_URL` and the SMTP suite `TEST_SMTP_URL` and `TEST_MAILPIT_URL`.
If native builds fail with access errors
on temporary files, point `TMP`/`TEMP` at `target/tmp`. For a real PostgreSQL database, run the migration suite against a scratch
database:

```bash
TEST_DATABASE_URL=postgresql://user:password@localhost:5432/shipmap_test npm test
```

Report actual command results and untested areas honestly. Never claim a
container-based or end-to-end path was verified if it was not run.

## Engineering rules

- Strict TypeScript; no `any`, no unchecked casts to silence the compiler, and
  no `@ts-ignore` without a reviewed reason.
- Idiomatic Rust; no `unsafe` (forbidden at workspace level) and no panics on
  runtime paths without an explicit invariant.
- Domain functions should be pure where possible. State changes use database
  transactions; invariants are enforced server-side and in DB constraints.
- Do not invent dependencies, APIs or cryptographic guarantees. Verify
  dependency documentation and use vetted crypto libraries; never implement
  cryptographic primitives.
- Do not add Kubernetes, microservices, ClickHouse or other complexity until
  measured load justifies it. Record any deviation from the handover in an ADR.
- Redis and BullMQ are scheduling infrastructure only; PostgreSQL remains the
  authoritative store.
- Published artifacts and releases are immutable. Retention and garbage
  collection are explicit operations, not silent overwrites.

## Security rules

- Scope every administrative read and write to a verified membership; never
  trust a client-supplied organization ID alone.
- Never log credentials, tokens, private keys or refresh secrets.
- Do not commit secrets. Local `.env` files are generated and git-ignored.
- Never weaken signature, digest or authorization checks to make a test pass.
- Security-sensitive paths require negative tests.
- Treat update telemetry as untrusted input; it must never drive security decisions.
- Keep tenant isolation tests as a gate for every new resource route.

## Tests

- Unit-test domain rules (cohort selection, state machines, compatibility)
  when they are introduced.
- Integration-test against real PostgreSQL and an S3-compatible endpoint; do
  not mock away persistence or object storage in integration suites.
- Add cross-language signing test vectors shared by TypeScript and Rust when
  signing is introduced (M2/M4).
- Update [docs/implementation-status.md](docs/implementation-status.md) after
  each milestone with completed work, in-progress items, blockers, decisions
  and next tasks.

## Local tooling

`.dsh-bundles/` holds local DeepSeek Harness integration bundles and is
git-ignored; it is tooling, not part of the Shipmap product. `design/` holds
the Pencil design source files.
