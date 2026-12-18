# ADR 0019: Deleting organizations, applications and channels

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0002 (tenant model), ADR 0003 (artifact storage),
  ADR 0011 (crash-tool integration), ADR 0012 (email and alerts)

## Context

Organizations, applications and channels can be created but never removed.
Test applications, renamed products and abandoned organizations stay forever,
with their installations, credentials, signing keys and stored artifacts.

Deleting them touches rules that were written for "nothing is ever deleted":

- releases cannot be deleted at all and artifacts of a non-draft release are
  immutable (database triggers, ADR 0003);
- most foreign keys between tenant tables are `ON DELETE RESTRICT`, and the
  audit log references its organization;
- artifact bytes live in object storage, outside any database transaction;
- rollouts are changed only under the lock order channel → release → rollout;
- webhooks and alerts are fanned out from the outbox by the worker.

## Decision

### 1. Hard delete, confirmed by echoing the slug, no grace period

A deletion removes the resource and everything that belongs to it in one
database transaction, immediately. There is no soft-delete state, no restore
and no grace period.

The request must name what it deletes: `confirm=<slug>` in the query string
has to equal the resource's slug exactly, or the API answers
`422 confirmation_mismatch` (missing: `400 validation_failed`). Authorization
is checked first, so the confirmation cannot be used to probe slugs of other
tenants. The dashboard asks the person to type the slug and passes it on.

Why not a soft delete with a grace period:

