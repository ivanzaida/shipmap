# Shipmap operations

This is the operator guide for a self-hosted Shipmap deployment: what runs,
how to deploy and upgrade it, what to monitor, and how to recover. Product
intent is in [HANDOVER.md](../HANDOVER.md); security assumptions are in the
[threat model](threat-model.md).

## Components

| Component              | Role                                                                                                                                      | State                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| API (`apps/api`)       | All HTTP routes: administration, release intake, client protocol, metrics. Owns authorization.                                            | Stateless                           |
| Worker (`apps/worker`) | Evaluates due automatic rollouts every `SCHEDULER_INTERVAL_SECONDS`; purges expired update telemetry; delivers webhooks and queued email. | Stateless (all state in PostgreSQL) |
| Dashboard (`apps/web`) | Static single-page app served behind the same origin as `/v1`.                                                                            | Stateless                           |
| PostgreSQL             | Authoritative store for everything except artifact bytes.                                                                                 | **Back up**                         |
| S3-compatible storage  | Immutable artifact objects (`artifacts/…`) and short-lived staging uploads (`staging/…`).                                                 | **Back up** `artifacts/`            |
| Redis                  | Login, token, invitation, ping, registration and report rate limits only. Losing it resets counters; nothing else depends on it.          | Disposable                          |
| SMTP server (optional) | Delivers account email (ADR 0012) when `SMTP_URL`, `MAIL_FROM` and `PUBLIC_URL` are set.                                                  | External                            |

Several API and worker instances may run at once. Workers coordinate through
row locks (`FOR UPDATE SKIP LOCKED`), never through Redis.

## Deploy and upgrade

A complete single-host example (images, Compose file, Caddy with TLS) is in
[deployment.md](deployment.md).

1. Build images or artifacts from a tagged commit (`npm ci`, `npm run build`).
2. Run migrations **once**, as a separate job, before starting new API and
   worker versions: `npm run migration:run:prod -w @shipmap/database` with
   `DATABASE_URL` set. Migrations are transactional; a failure leaves the
   previous schema.
3. Start API and worker instances. Both validate their environment at startup
   and refuse to start on invalid or placeholder values (for example
   `JWT_ACCESS_SECRET`).
4. Readiness: `GET /readyz` returns 200 only when PostgreSQL, Redis and the
   artifact bucket are reachable. Use `GET /healthz` for liveness.
5. First install only: create the initial owner with
   `SHIPMAP_BOOTSTRAP_PASSWORD=… npm run bootstrap:owner -w @shipmap/api -- …`.
   It works once per database and makes that owner the first instance
   administrator (ADR 0018).
6. Upgrading an installation bootstrapped before ADR 0018: after the
   migration, nobody is an instance administrator. Make one from the server:
   `npm run admin:grant -w @shipmap/api -- --email <email>` (an existing,
   active account; needs `DATABASE_URL`; idempotent; audited as a system
   action). Further administrators are best granted by an existing one with
   `PUT /v1/admin/users/:userId/instance-admin`.
7. Upgrading from 0.1.2 or earlier: from then on every installation that is
   offered a release gets its notes (ADR 0025), also those written before the
   upgrade. The notes of a published release cannot be changed. Look through
   them first (`GET /v1/applications/:appId/releases`). If they say something
   internal, publish a newer release and complete its rollout in the same
   channels before you upgrade, so that the old one is no longer offered.

Production requirements: TLS in front of the API and dashboard, `TRUST_PROXY`
set to the proxy in front of the API so it sees real client IPs (rate limits
are per IP; for one proxy on the same host `TRUST_PROXY=loopback`, for a proxy
network a CIDR range such as `10.0.0.0/8`, or the hop count; `true` is
refused because clients could then choose their own address),
the dashboard host serving `index.html` for `/forgot-password`,
`/reset-password` and `/activate` (single-page-app fallback; email links open
them), `CORS_ORIGINS` limited to the dashboard origin, `S3_PUBLIC_ENDPOINT` set when
clients reach storage at a different address, and a bucket that does not allow
public listing or anonymous writes (all access is through presigned URLs).

## Configuration reference

