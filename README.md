# Shipmap

**Ship, track and control your application releases.**

Shipmap is a self-hostable, framework-agnostic release management and update
distribution platform for desktop applications. One deployment can own multiple
applications: publish signed releases, distribute them through channels,
roll them out by deterministic installation cohorts, revoke problematic
releases, and measure release adoption and update health.

Product analytics, session tracking, custom events and crash reporting are
deliberately out of scope; Shipmap keeps only the update lifecycle telemetry
needed to operate updates and rollout health gates (see
[ADR 0006](docs/adr/0006-update-only-telemetry.md)).

Shipmap is also never part of the build pipeline. An external system (for
example GitHub Actions) builds and platform-signs the installer and hands the
ready artifact to Shipmap, which verifies the handoff, stores it and manages
releases, channels and rollouts. Shipmap does not build, package or modify
artifacts or configure CI (see
[ADR 0007](docs/adr/0007-outside-build-pipeline.md)).

> **Status:** all MVP milestones (M0–M6) are implemented: the API (identity and
> tenancy, releases and artifacts, client protocol, manual and automatic
> rollouts with health gates, update telemetry and release metrics), the Rust
> SDK, updater (Windows MSI, macOS and Linux adapters) and CLI, the dashboard, and operations
> documentation. See [docs/operations.md](docs/operations.md) to run it. See [docs/implementation-status.md](docs/implementation-status.md)
> for what exists, what was verified, and what is next.

Product intent lives in [HANDOVER.md](HANDOVER.md); binding architecture
decisions are recorded under [docs/adr](docs/adr).

## Requirements

- Node.js 22.13 or newer and npm 10 or newer
- Docker with the Compose plugin (local dependencies: PostgreSQL, Redis, S3)
- A stable Rust toolchain (only for the `crates/` workspace)

## Quick start

To run Shipmap on a server, see [docs/deployment.md](docs/deployment.md): one
Docker Compose file with the API, worker, dashboard, PostgreSQL, storage and
Caddy for TLS. The steps below are for development.

```bash
npm ci
npm run setup          # creates .env with generated local secrets
docker compose up -d   # PostgreSQL, Redis and an S3-compatible endpoint
npm run db:migrate
npm run dev            # API, worker and web dashboard
```

Then open:

| URL                             | What                                                 |
| ------------------------------- | ---------------------------------------------------- |
| <http://localhost:5173>         | Web dashboard                                        |
| <http://localhost:3000/healthz> | API liveness                                         |
| <http://localhost:3000/readyz>  | API readiness (PostgreSQL, Redis and storage bucket) |
| <http://localhost:9000>         | Local S3-compatible endpoint (RustFS)                |
| <http://localhost:9001>         | RustFS web console                                   |

`npm run setup` refuses to overwrite an existing `.env`. The S3 endpoint is a
RustFS instance for local development only; production deployments should set
the `S3_*` variables to a real S3-compatible store (see
[ADR 0008](docs/adr/0008-local-s3-rustfs.md)). The RustFS console uses the
`S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` values generated in `.env`.

If the Docker daemon is not available, the unit tests and builds still run.
Integration tests run only when `TEST_DATABASE_URL` points at a reachable
PostgreSQL **scratch** database whose name contains `test`: the API suite drops
and recreates its `public` schema. For example:

```bash
docker compose exec postgres createdb -U shipmap shipmap_test
TEST_DATABASE_URL=postgresql://shipmap:<password from .env>@localhost:5432/shipmap_test \
TEST_S3_ENDPOINT=http://localhost:9000 TEST_S3_ACCESS_KEY_ID=<S3_ACCESS_KEY_ID> \
TEST_S3_SECRET_ACCESS_KEY=<S3_SECRET_ACCESS_KEY> TEST_S3_BUCKET=shipmap-test npm test
```

The release/artifact suite also needs the `TEST_S3_*` variables (it creates
the `shipmap-test` bucket if missing) and is skipped without them. Set
`TEST_REDIS_URL=redis://localhost:6379` to also test the production rate
limiter against real Redis. With both `TEST_DATABASE_URL` and `TEST_REDIS_URL`
the worker lifecycle suite starts the worker against real PostgreSQL and Redis,
cuts each connection through a local TCP proxy (the shared servers keep
running) and checks shutdown, including SIGTERM on the compiled worker. Set
`TEST_SMTP_URL=smtp://localhost:1025` and
`TEST_MAILPIT_URL=http://localhost:8025` to also send real mail to Mailpit.