- A soft-deleted application would still own installations, credentials, API
  keys, signing keys and webhooks. Every query that resolves
  those (client update checks, registration, API keys, the scheduler, the
  worker's fan-out jobs) would need a "not deleted" filter, and one missed
  filter is a cross-tenant or revoked-credential bug. A hard delete makes "gone"
  mean gone everywhere, and the existing 404 paths cover it.
- The accidents a grace period protects against are covered by: only owners
  and admins (organizations: only owners) may delete, the slug must be typed,
  the action is audited with a snapshot of what was removed, and operators
  keep database and bucket backups (`docs/operations.md`).

### 2. Who may delete

| Resource     | Permission            | Roles        |
| ------------ | --------------------- | ------------ |
| Channel      | `applications.manage` | owner, admin |
| Application  | `applications.manage` | owner, admin |
| Organization | `organization.manage` | owner        |

Only user sessions can delete: an API key gets
`403 user_credentials_required`, like on every other administrative route
(keys never carry `applications.manage` either). Every route resolves the owning tenant through `AccessService`
(missing or foreign resource: `404`; member without the permission: `403`).
The dashboard's `apps/web/src/auth/permissions.ts` already mirrors both
permissions; delete buttons follow them.

### 3. Deleting a channel

`DELETE /v1/channels/{channelId}?confirm=<channel slug>`

Refused with `409`:

- `default_channel` — the application's default channel. Make another channel
  the default first. Every application therefore keeps at least one channel.
- `active_rollout` — the channel has a scheduled, running or paused rollout.
  Cancel it, or let it complete, first. This keeps rollout state changes in
  the rollout paths (and their webhook events and alerts) and means a deletion
  never ends a rollout silently.

Otherwise, in one transaction:

- **Installations** on the channel move to the application's default channel,
  the channel a fresh registration would get. They keep their credentials and
  telemetry. A private channel's installations therefore end up in the default
  channel; that is stated in the confirmation dialog.
- Finished rollouts of the channel and their decision history are deleted, as
  are its promotions (`channel_releases`). Releases themselves stay: they
  belong to the application, not the channel.
- **Incoming webhooks** of the channel are deleted (they can only pause this
  channel's rollouts; the foreign key already cascades). Their URLs stop
  working.
- **Enrollment tokens** (ADR 0016) that target the channel are deleted with
  it: their foreign key to the channel cascades. Installations they enrolled
  keep a null `enrollment_token_id`. A test fails if a table references
  channels with `RESTRICT` and is not handled.
- Outbound webhooks are per application and stay. Telemetry rows keep their
  rollout ids as plain historical values.

Audit: `channel.deleted` with the slug, name, visibility, the number of
installations moved and where to, and the numbers of rollouts, promotions and
incoming webhooks removed.

### 4. Deleting an application

`DELETE /v1/applications/{appId}?confirm=<application slug>`

No refusals beyond authorization and confirmation. Running rollouts do not
block it: nothing that a rollout could still change survives the deletion.

In one transaction, after locking the application, then its channels, then its
releases, then its rollouts (the AGENTS.md order channel → release → rollout,
with the application row first so concurrent creates of children wait):

| Removed                                 | Notes                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------- |
| Rollouts and their decisions            | Including running ones; no `rollout.*` events (see §6)                     |
| Promotions (`channel_releases`)         |                                                                            |
| Update telemetry (reports and attempts) | ADR 0006 data is per installation and application                          |
| Offer records (`update_offers`)         | ADR 0016; deleted explicitly (its application key is `RESTRICT`)           |
| Installations                           | Their credentials stop working at once (`401` on the client routes)        |
| Artifacts and releases                  | Allowed only through the purge switch below                                |
| Signing keys                            | Public keys only; private keys never reach Shipmap (ADR 0004)              |
| API keys scoped to it                   | Revoked by deletion; their next request is `401`                           |
| Outbound webhooks and their deliveries  | Pending deliveries are never sent                                          |
| Incoming webhooks                       |                                                                            |
| Notification preferences                |                                                                            |
| Outbox events of the application        | Processed or not, so the worker never fans out about a deleted application |
| Channels, then the application          |                                                                            |

Kept: the organization's **audit log**, including every entry about the
application (entries reference resources by id without foreign keys), and the
new `application.deleted` entry with a snapshot (slug, name, counts of what
was removed). Alert emails already queued are delivered (they contain no
data beyond their text).

**Releases and artifacts stay immutable** for every other path. The database
triggers that forbid deleting releases and changing artifacts of a non-draft
release now allow it only while the transaction has set
`shipmap.purge_application` (`set_config(…, true)`, transaction-local) to that
row's application id. Only the deletion service sets it, after authorization.

**Object storage.** After the transaction commits, the API deletes the
application's objects through `ArtifactStorage`: every object under
`staging/<appId>/` and `artifacts/<appId>/` that matches the two key layouts
the release workflow writes (the same parser `storage:gc` uses). Objects in
other layouts are left alone, as `storage:gc` does. There is no grace period:
no row can refer to these keys any more and application ids are never reused.
The result (objects and bytes deleted, failures) is returned and audited as
`storage.application_purged`. If storage is unreachable or a delete fails,
the request still succeeds; the leftovers are orphans that `storage:gc`
already classifies (`unreferenced_object`, `staging_without_artifact`) and
removes after its grace period. An upload through a presigned URL issued
before the deletion can also leave a staging object; `storage:gc` collects it
the same way. Deleting objects before the commit was rejected: a failed
transaction would leave live releases without their bytes.

### 5. Deleting an organization

`DELETE /v1/organizations/{orgId}?confirm=<organization slug>`

Owners only. In one transaction, after locking the organization row (so new
applications and members wait): every application is deleted as in §4, then
every membership (notification preferences go with them), then the
organization. Users stay, including users whose only organization it was;
they can sign in and create or join another organization. Pending invitation
emails already queued are still delivered; the activation then leads to an
account without organizations.

Kept: the organization's audit log. Its rows keep the organization id; the
foreign key from `audit_logs` to `organizations` is dropped so they survive,
and an `organization.deleted` entry (slug, name, applications, members) is the
last one. Nobody can read them through the API (every audit route requires a
membership); the instance operator can, with SQL, and can remove them the
same way. `system_bootstrap` keeps its row with the organization set to null
when the bootstrap organization is deleted (bootstrap stays disabled).

After the commit, each application's objects are removed as in §4.

### 6. Outbound effects

- **Audit:** `channel.deleted`, `application.deleted`,
  `storage.application_purged`, `organization.deleted`, each in the
  organization's log (for an organization, in the log that only the operator
  can read afterwards).
- **Outbox / webhooks / alerts: none.** A channel deletion refuses active
  rollouts, so no rollout or release state changes. An application or
  organization deletion removes the endpoints that could receive an event
  together with the event, and the members who could receive an alert
  already confirmed it. No new event types are added.

### 7. Integrity checks

- Every foreign key to an application-owned table that is not
  `CASCADE`/`SET NULL` must come from a table the purge deletes explicitly;
  the same for channels and organizations. An integration test reads
  `pg_constraint` and fails otherwise, so a table added later (for example
  enrollment tokens) cannot silently break deletion.
- Integration tests run against real PostgreSQL and RustFS: rows gone,
  objects gone, other tenants untouched, refusals, permission checks and
  cross-tenant probes for each route.

## Consequences

- Deletion is final. Recovery is restoring a backup (database and bucket).
- Installations of a deleted application stop receiving updates; their next
  call gets `401`. Shipping a final release that points users elsewhere is the
  publisher's job before deleting.
- A large application is deleted inside one request; the database part is a
  set of indexed `DELETE`s and the storage part one request per object. That
  is fine at MVP scale; a worker job would suit very large buckets.
- The audit rows of deleted organizations accumulate until the operator
  removes them.
- The release and artifact triggers have a documented escape hatch. Anyone
  who can run SQL as the application user could use it, but such a user can
  already drop the triggers; the API never sets it outside deletion.

## Alternatives considered

- **Soft delete with a 7- or 30-day grace period:** rejected for the filter
  risk described in §1; may be revisited if users ask for undo.
- **Refusing an application with running rollouts or installations:** adds a
  step without making the deletion safer, since all of it is removed anyway.
- **Moving a deleted channel's installations to nowhere (deleting them):**
  rejected; installations would lose their credentials for a change that is
  only about grouping.
- **`ON DELETE CASCADE` everywhere:** fewer statements, but a stray `DELETE`
  on an application would then wipe releases without the purge switch. The
  explicit purge keeps `RESTRICT` as a guard.
- **A worker job for storage:** more moving parts for no gain at MVP scale;
  `storage:gc` already catches failures.