See [`.env.example`](../.env.example). Secrets (`POSTGRES_PASSWORD`,
`S3_SECRET_ACCESS_KEY`, `JWT_ACCESS_SECRET`) must come from a secret store,
never from committed files. Telemetry retention is set on the worker with
`TELEMETRY_RAW_RETENTION_DAYS` (default 90) and
`UPDATE_ATTEMPT_RETENTION_DAYS` (default 365). The API caps valid update
reports per application with `UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY`
(default 500000 per 24 hours); raise it for very large fleets.
New installations are capped per application with
`REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY` (default 50000 per 24 hours,
ADR 0016); when it is used up, registration answers 429
`registration_quota_exceeded` with `Retry-After`, existing installations keep
updating and the SDK retries later. Raise it before a launch or a mass
deployment that installs more than that in a day. The worker deletes offer
records (`update_offers`) with the same `UPDATE_ATTEMPT_RETENTION_DAYS` as
update attempts. Outbound
webhooks (ADR 0011) are delivered by the worker every
`WEBHOOK_DELIVERY_INTERVAL_SECONDS` (10); finished deliveries are kept
`WEBHOOK_DELIVERY_RETENTION_DAYS` (30). `WEBHOOK_ALLOW_PRIVATE_TARGETS` and
`WEBHOOK_ALLOW_INSECURE_HTTP` must have the same value for the API and the
worker; keep both `false` unless receivers live inside your network.

The worker verifies uploaded artifacts (ADR 0015) and therefore needs the same
`S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`,
`S3_SECRET_ACCESS_KEY` and `S3_FORCE_PATH_STYLE` as the API (required; it
reads and copies objects but never issues URLs). It picks up finalize
requests every `ARTIFACT_VERIFICATION_INTERVAL_SECONDS` (2); a claim lapses
after `ARTIFACT_VERIFICATION_LEASE_SECONDS` (120) without renewal and is
renewed while hashing, and a storage error is retried after
`ARTIFACT_VERIFICATION_RETRY_SECONDS` (30). Without a running worker,
artifacts stay `verifying` and releases cannot be published. To watch the
backlog, alert on rows from `SELECT count(*), min(verification_requested_at)
FROM artifacts WHERE status = 'verifying' AND verification_requested_at <
now() - interval '15 minutes'` and on worker log lines `Artifact … failed`.

Email (ADR 0012) is on only when `SMTP_URL`, `MAIL_FROM` and `PUBLIC_URL` are
set on the API (it queues account email) and on the worker (it sends, and
queues alerts with links to `PUBLIC_URL`); set all three on both. `SMTP_URL` is `smtp://user:pass@host:587`
(STARTTLS required) or `smtps://…:465`; put the password in the secret store
like the others. `SMTP_ALLOW_INSECURE=true` allows plain SMTP for a local
catcher such as Mailpit and must stay `false` in production. The worker sends
every `EMAIL_DELIVERY_INTERVAL_SECONDS` (10) and keeps metadata of sent or
failed email `EMAIL_RETENTION_DAYS` (30); bodies are erased right after the
last attempt. Every `ALERTS_INTERVAL_SECONDS` (15) the worker turns new outbox
events, expiring API keys and webhooks that gave up into alert emails for the
members who chose them (Settings → Notifications). With email off it marks
them handled, so turning email on later sends nothing about the past. The
dashboard serves addresses such as `/<org>/<app>/settings/notifications`
from alert links, so the reverse proxy must answer unknown paths with
`index.html` (SPA fallback).

## Monitoring