## First sign-in

There is no self-registration. Create the first owner and organization once
per database (the password is read only from the environment):

```bash
npm run build -w @shipmap/api
SHIPMAP_BOOTSTRAP_PASSWORD='choose-a-long-password' npm run bootstrap:owner -w @shipmap/api -- \
  --email you@example.com --name "Your Name" --org-slug acme --org-name "Acme"
```

Any later run is refused. Then sign in through the API:

```bash
curl -s localhost:3000/v1/auth/login -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"choose-a-long-password"}'
```

Use the returned `accessToken` as `Authorization: Bearer …` on `/v1` routes and
exchange the single-use `refreshToken` at `POST /v1/auth/refresh`. Owners and
admins add members with `POST /v1/organizations/:orgId/members`; for an email
without an account Shipmap creates a pending account with a one-time
activation token that the new user redeems at `POST /v1/auth/activate` (or
under **Activate your account** on the dashboard's sign-in page) within 7
days. With email on (below) the token goes only to their mailbox, in an
invitation email whose link opens that page with the token filled in; with
email off the response contains it once (`activationToken`) to deliver out of
band. If it expires,
`POST /v1/organizations/:orgId/members/:userId/activation-token` issues a new
one and the old one stops working; this is refused while the pending account
also belongs to another organization. An account can only be added by a
further organization once its owner has proven the mailbox (ADR 0022: an
emailed activation or password reset, or an instance administrator's
`POST /v1/admin/users/:userId/verify-email`); otherwise the answer is 409
`account_unverified`. The full contract is in
[docs/api/openapi.yaml](docs/api/openapi.yaml). The dashboard's Settings tab
does the same and shows each activation token once.

Signed-in users change their password with `POST /v1/me/password` (current
password required, rate-limited) and sign out their other sessions with
`POST /v1/me/sessions/revoke-others`; in the dashboard, the account menu
(click your email) has Your account (`/-/account`: sessions, Sign out, Sign
out other sessions) and Change password…. A password change also signs out every other
session. `GET /v1/me/sessions` lists the caller's live sessions (created, last
used, expiry, the User-Agent sent at sign-in, which one is current; no IP is
stored) and
`DELETE /v1/me/sessions/:sessionId` signs one of them out.

Behind a reverse proxy set `TRUST_PROXY` (for example `loopback`, a CIDR
range or a hop count) so per-IP rate limits see real client addresses; see
[docs/operations.md](docs/operations.md).

## Instance administrators (ADR 0018)

An instance administrator manages the server's accounts, independent of
organization roles (which stay unchanged and grant nothing here). The
bootstrap owner above is the first one; on an installation bootstrapped
before this existed, grant it from the server (needs `DATABASE_URL`, not
reachable over HTTP):

```bash
npm run admin:grant -w @shipmap/api -- --email you@example.com
```

Administrators use `/v1/admin`: list and inspect accounts
(`GET /v1/admin/users`, `GET /v1/admin/users/:userId`), disable and enable
them (`POST …/disable`, `POST …/enable`), grant and revoke the flag
(`PUT` / `DELETE …/instance-admin`), issue a one-time password-reset token
when email is off (`POST …/password-reset`, shown once, valid 1 hour) and read
instance-level audit entries and the history of deleted organizations
(`GET /v1/admin/audit`). Disabling revokes every
session and pending token but keeps memberships and history; it is refused
for the only active owner of an organization (make someone else owner first)
and for the last active administrator. `GET /v1/me` reports
`user.instanceAdmin`. In the dashboard, administrators get an
Administration item in the sidebar (`/-/admin/users`) with the account list
and these actions; the instance audit log has no screen yet.

## Email (ADR 0012)

Email is optional and on only when `SMTP_URL` (`smtp://` with STARTTLS or
`smtps://`), `MAIL_FROM` and `PUBLIC_URL` (the dashboard origin links point
to) are set. Then Shipmap emails invitations, "you were added" notes, password
resets (**Forgot your password?** on the sign-in page, or
`POST /v1/auth/password-reset` and `/complete`) and "your password was changed"
notices. The API queues each message in PostgreSQL with the change that
causes it; the worker sends it (6 attempts over about 30 minutes) and then
erases the body.

Each member also chooses email **alerts** per application under Settings →
Notifications: rollouts paused (on by default for owners and admins),
completed, cancelled or started; releases revoked, withdrawn or published;
and, for owners and admins, API keys about to expire and outbound webhooks
that gave up (both on by default). The worker builds alerts from the outbox
events the API and scheduler already write, skips the member who caused an
event, and checks each recipient's role again when it queues the email.
**Send a test email** checks the setup. Alert links open dashboard addresses
such as `/<org>/<app>/channels/<channel>`. Links carry one-time tokens after `#`, so they never reach a
server log. Locally, `docker compose up -d mailpit` catches everything at
<http://localhost:8025>; the `.env.example` defaults point there. With email
off, activation tokens are delivered by hand and a forgotten password cannot
be reset.

## Publishing a release (M2)

An external build pipeline hands a finished, platform-signed artifact to
Shipmap; Shipmap never builds anything (ADR 0007). With a CI API key
(`Authorization: Bearer shm_…`, scopes `releases.write`/`releases.publish`):

1. `POST /v1/applications/:appId/releases` with
   `{ "version": "1.4.0", "notes": "…" }` creates a draft. The optional notes
   say what changed; every installation that is offered the release gets them
   ([ADR 0025](docs/adr/0025-release-notes-in-offers.md)). They can be edited
   until the release is published; `expectedNotesSha256` in the `PATCH` keeps
   an edit from overwriting notes that someone else saved meanwhile.
2. `POST /v1/releases/:releaseId/artifacts/uploads` declares
   `{platform, arch, packageType, size, sha256}` and returns a presigned `PUT`
   URL; upload the file there, then `POST /v1/artifacts/:artifactId/finalize`.
   Finalize checks the size and answers `202` with status `verifying`; the
   worker then copies the upload, recomputes size and SHA-256 itself and marks
   the artifact `finalized` or `rejected` with a `failureReason`. Poll
   `GET /v1/releases/:releaseId` for the result
   ([ADR 0015](docs/adr/0015-artifact-verification-in-worker.md)); the worker
   must be running for artifacts to finalize.
3. Publisher tooling builds the canonical manifest v1 and signs it with a
   private Ed25519 key whose public half an owner/admin registered at
   `POST /v1/applications/:appId/signing-keys` (format, key IDs and test
   vectors: [ADR 0009](docs/adr/0009-signed-manifest-v1.md)).
4. `POST /v1/releases/:releaseId/publish` with `{manifest, signature, keyId}`;
   then `POST /v1/channels/:channelId/releases` with `{releaseId}` to promote.
5. `POST /v1/releases/:releaseId/revoke` with `{reason}` revokes globally.

Published releases and finalized artifacts are immutable, enforced by the
API and by database triggers.

## Metadata freshness: signed channel heads (ADR 0021)

Manifest signatures prove a release is authentic, not that the server may
offer it now. Builds can opt in to signed, expiring **channel heads**
(`shipmap.head.v1`, test vectors in `docs/test-vectors/head-v1.json`): one
document per channel, signed by the publisher's separate **freshness** key,
that lists the releases permitted in that channel by manifest digest, carries
a monotonic `sequence` and expires (at most 90 days; the CLI defaults to 14).

- Register the freshness public key with `"purpose": "freshness"` at
  `POST /v1/applications/:appId/signing-keys` (Settings → Signing keys).
  Release keys never verify heads and freshness keys never sign manifests.
- Sign heads with the CLI (`shipmap head sign --first-head`, then
  `shipmap head refresh` from a CI cron at least weekly, with a shared
  `--state` file). Shipmap only verifies and stores them:
  `PUT /v1/applications/:appId/channels/:slug/head`; `GET …/head`,
  `GET …/heads` and `GET …/head-draft` read them.
- Once a channel has a head, every update-check answer carries it as `head`.
- Per application, `freshnessMode` (`PATCH /v1/applications/:appId`) is
  `off`, `monitor` or `enforce`; only `enforce` changes what the server
  offers: then only releases the current head lists.