| Signal                    | How to observe                                                                                                                                                                        | Act when                                                    |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Scheduler lag             | `SELECT count(*), min(next_evaluation_at) FROM rollouts WHERE status IN ('scheduled','running') AND next_evaluation_at < now() - interval '5 minutes'`                                | Any rows: the worker is down or failing                     |
| Held / paused rollouts    | Dashboard → Channels (alerts); `rollout_decisions` with `decision IN ('held','paused')`                                                                                               | A health-gate pause needs a human decision                  |
| Rollout evaluation errors | Worker log lines `Rollout evaluation failed`                                                                                                                                          | Repeated failures                                           |
| Update-report rejections  | API responses with `rejected` entries or HTTP 400/429 on `/v1/client/update-attempts`                                                                                                 | Sudden increase (bad SDK release or abuse)                  |
| Report quota reached      | HTTP 429 `report_quota_exceeded` on `/v1/client/update-attempts`                                                                                                                      | Abuse, or the quota is too low for the fleet                |
| Webhook backlog           | `SELECT count(*) FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at < now() - interval '5 minutes'` and worker log lines `Webhooks …`                               | Rows piling up: worker down or receivers failing            |
| Failed webhooks           | `GET /v1/webhooks/:id/deliveries` (status `failed`, `lastError` such as `EBLOCKED`, `ETIMEDOUT`, `HTTP 500`)                                                                          | A receiver keeps failing; `EBLOCKED` means a private target |
| Email backlog             | `SELECT count(*) FROM email_messages WHERE status = 'pending' AND next_attempt_at < now() - interval '5 minutes'` and worker log lines `Email …`                                      | Rows piling up: worker down or SMTP unreachable             |
| Alert backlog             | `SELECT count(*) FROM outbox WHERE alerts_processed_at IS NULL AND created_at < now() - interval '5 minutes'` and worker log lines `Alerts …`                                         | Rows piling up: worker down or failing                      |
| Failed email              | `SELECT kind, last_error, created_at FROM email_messages WHERE status = 'failed'` (`EAUTH`, `ETLS`, `ECONNECTION`, `EENVELOPE 550` …)                                                 | SMTP credentials, TLS or sender address need fixing         |
| Orphaned storage          | `npm run storage:gc -w @shipmap/api` (dry run) reports orphan count and bytes                                                                                                         | Orphans keep accumulating                                   |
| Channel heads (ADR 0021)  | Dashboard → Channels (signed head panel); `SELECT channel_slug, max(sequence), max(expires_at) FROM channel_heads GROUP BY channel_slug`; alerts and `channel_head.expiring` webhooks | Less than 3 days left: the refresh job is not running       |
| Update health             | Dashboard → Overview, `GET /v1/applications/:appId/metrics/updates`                                                                                                                   | Failure rate rising, many overdue attempts                  |
| Database growth           | Size of `update_attempt_reports`, `update_attempts`, `audit_logs`                                                                                                                     | Growth beyond the retention model                           |
| API latency and errors    | Reverse-proxy metrics; API logs carry `requestId` for every 5xx                                                                                                                       | p95 latency or 5xx rate above your SLO                      |

## Runbooks

### A release is bad

1. **Stop expansion:** pause its rollout (`POST /v1/rollouts/:id/pause`, the
   dashboard or `shipmap rollout pause`). Already-eligible installations can
   still receive it.
2. **Stop new offers in one channel:**
   `POST /v1/channels/:channelId/releases/:releaseId/withdraw`. The channel
   falls back to its previous approved release.
3. **Stop it everywhere:** `POST /v1/releases/:releaseId/revoke` with a reason
   (`shipmap release revoke`). This is terminal; active and scheduled rollouts
   of the release are revoked, and installations running it are told
   `current_release_revoked`.
4. **Recover:** publish a higher version with the fix and roll it out.
   Shipmap never offers downgrades; download URLs already issued stay valid
   until `DOWNLOAD_URL_TTL_SECONDS`.

### A health gate paused a rollout

Members with the **Rollout paused** alert on (owners and admins by default)
get an email with the numbers and a link to the channel. The dashboard shows the failure rate and denominators that triggered the
pause; `GET /v1/rollouts/:id/decisions` has the same data. Investigate the top
error codes (`GET /v1/applications/:appId/metrics/updates?rolloutId=…`). Then
resume (the stage's minimum duration restarts), cancel, or revoke the release.
A manual advance past the gates requires a written reason and is recorded.

### A crash tool reports a spike in a new release

1. If the crash tool's alert calls an incoming webhook, the rollout is already
   paused (decision history shows `Crash spike reported via incoming webhook "<name>"`). Otherwise
   pause it on Channels. If it did not pause, check the incoming webhook's
   last call in Settings → Incoming webhooks: `rejected_signature` means the
   signature header or shared secret does not match the tool's.
2. Pausing only stops expansion. If the release is broken, cancel the rollout
   (stops offers in that channel) or revoke the release (stops it everywhere
   and tells installations running it), then publish a fixed version.
3. Resume only once the crash tool shows the spike was unrelated; resuming
   restarts the current stage's minimum time.

### An incoming webhook URL leaked

Rotate it with `POST /v1/incoming-webhooks/:id/rotate-token` (or disable it)
and update the crash tool. The old URL answers 404 at once. A leaked URL can
only pause that one channel's rollout.

### Someone forgot their password

With email on, they use **Forgot your password?** on the sign-in page; the
link expires after 1 hour and setting a password signs out every session.
With email off, or if reset emails do not arrive (check the failed-email
query above), an instance administrator issues a token with
`POST /v1/admin/users/:userId/password-reset` and hands the token or
`resetUrl` to the person out of band (not by the email address that may be
compromised). It is shown once, valid 1 hour, single use, and setting a
password signs out every session. If no administrator can sign in, grant the
flag to another active account with `npm run admin:grant` on the server.

### Someone leaves, or an account is compromised

An instance administrator disables the account with
`POST /v1/admin/users/:userId/disable`: sign-in stops (403
`account_disabled`), every session and refresh token is revoked at once, and
pending activation or reset tokens are erased. Memberships and audit history
stay. A 409 `sole_owner` lists organizations where the account is the only
active owner: make another member an owner there first. CI API keys the person
created keep working; revoke them per application if needed. A user who only
suspects a stolen session can end it from `GET /v1/me/sessions` and
`DELETE /v1/me/sessions/:sessionId`, or sign out everywhere by changing the
password.

### Every instance administrator is locked out

Run `npm run admin:grant -w @shipmap/api -- --email <email>` on the server
for another active account, then use it to issue a reset for the original
administrator.

### SMTP credentials leaked

Rotate them at the provider, update `SMTP_URL` on the API and worker and
restart both. Queued messages are sent with the new credentials; nothing in
Shipmap's database holds SMTP credentials.

### A webhook secret leaked

Rotate it with `POST /v1/webhooks/:id/rotate-secret` and update the receiver.
Old signatures stop verifying immediately. Backups contain webhook secrets.

### A signing key is compromised

For a freshness key see "Rotating a freshness key" below.

1. Revoke the key (`POST /v1/signing-keys/:id/revoke`) so it can no longer
   publish.
2. Revoke every release signed with it that you did not publish.
3. Generate a new key, register it, and ship an application release (signed
   with a key the installed clients still trust) that pins the new key.
   Clients never trust keys sent by the server (ADR 0004/0010).

### Metadata freshness: signed channel heads (ADR 0021)

Builds that enforce freshness accept updates only while their channel has a
valid signed head. Set it up in this order (the migration path of ADR 0021):

1. Generate a freshness key separate from the release key
   (`shipmap key generate --out freshness.key`), register its public key in
   Settings → Signing keys with purpose **Freshness** (or `POST
/v1/applications/:appId/signing-keys` with `"purpose": "freshness"`).
   Keep it in the CI secret store of the refresh job, not with the release
   key if you can avoid it.
2. Sign the first head of each channel that builds will pin:
   `shipmap head sign --app <appId> --channel stable --key freshness.key
--release-key <release public key> --state heads.json --first-head`. The CLI
   re-verifies every listed manifest with the release public key you give
   it; it never signs what the server reports. Keep `heads.json` (the signer
   state) in a CI cache or artifact that every signing job shares.
3. Schedule the refresh job (below) and subscribe the CI to the
   `channel_head.refresh_needed` webhook so promotions, withdrawals and
   revocations are signed promptly.
4. Set the application's server mode to **Monitor**, ship a build with
   `FreshnessPolicy::Monitor`, `freshness_keys` and a pinned `channel`, and
   watch `freshness_status()` in that build.
5. Once that build is widely installed, ship one with `Enforce`, then set
   the server mode to **Enforce** (the server then offers only releases the
   current head lists, and nothing in a channel without a head).

**The refresh cron.** Run it at least every 7 days for the default 14-day
validity (the CLI warns when the interval is more than half the validity
and refuses less than 2 days):

```bash
shipmap head refresh --app <appId> --channel stable --key freshness.key \
  --release-key <release public key> --expires-in 14d --refresh-interval 7d \
  --state heads.json
```

`refresh` re-signs the previous head with a higher sequence and a new
expiry and drops releases the server no longer permits (revoked or
withdrawn). It adds nothing on its own: releases the server lists but the
head does not are printed (`? … pass --add <id>`) and left out. After
promoting a release to a channel, add it deliberately:
`shipmap head refresh … --add <releaseId>` (`release publish --sign-head`
does this for the release it publishes). It refuses (exit 3) when the
server shows an older head than the signer state records, a different one
at the same sequence, or none: that is a server trying to make the job sign
an old set again. A refusal in the cron is a signal to look, not to add
flags to the job.

### A channel head expired or is about to

The worker emails owners and admins (alert **Channel head expiring**) and
sends the `channel_head.expiring` webhook 3 days before expiry and again on
expiry. Installations that enforce freshness take no updates from that
channel until a new head is stored; nothing unsafe is installed.

1. Run `shipmap head refresh …` (or `head sign` after reviewing the draft)
   with the freshness key. Clients pick the new head up on their next check.
2. Find out why the job stopped (expired CI API key, revoked freshness key,
   a refused refresh that needs a human decision).
3. If the freshness key is lost, register a new one and ship a build that
   pins it: installations on enforcing builds cannot receive that build
   through the updater once their head has expired and need a manual
   download. This is the main operational risk of `Enforce`.

### A channel's head sequence is jammed

If a head was stored with a sequence that leaves no room (for example a
stolen freshness key signed one at 9007199254740991, or a mistaken
`--sequence`), the server refuses every later head for that channel. An
owner or admin resets it:

```bash
curl -X POST -H "authorization: Bearer <owner access token>" \
  "https://updates.example.com/v1/applications/<appId>/channels/stable/head/reset-sequence?confirm=stable"
```

This removes the channel's stored heads (their audit entries stay) and lets
the next head use any sequence; it is audited as
`channel_head.sequence_reset`. Until a new head is stored, `enforce` offers
nothing in the channel. Then sign a new head with
`shipmap head sign … --sequence 1` and replace the signer state entry (the
`--sequence` run does). Installations keep their own floor until they get a
build pinning a different freshness key set, as for a stolen key.

### Rotating a freshness key

1. Register the new freshness key next to the old one.
2. Ship an application release that pins both keys in `freshness_keys`.
3. Meanwhile sign every head with both keys: `shipmap head refresh … --key
old.key --also-key new.key`. Clients pinning only the old key keep
   verifying.
4. Once the build pinning the new key is widely installed, ship one that
   pins only the new key, sign with the new key only and revoke the old key
   in Shipmap. A client that skipped both builds is left behind (one
   rotation hop only).

A stolen freshness key cannot introduce new code, but it can re-list any
release a release key already signed and freeze or jam clients until a build
with a new key ships: rotate as above and revoke the stolen key. A build
pinning a different freshness key set discards the client's stored floor,
which also recovers from a fast-forwarded sequence.

### `JWT_ACCESS_SECRET` leaked

Rotate it and restart all API instances. All access tokens become invalid;
clients refresh with their refresh tokens. Revoke sessions of affected users
by disabling them if needed.

### API or worker outage

Clients keep working (the SDK never blocks startup) and retry with backoff;
queued update reports are sent later. Automatic rollouts resume from their
stored state; a rollout overdue for evaluation advances by at most one stage
per evaluation and every stage still observes its minimum duration from the
time it is entered.

The worker survives PostgreSQL and Redis outages without restarting. Job runs
during a database outage fail with one error line each (`Rollout evaluation
failed: Error ECONNREFUSED` and the like: error name and code only, taken
from the driver error when a query fails, or `(Connection terminated
unexpectedly)` for a lost connection, which has no code on Linux; never any
other message or URL) and the next run after recovery succeeds. A lost Redis
connection logs one `Redis connection lost` warning and one `Redis connection
restored` line, however many reconnect attempts fail in between; no job needs
Redis, so work goes on. Only startup requires both: a worker that cannot reach
either exits with code 1 and `Failed to start Shipmap worker`, so let the
supervisor restart it. On SIGTERM or SIGINT the worker stops its timers, waits
for job runs in flight and then closes Redis and the database pool. A batch
of slow webhook or SMTP deliveries, or hashing a large artifact, can outlast a short stop grace period
(Docker's default is 10 s); being killed mid-run is safe: rollout evaluation
runs in transactions, and webhook and email deliveries and artifact
verification claims use leases.

### Reclaim orphaned storage

Interrupted uploads, failed cleanups and crashes can leave objects that no
artifact row needs. Collection is an explicit operation, never automatic:

```bash
npm run build -w @shipmap/api
npm run storage:gc -w @shipmap/api                 # dry run: lists orphans
npm run storage:gc -w @shipmap/api -- --apply      # delete them
```

Options: `--grace-hours <n>` (default 24, minimum 1; newer objects are never
touched, which protects uploads and finalizes in flight), `--application <id>`
(one application only) and `--json`. Only keys under `staging/` and
`artifacts/` in the layouts Shipmap writes are considered; anything else in the
bucket is left alone. Objects referenced by an artifact row (every published
release, revoked ones included) and staging objects of pending uploads are
kept, and so is every object of an artifact that is being verified (ADR 0015). Deletions are re-checked against the database just before they happen
and recorded per application as `storage.orphans_deleted` in the audit log. Run
it after a backup when storage grows unexpectedly; it needs the API's
`DATABASE_URL` and `S3_*` settings.

### Deleting a channel, application or organization (ADR 0019)

Deletion is immediate and final; there is no undo and no grace period.
Owners and admins delete channels and applications, only owners delete
organizations, and every request must echo the slug
(`DELETE /v1/applications/{appId}?confirm=<slug>`).

- **Channel:** refused for the default channel and while a rollout is
  scheduled, running or paused. Installations move to the default channel.
- **Application:** removes its rows in one transaction (installations and
  their credentials stop working at once, API keys and webhooks too), then
  deletes its objects from the bucket. The response's `storage.complete` is
  false when some objects could not be deleted (for example the bucket was
  unreachable); `storage:gc` removes those leftovers after its grace period,
  so run it as above if that happens.
- **Organization:** every application as above, then the memberships. Users
  keep their accounts. The organization's audit log stays in `audit_logs`
  (same `organization_id`, ending with `organization.deleted`) but nothing in
  the dashboard shows it any more. To read it:
  `SELECT * FROM audit_logs WHERE organization_id = '<id>' ORDER BY created_at`;
  to remove it, `DELETE` the same rows.

### An application or organization was deleted by mistake

Restore from backup; there is no other way back. Restore the database
snapshot and the `artifacts/` objects from **before** the deletion into a
separate database and bucket, then copy what is needed back (or switch over if
nothing else changed since). Installations that called the API after the
deletion received `401` and keep retrying with backoff; they work again once
their rows are back.

## Backup and restore

**What to back up:** the PostgreSQL database and the `artifacts/` prefix of
the artifact bucket. `staging/` objects and Redis are disposable.

**PostgreSQL:** take regular `pg_dump -Fc` dumps (or continuous archiving /
managed snapshots) and keep them off-site. Restore with
`pg_restore --no-owner -d <new database>` and point `DATABASE_URL` at it.

**Artifacts:** artifact objects are written once and never modified, so object
replication or versioned backups are straightforward (bucket replication,
`rc mirror`, provider snapshots). Restore the objects before the database, so
every finalized artifact the database references exists.

**Ordering and consistency:** take the database backup first and the bucket
copy after it; objects referenced by a database snapshot always exist in a
later bucket copy because objects are never deleted outside explicit
garbage collection and explicit deletion of an application or organization
(ADR 0019). To be able to undo such a deletion, keep bucket copies (or object
versioning) at least as long as database backups.

**Caveat:** restoring a database snapshot taken before the initial owner was
bootstrapped re-enables the bootstrap command.

**Drill:** `node scripts/ops/backup-restore-check.mjs <database> <bucket>`
backs up a local database with `pg_dump`, restores it into
`<database>_restore_check`, compares row counts of every table and the applied
migrations, copies the bucket's `artifacts/` objects through a backup bucket
into a restore bucket, and verifies every finalized artifact in the restored
database by size and SHA-256 against the restored objects. It only reads the
source. Run it after schema changes and before relying on a new backup
procedure.