- Builds decide their own policy: `ShipmapConfig::freshness`
  (`FreshnessPolicy::Off` by default, `Monitor`, `Enforce`),
  `freshness_keys` and a pinned `channel`. Under `Enforce` a missing,
  expired, older or invalid head, or an offer outside it, gives
  `UpdateCheck::MetadataStale { reason }`; `freshness_status()` reports the
  last result for the application's own UI.
- The worker sends the `channel_head.expiring` alert and webhook 3 days
  before and on expiry; promotions, withdrawals and revocations send
  `channel_head.refresh_needed` so CI can re-sign. Runbooks:
  [docs/operations.md](docs/operations.md).

## Rolling out and serving updates (M3)

- `POST /v1/channels/:channelId/rollouts` with `{releaseId, percentageBps}`
  starts a manual rollout (one active rollout per channel). Raise it with
  `POST /v1/rollouts/:id/advance`; `pause`, `resume` and `cancel` are separate
  actions. At `10000` bps the rollout completes and the release becomes the
  channel baseline. `POST /v1/channels/:channelId/releases/:releaseId/withdraw`
  stops distribution in one channel without revoking the release.
- Desktop clients register with the public application id at
  `POST /v1/client/installations` and keep the one-time `smi_…` credential.
  `POST /v1/client/updates/check` returns a signed manifest, artifact digest
  and short-lived download URL (or an explicit no-update status); call
  `POST /v1/client/updates/authorize` right before installing. Clients must
  verify the manifest with a pinned key and the artifact's SHA-256 before
  installing anything.
- Private channels can take new installations directly with an enrollment
  token (ADR 0016): an owner or admin creates one with
  `POST /v1/channels/:channelId/enrollment-tokens` (`name`, optional
  `expiresInDays` and `maxUses`; the `sme_…` token is shown once), lists them
  with `GET /v1/applications/:appId/enrollment-tokens` and revokes them with
  `POST /v1/enrollment-tokens/:id/revoke`. The SDK sends it at registration
  from `ShipmapConfig::enrollment_token`. Registration is also capped per
  application per day (`REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY`); a
  refused client gets 429 with `Retry-After` and the SDK backs off
  (`SdkError::RegistrationDeferred`) without affecting startup.

## Automatic rollouts (M6)

Start a staged rollout with a policy instead of a fixed percentage:

```json
POST /v1/channels/:channelId/rollouts
{
  "releaseId": "<id>",
  "policy": {
    "stages": [
      { "targetBps": 500, "minimumDurationSeconds": 7200 },
      { "targetBps": 3000, "minimumDurationSeconds": 21600 },
      { "targetBps": 10000, "minimumDurationSeconds": 0 }
    ],
    "healthGates": {
      "windowSeconds": 7200,
      "minimumCompletedAttempts": 100,
      "maxFailureRateBps": 500,
      "onInsufficientData": "hold",
      "onThresholdExceeded": "pause"
    }
  },
  "startsAt": "2026-12-16T09:00:00Z"
}
```

The worker advances one stage at a time once the stage's minimum duration has
passed and its health gate passes, holds when data is insufficient or stale,
and pauses when the failure rate exceeds the threshold. Every decision is in
`GET /v1/rollouts/:id/decisions` and on the dashboard's Channels tab, where
rollouts can be paused, resumed and cancelled. Omit `healthGates` for a
time-only rollout.

The plan of a scheduled, running or paused staged rollout can be changed
without cancelling it (ADR 0020), by anyone who may start rollouts (in the
dashboard: Edit policy on the rollout card):
`PATCH /v1/rollouts/:id/policy` with the stages from the current one on, the
`healthGates` (omitted removes them), an optional `reason`, and the
`expectedPolicyVersion` and `expectedStage` that were loaded (each rollout
returns `policyVersion` and `currentStage`). Passed stages are kept; once the
rollout runs, the current share is fixed but its duration (counted from when
the stage began) may change. A stale version or stage answers 409
`rollout_changed`, so two people never overwrite each other's edit; invalid
plans answer 400 with a `code` per field. The edit does not move the rollout;
the scheduler applies the new plan at its next check. Each edit is an
`edited` decision and a `rollout.policy_changed` audit entry, with no webhook
or alert.

## Dashboard and metrics (M5)

`npm run dev` serves the dashboard at <http://localhost:5173>; sign in with a
Shipmap account (see "First sign-in"). It shows version adoption and update
health with their denominators, releases, channel baselines and rollout
eligibility, installations and the audit log.

The dashboard follows the Pencil design in `design/design.pen`: a dark
sidebar with the organization and application switchers, an Applications page
(list, new application with a suggested slug, a first-release checklist on the
new application's Overview), and per-application Overview, Releases, Channels,
Installations, Audit log and Settings (tabs General, Channels, Members, API
keys, Signing keys, Integrations). It covers day-to-day release operations,
with controls shown according to the signed-in role (the API remains the
authority):

- **Settings:** application name, registration and update-reporting switches,
  default channel; channels and their visibility; members, roles and
  activation tokens; CI API keys (secret shown once) and signing public keys,
  each with revocation; incoming webhooks (event, channel, optional body
  signature; the full URL shown once, rotate, disable) and Events (URLs and
  subscribed events, secret shown once, delivery history and a test event),
  both for owners and admins, plus the SDK snippet for tagging crash reports.
  New applications and organizations are created from the sidebar switchers
  and the Applications page.
- **Releases:** global revocation with a required reason and the version typed
  to confirm. Releases themselves are still created and signed by the CLI.
- **Overview:** version adoption with the revoked and rolling-out tags,
  platforms and channels, update health with a release or rollout scope, a
  small-sample hint and a banner when update reporting is off.
- **Channels:** start a rollout (fixed percentage, or a staged policy built in
  a stage editor with its health gate and an optional start time), advance it
  manually (a reason is required for
  policies, as it bypasses health gates), pause, resume, cancel, and withdraw
  the baseline release from the channel.
- **Audit and installations:** exact-match filters (`action`, `actorType`,
  `actorId`, `resourceType`, `resourceId`; `platform`, `channelId`, `version`).
  The audit API also filters by `applicationId` and a time range (`from`
  inclusive, `to` exclusive, ISO 8601); every entry carries its
  `applicationId` (null for organization-level changes).

The SDK reports only the built-in update lifecycle (download, verification,
install, next-launch outcome) to `POST /v1/client/update-attempts`; set
`report_update_attempts = false` in `ShipmapConfig` to honor a user opt-out,
or turn reporting off per application with
`PATCH /v1/applications/:appId {"updateReportingEnabled": false}`. The worker
deletes raw reports after `TELEMETRY_RAW_RETENTION_DAYS` (90) and attempts
after `UPDATE_ATTEMPT_RETENTION_DAYS` (365).

The server records its own offers, one row per installation and release
(ADR 0016), and `GET /v1/applications/:appId/metrics/funnel` returns the
offer → install funnel: installations offered a release in the window and how
many of exactly those started, installed or only failed it. Owners and admins
manage enrollment tokens on Settings · Channels; the dashboard does not show
the funnel yet.

## Crash-reporting tools (ADR 0011)

Shipmap does not collect crashes. It helps the crash tool you already run:

- **Tag crash reports:** `ShipmapClient::update_context()` returns synchronously,
  without a network call or an async runtime, the application and installation IDs, running version,
  configured channel and the release and rollout that installed it. Attach
  them as tags in your crash tool. The installation credential is never part
  of it.
- **Learn about releases (Events):** register outbound webhooks per application with
  `POST /v1/applications/:appId/webhooks` (owner or admin). Events:
  `release.published|revoked|withdrawn` and
  `rollout.started|scheduled|advanced|paused|resumed|completed|cancelled|revoked`.
  Each delivery is signed with `Shipmap-Signature: t=<unix>,v1=<hex
HMAC-SHA256(secret, "<t>.<body>")>`; verify it and reject timestamps older
  than five minutes. The secret is shown once; rotate it with
  `POST /v1/webhooks/:id/rotate-secret`. Failed deliveries are retried 8 times over
  about 22 hours; see `GET /v1/webhooks/:id/deliveries` and send a test with
  `POST /v1/webhooks/:id/ping`.
- **Stop expansion on a crash spike (Incoming webhooks):** incoming webhooks
  are typed by event, not by provider. Create one with
  `POST /v1/applications/:appId/incoming-webhooks` and
  `{"name", "eventType": "crash_spike", "channelId", "signature"?: {"header", "secret"}}`
  (owner or admin), then paste the returned URL (`/v1/hooks/in/whin_…`, shown
  once) into the crash tool's alert. The tool decides when crashes crossed its
  own threshold; a call pauses that channel's running rollout and can do
  nothing else, and the body is never stored. With `signature` set, calls must
  carry the hex HMAC-SHA256 of the body in that header (for Sentry:
  `Sentry-Hook-Signature` with the integration's client secret). Pausing stops
  expansion; installations already eligible can still get the release, so a
  person cancels the rollout or revokes the release to stop it. Reverse
  proxies should not log `/v1/hooks/in/` paths: the URL is the credential.

Webhooks go only to public `https` URLs unless the instance sets
`WEBHOOK_ALLOW_PRIVATE_TARGETS=true` or `WEBHOOK_ALLOW_INSECURE_HTTP=true`
(both the API and the worker read them).

## Storage and telemetry limits

- `npm run storage:gc -w @shipmap/api` reports objects in the artifact bucket
  that no artifact row needs (abandoned uploads, stale staging copies, objects
  of rows that are gone); add `-- --apply` to delete them. See
  [docs/operations.md](docs/operations.md#reclaim-orphaned-storage).
- Channels, applications and organizations can be deleted (ADR 0019):
  immediately and for good, by owners and admins (organizations: owners only),
  with the slug echoed as `?confirm=<slug>`. An application's objects are
  removed from the bucket after its rows; the audit log is kept. In the
  dashboard: Settings · General · Danger zone, and Delete channel… in the
  channel row menu on Settings · Channels. See
  [docs/operations.md](docs/operations.md#deleting-a-channel-application-or-organization-adr-0019).
- Update reports are capped per application at
  `UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY` (default 500000 per 24 hours)
  in addition to the per-installation rate limit.
- New installations are capped per application at
  `REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY` (default 50000 per 24 hours)
  in addition to the per-IP registration rate limit (ADR 0016).
- Account-token redemption (activation, password-reset completion) shares
  `LOGIN_RATE_LIMIT_ATTEMPTS` × 10 per client address and window. With email
  on, adding or re-inviting members is refused with 429 once an organization
  has queued `INVITATION_EMAIL_RATE_LIMIT_PER_HOUR` invitation emails in an
  hour (default 50), or an address has had 5. `POST /v1/webhooks/:id/ping` is
  limited to `WEBHOOK_PING_RATE_LIMIT_PER_HOUR` per webhook (default 20).

## Root commands

| Command                                        | Purpose                                                           |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `npm run setup`                                | Create `.env` from `.env.example` with generated local secrets    |
| `npm run build`                                | Build packages and all apps                                       |
| `npm run typecheck`                            | Strict TypeScript check across every workspace                    |
| `npm run lint`                                 | ESLint across the repository                                      |
| `npm run format` / `npm run format:check`      | Prettier write / verify                                           |
| `npm test`                                     | Unit tests plus integration tests when `TEST_DATABASE_URL` is set |
| `npm run dev`                                  | Run API, worker and web in watch mode                             |
| `npm run db:migrate` / `db:revert` / `db:show` | Migration operations                                              |
| `npm run rust:fmt` / `rust:lint` / `rust:test` | Rust formatting, Clippy and tests                                 |

## Repository layout

```text
apps/
  api/                  # NestJS HTTP API: auth, tenancy, apps, API keys, audit, releases
  worker/               # background job runner (connection scaffold in M0)
  web/                  # React, Vite, MUI, TanStack Query dashboard
packages/
  contracts/            # shared zod schemas and inferred types
  domain/               # framework-independent rules: roles, versions, manifests
  database/             # TypeORM data source, entities and migrations
crates/
  shipmap-sdk/          # client SDK scaffold (M4)
  shipmap-updater/      # updater scaffold (M4)
  shipmap-cli/          # optional post-build release-operations CLI scaffold (M4)
docs/
  adr/                  # architecture decision records
  api/openapi.yaml      # API contract, extended with each endpoint
  test-vectors/         # cross-language signing test vectors (ADR 0009)
  implementation-status.md
  threat-model.md
scripts/                # repository tooling
```

The API owns authorization and domain invariants. PostgreSQL is the source of
truth; Redis and the queue are scheduling infrastructure only. The Rust SDK is
UI-independent and never installs unverified bytes.

## Rust workspace

```bash
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

- `shipmap-sdk` — embed in the desktop application (`cargo add shipmap-sdk`,
  from v0.1.2 on crates.io under the MIT license): `ShipmapClient::initialize`
  (no network), `check_for_update`, `download` (authorize + verified download),
  `begin_install`; see `crates/shipmap-sdk/examples/integration.rs`, and
  [`examples/demo-app`](examples/demo-app) for a small windowed app to try
  updates with on Windows and macOS. The API
  is synchronous (blocking with timeouts): call it from a background thread,
  or from `spawn_blocking` in an async application — never directly inside an
  async task. No async runtime is required. Pin the publisher's public key in
  the application; never take keys from the server. The installation
  credential is kept in `shipmap-state.json` in the data directory. With the
  opt-in feature `os-credential-store` it goes to Windows Credential Manager,
  the macOS Keychain or the Linux Secret Service instead, and an existing file
  credential moves there on first use. If the store fails, the credential
  stays in the file. `ShipmapClient::credential_storage()` reports where it
  is, so the host can log a fallback (ADR 0017). Set `channel` to the channel
  the build is meant for instead of leaving it to the server's default; with
  `FreshnessPolicy::Monitor` or `Enforce` and pinned `freshness_keys` it is
  required, and offers are then bound to it by the signed channel head
  (ADR 0021). API responses larger than `max_response_size` (default 1 MiB)
  are refused without being read further. `UpdateOffer::notes()` returns the
  offered release's notes. `published_at()` gives its UTC date and `history()`
  includes skipped versions, newest first. All three are unsigned display data
  (ADR 0025). Check `history_truncated()` for omitted older entries.
- `shipmap-updater` — offer verification, bounded verified downloads and the
  installer adapters: Windows MSI (ADR 0010), and on macOS a signed `.app`
  bundle in a `zip` or `app-tar-gz` (replaced after the application exits,
  only if its code signature matches the installed bundle) or a signed `pkg`
  opened in Installer (ADR 0013), and on Linux an AppImage or a `tar-gz`
  directory tree (replaced after the application exits) or a `deb` / `rpm`
  installed by apt-get / dnf through `pkexec`, which asks the user to
  authenticate (ADR 0014). Linux packages have no platform signature check;
  the Shipmap manifest signature and SHA-256 are the only check.
- `shipmap` CLI — post-build release operations for an external pipeline:

```bash
shipmap key generate --out release.key          # keep release.key secret
export SHIPMAP_ENDPOINT=https://updates.example.com SHIPMAP_API_KEY=shm_...
shipmap release create --app <appId> --version 1.4.0 --notes-file CHANGES.md
shipmap artifact upload --release <id> --platform windows --arch x86_64 --type msi dist/app.msi
shipmap release publish --release <id> --app <appId> --version 1.4.0 \
  --signing-key release.key --artifact windows/x86_64/msi=dist/app.msi
shipmap rollout start --channel <channelId> --release <id> --percentage 1000
# Signed channel heads (ADR 0021), with a separate freshness key:
shipmap key generate --out freshness.key        # register with purpose "freshness"
shipmap head sign --app <appId> --channel stable --key freshness.key --release-key <release public key> \
  --state heads.json --first-head
shipmap head refresh --app <appId> --channel stable --key freshness.key \
  --release-key <release public key> --expires-in 14d --refresh-interval 7d --state heads.json   # CI cron
shipmap head refresh … --add <releaseId>        # after promoting a release to the channel
shipmap head show --app <appId> --channel stable
```

`head sign` and `head refresh` never sign what the server reports: they
fetch every listed manifest, verify it with the given release public key and
recompute its digest, and take the sequence from the current head verified
with the freshness key. The signer state (`--state`, `SHIPMAP_HEAD_STATE`)
records the last head each job stored; a server showing an older,
different or missing head is refused (exit 3), so a compromised server
cannot make the job sign an old set again. `refresh` drops releases the
server no longer permits and adds only those named with `--add` (or all with
`--allow-changes`). `release publish … --sign-head --channel stable
--freshness-key freshness.key --head-state heads.json` publishes, promotes
and adds that release to the channel's head in one step (`--first-head` for
a channel's first). Owners and admins can reset a jammed head sequence with
`POST …/channels/:slug/head/reset-sequence?confirm=<slug>`.

`release publish` signs digests computed from the local files. Add `--json` for
machine-readable output; exit codes are 0 success, 2 usage, 3 rejected by
Shipmap, 4 server/network, 5 local file or key error.

The server verifies uploads in the worker (ADR 0015). `artifact upload` waits
until its artifact is verified, and `release publish` waits until no artifact
of the release is still verifying: they poll every `--poll-interval` seconds
(default 2) for at most `--verify-timeout` seconds (default 900). A rejected
artifact exits 3 with the reason as `code` (`digest_mismatch`,
`size_mismatch`, `upload_missing`); verification that does not finish in time
exits 4, and running the command again keeps waiting. `artifact upload
--no-wait` returns as soon as verification is requested.

The end-to-end suites (CLI publishes, SDK updates 1.0.0 → 2.0.0, tampered
storage is rejected; CLI-signed channel heads with an enforcing SDK) run with
`TEST_RUST_E2E=1` in addition to the database and S3 test variables. CI runs
them in its own "Rust end-to-end" job; locally:

```bash
cargo build -p shipmap-cli -p shipmap-sdk --bin shipmap --example e2e_update
TEST_RUST_E2E=1 npm test -w @shipmap/api -- m4.e2e m21.e2e   # with TEST_DATABASE_URL and TEST_S3_*
```

CI (`.github/workflows/ci.yml`) runs only when a tag is pushed or when started
by hand from the Actions tab (Run workflow); pushes to branches and pull
requests do not run it, so run the checks above locally before pushing.

## Releasing Shipmap

Set the version in `Cargo.toml`, under `[workspace.package]` and for
`shipmap-updater` under `[workspace.dependencies]`, let `cargo check` update
`Cargo.lock` here and in `examples/demo-app`, commit and push, then push an
annotated tag:

```bash
git tag -a v0.2.0 -m "Shipmap 0.2.0" -m "What this release is about."
git push origin v0.2.0
```

A `v*` tag runs every CI job, publishes the Docker images
([docs/deployment.md](docs/deployment.md#images)) and the Rust SDK on crates.io
([ADR 0023](docs/adr/0023-sdk-on-crates-io.md), with the repository secret
`CARGO_REGISTRY_TOKEN`), and then creates the release page. Its notes are the
tag's text below the first line (optional), the images, the SDK, and the commits
since the previous release; `bash scripts/release-notes.sh
v0.2.0` prints them beforehand from the local tag. A tag with a suffix, such as
`v0.2.0-rc.1`, becomes a pre-release. A page that already exists is never
changed: edit it on GitHub.

## License

Copyright (C) 2026 Ivan Zaida

- **Rust SDK, updater and demo app** (`crates/shipmap-sdk`,
  `crates/shipmap-updater`, `examples/demo-app`):
  [MIT](crates/shipmap-sdk/LICENSE), so an application under any license can
  embed or copy them.
- **Everything else** (server, worker, dashboard, CLI, deployment files):
  [GNU Affero General Public License, version 3 only](LICENSE). You may run,
  study, change and share it. Copies you pass on stay under the same license
  with their source, and if you let others use a changed version over
  a network, you must offer them the source of that version.

The reasons are in [ADR 0024](docs/adr/0024-licensing.md).

## Documentation

- [HANDOVER.md](HANDOVER.md) — product and engineering specification
- [AGENTS.md](AGENTS.md) — instructions for AI agents working here
- [docs/implementation-status.md](docs/implementation-status.md) — current state
- [docs/adr](docs/adr) — architecture decision records
- [docs/api/openapi.yaml](docs/api/openapi.yaml) — HTTP contract
- [docs/threat-model.md](docs/threat-model.md) — assets, boundaries and threats
- [docs/deployment.md](docs/deployment.md) — single-host Docker Compose deployment
- [docs/operations.md](docs/operations.md) — deployment, monitoring, runbooks, backup/restore
