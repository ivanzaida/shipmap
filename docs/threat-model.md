# Shipmap threat model (initial)

This document records assets, trust boundaries and threats for the MVP. It is
expanded and updated as each milestone adds an attack surface. As of M2 the API
exposes health probes, password authentication, tenant administration and the
release intake routes (signing keys, drafts, artifact upload/finalize,
publish, promote, revoke), manual rollouts and the public client protocol
(installation registration, update check and authorize).

## Assets

- Tenant metadata: organizations, memberships, applications, channels,
  releases, rollout policy and audit history.
- Credentials: human sessions and refresh tokens, CI API keys, installation
  credentials and signing-key public material.
- Artifacts and update manifests: integrity and authenticity of desktop builds.
- Update telemetry: installation identifiers, versions, update attempt outcomes
  and error codes. Product analytics, custom events and crash reporting are out
  of scope and are not collected.
- Availability of the API, worker, database, queue and object storage.

## Trust boundaries

- Internet/desktop client → API/client endpoints and CDN/object storage.
- Dashboard and CI/CLI → administrative API (membership/API-key authenticated).
- API/worker → PostgreSQL and Redis (private network).
- API → S3-compatible storage (private network, scoped credentials; clients
  receive short-lived presigned URLs).
- Publisher signing environment → Shipmap API (signature and public-key
  material cross this boundary; private keys never do).

## Threats and planned controls

| Threat                                        | Primary controls                                                                                                                                               | Status                                              |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Cross-tenant data leakage                     | Membership-scoped authorization before resource lookup result; tenant IDs on high-volume rows; isolation tests                                                 | M1: implemented and tested                          |
| Credential theft / replay                     | Argon2id password hashes, short-lived access JWT, rotated hashed refresh tokens, hashed scoped API keys, rate limits                                           | M1: implemented and tested                          |
| Malicious or tampered artifacts               | Ed25519 manifest signature over SHA-256 digest and length; server-side finalize verification; client verification before install                               | M4: implemented and tested                          |
| Malicious storage/CDN                         | Signatures bind artifact digests, not URLs; pinned trust keys; TLS; never verify against storage responses alone                                               | M4: implemented and tested                          |
| Forged or replayed update reports             | Installation-authenticated reporting, attempt-id deduplication, strict built-in schemas, timestamp skew caps; update telemetry never drives security decisions | M5: implemented and tested                          |
| Replay / downgrade                            | Highest-installed-version persisted locally; reject older versions; signed version and monotonic release rules                                                 | M4: implemented and tested                          |
| Freeze / mix-and-match / revoked resurrection | Signed, expiring channel heads with a monotonic sequence and persisted floor, separate freshness keys, client policy pinned in the build                       | ADR 0021: implemented and tested (opt-in per build) |
| Revoked-release race                          | Short-lived URLs, eligibility recheck before install, revocation stops new offers; documented offline residual risk                                            | M3 server side done; M4                             |
| Object replacement                            | Immutable object keys, digest-verified finalize, no overwrites of published versions                                                                           | M2: implemented and tested                          |
| Malicious installer paths                     | Defensive path handling, size bounds, symlink/race protections in updater; OS code signing                                                                     | M4: implemented (ADR 0010)                          |
| Denial of service                             | Request/batch limits, per-installation and per-app quotas/rate limits, bounded timeouts, connection pools                                                      | M1/M5                                               |
| Queue/worker abuse and duplicate jobs         | DB-authoritative state, idempotency keys, row locks, transactional outbox                                                                                      | M6: implemented and tested                          |

## M1 controls and residual risks

- Access tokens are HS256 JWTs signed with `JWT_ACCESS_SECRET`; anyone holding
  that secret can mint tokens for any user, but every token must also name a
  live, unrevoked session of an active user, which is checked per request.
  Rotate the secret (invalidating all access tokens) if it leaks.
- A stolen refresh token can be used once before the legitimate client's next
  refresh detects reuse and revokes the session; a stolen access token remains
  valid until expiry (default 15 minutes) unless its session is revoked.
- Changing the password requires the current password (rate-limited per user,
  so a stolen access token cannot guess it or lock the owner out) and revokes
  every other session; users can also revoke their other sessions directly.
  There is no email-based reset, so there is no reset-token flow to attack
  (superseded by ADR 0012 and ADR 0018 below).
- Login rate limiting is per account and per client IP in Redis; without
  Redis, login fails closed. Behind a reverse proxy every request would come
  from the proxy's address, so one client could exhaust a per-IP limit for
  everyone: `TRUST_PROXY` names the proxies (hop count, addresses, CIDR ranges)
  whose `X-Forwarded-For` the API believes. It defaults to `false` (the socket
  address is the client), and `true` is refused because it would let any
  client choose its own address.
- Activation tokens and API-key secrets are returned once in API responses;
  delivering activation tokens to users is an out-of-band operator task.
- Adding a member by email reveals to org admins whether that email already has
  an account on the instance.
- Accounts are instance-wide, so an account must prove its mailbox before a
  second organization can add it (ADR 0022). Otherwise anyone could create an
  organization, add a victim's address, activate the account with the token
  returned to them, and hold the role the victim's organization later grants
  that address. Proof is an emailed activation or password-reset token being
  used, the bootstrap owner, or an instance administrator's explicit
  confirmation; tokens shown to whoever added the member, or issued by an
  administrator, do not count. With email on, activation tokens are no longer
  returned to the person adding the member. Accounts existing before ADR 0022
  were treated as proven.
- Bootstrap is disabled by a database row, not a configuration flag; restoring
  a database backup taken before bootstrap would re-enable it.

## M2 controls and residual risks

- The server never holds signing keys. A compromised server can register an
  attacker key for an application and publish with it; clients must therefore
  trust only pinned keys (ADR 0004), never the key list the API returns.
- Signature verification runs before the manifest is parsed. OpenSSL (API) and
  `ed25519-dalek` `verify_strict` (Rust) may differ on deliberately malformed
  edge-case signatures; that only matters to the holder of a valid key.
- Release notes in an update offer are not signed (ADR 0025). A compromised
  server can change the text shown next to an update, not the update.
  Applications must show it without HTML, scripts or remote images.
- Presigned upload URLs stay valid for `UPLOAD_URL_TTL_SECONDS` after
  finalization. Writing to staging afterwards cannot affect the finalized
  object (fresh object key, hashed after copy) but can create orphaned staging
  objects until garbage collection exists.
- Finalize reads the whole object through the API to hash it; very large or
  many concurrent finalizations consume API bandwidth and time. Uploads are
  bounded by `MAX_ARTIFACT_SIZE_BYTES`. (Since ADR 0015 the worker hashes,
  one artifact at a time per worker; a flood of finalize requests now builds
  a verification backlog instead of tying up API requests, and the worker
  holds read and write access to the bucket. A verifying artifact cannot be
  re-declared, its result commits only under the worker's current claim,
  and the database refuses to finalize anything but the declared size and
  digest or to publish a release with unverified artifacts.)
- Revoking a signing key does not revoke releases already signed with it;
  after a key compromise, revoke affected releases explicitly and ship a new
  version signed with a new pinned key.
- Release-route audit entries record CI API keys as `api_key` actors.

## M3 controls and residual risks

- Installation registration is public. It is rate limited per client IP and
  application, can be disabled per application, and can only join the default
  or a public channel; private channels require admin assignment or an
  enrollment token (see "Enrollment and registration quota controls"). A
  per-application daily quota bounds how many installations an attacker with
  many IPs can create.
- Installation credentials (`smi_…`) are scoped to one installation, stored
  hashed, accepted only on `/v1/client` routes and never on administrative or
  release routes. They are not proof of a trusted device.
- Update offers never downgrade, use only published, non-withdrawn releases
  with a matching target, and draw cohorts from server-side salts the client
  never sees. Clients cannot pick their channel or target in a check.
- A revocation committed after a check does not invalidate an already issued
  download URL; it expires after `DOWNLOAD_URL_TTL_SECONDS` and clients must
  call `authorize` before installing. Offline installations cannot be
  recalled.
- Cohort eligibility is statistical: a small population at 10% can receive
  more or fewer than 10% of installs.

## M4 controls and residual risks

- The SDK installs nothing that was not verified against a pinned key, the
  configured application, the exact target, a strictly newer version and the
  signed size and SHA-256; the installer adapter re-hashes the file right
  before launching it.
- A local attacker with write access to the application's data directory can
  delete SDK state (losing the highest-version record and the credential) or
  swap the file after re-verification; this is outside the update channel's
  protection, and Windows still enforces the MSI's Authenticode signature.
- macOS (ADR 0013): a new `.app` bundle must satisfy the installed bundle's
  designated requirement (`codesign --verify --deep --strict -R`), so a leaked
  Shipmap signing key alone cannot replace the application with code from
  another team; an unsigned installed application cannot be updated. A `pkg`
  must pass `pkgutil --check-signature` and is installed by the user through
  Installer. The bundle swap runs a fixed `/bin/sh` script that takes every
  path as a quoted positional parameter.
- Linux (ADR 0014): there is no platform code-signing check, so the manifest
  signature and SHA-256 are the only integrity check and a leaked Shipmap
  signing key alone is enough to replace a Linux application. AppImage and
  `tar-gz` updates are streamed through the SHA-256 check into the staged file
  or into `tar`'s input, so the installed bytes are exactly the verified ones;
  a `tar-gz` must hold one top-level directory and GNU tar refuses `..`
  members. `deb` / `rpm` packages are installed as root only through `pkexec`
  after the user authenticates, never silently, with apt's `--no-remove`. The
  user's download directory is writable by anything running as the user, so
  `pkexec` runs a fixed root helper that copies the package into a fresh
  directory only root can write, checks the copy against the signed SHA-256
  and installs that copy: replacing the download while the authentication
  dialog is open installs nothing (the helper exits 73). The swap
  helper is a fixed `/bin/sh` script with quoted positional parameters, and
  nothing is swapped into a directory the user cannot write.
- The installation credential is stored in an app-scoped file (ADR 0010)
  unless the host enables the SDK feature `os-credential-store`. With it, the
  credential goes to the OS credential store and the file keeps only the
  installation ID (ADR 0017). Any store failure falls back to the file, and
  the host can see it through `credential_storage()`. Code running as the same
  user can usually still read the store.
- Manifest signatures do not expire. Without a signed channel head
  (ADR 0021) a compromised server can withhold updates or replay an older
  still-valid offer, which the client rejects if it is not newer than what it
  runs, and can offer another channel's or a revoked release that is newer
  than the running one. See "Metadata freshness (ADR 0021)" below.
- The SDK reads at most `max_response_size` bytes (default 1 MiB) of an API
  response and refuses larger ones without buffering them; artifact downloads
  stop at the signed size and `max_artifact_size`.

## Metadata freshness (ADR 0021)

Builds that pin `freshness_keys` and set `FreshnessPolicy::Enforce` (and a
pinned `channel`) accept an update-check answer only with a valid signed
channel head (`shipmap.head.v1`):

- The head is signed by publisher-held `freshness` keys, never by Shipmap.
  Release keys never verify heads and freshness keys never verify manifests
  (role separation in the client, the API and a database trigger); a
  manifest cannot be replayed as a head because the signed `schema` differs.
- It binds the channel to the releases the publisher permits there, by
  manifest digest. A compromised server can no longer offer another
  channel's release, a release the publisher dropped from the channel
  (revoked or withdrawn) or a release missing from the head.
- The publisher's signing job cannot be steered backwards: the CLI keeps a
  signer state and refuses a current head older than (or different from)
  the one it last stored, or a missing one; a first head and every addition
  are explicit (`--first-head`, `--add`). Residual: removals rely on the
  server reporting them, so a server compromised before a revocation can
  keep a revoked release in automatically refreshed heads by not marking it;
  jobs that do not share the state file are protected only up to what each
  last stored.
- The server keeps the highest accepted sequence per application and channel
  name, also across deleting and recreating the channel; an owner or admin
  can reset it (audited) after a jam. In `enforce` it offers nothing from an
  expired head.
- It expires (at most 90 days, CLI default 14) and carries a monotonic
  `sequence`. Replaying an older head is rejected; an equal sequence with
  different bytes (equivocation) too; a freeze is bounded by the validity of
  the newest head the client saw. `up_to_date`, `no_eligible_update`,
  `current_release_revoked` and `unsupported_target` also need a valid head.
- The client persists a floor (sequence, document digest, time floor) per
  pinned freshness key set and channel. `now = max(clock, time floor)`; the
  time floor only advances from signed `issuedAt` and never beyond clock +
  1 day, so a clock rolled back cannot revive an expired head and a stolen
  freshness key cannot brick clients with a far-future date. Shipping a
  build that pins a different freshness key set discards the floor, which
  recovers from a fast-forwarded sequence.
- Once a head was seen for the channel, a response without one is
  `head_missing`, so a server cannot turn freshness off by omitting it.
- The policy is compiled into the application; the server's
  `freshness_mode` only narrows what the server offers (`enforce`) and is
  never trusted by clients. The `Date` header is never used.

Residual risks after phase 1:

- Within a head's validity the server can still withhold a release an
  installation is entitled to (cohorts and rollout stages are unsigned by
  design) or deny service.
- A release-key thief together with a compromised server is full
  compromise; there are no thresholds and no release-key rotation chain (a
  client pinning only an old release key cannot follow a release signed by
  a new one).
- A freshness-key thief can re-list any release a release key already
  signed (including an old or revoked one that is still newer than a
  client's version), freeze clients until the stolen head expires, or jam
  sequences until a build with a new freshness key ships; they cannot
  introduce new code.
- Installations on builds without the new SDK, or with policy `Off` or
  `Monitor`, are unprotected; a client clock far ahead causes false expiry
  (updates stop, never install unsafely), one far behind extends a replayed
  head's validity up to the time floor.
- An expired head under `Enforce` stops all updates for that channel; a
  publisher who loses the freshness key needs a manual reinstall for
  enforcing installations. Alerts (3 days before and on expiry), the
  `channel_head.expiring` and `channel_head.refresh_needed` webhooks and
  monitor mode mitigate this.
- Deleting the local state file loses the floor (outside the update
  channel's threat model, ADR 0010).

## M5 controls and residual risks

- Update reports are authenticated per installation, limited to six built-in
  states and a bounded error code, and reject any extra property; releases and
  rollouts must belong to the installation's application. No PII, stack
  traces or application-defined data can be stored (ADR 0006).
- A client can still lie about its own attempts (for example report success
  for failures) or register many installations to skew metrics. Metrics and
  future health gates are operational signals only and never authorize
  anything.
- Ingest is bounded by batch size, request body size and a per-installation
  rate limit; registration is rate limited per IP; valid reports are capped
  per application per 24 hours. Exhausting the quota (for example with many
  registered installations) only delays health data: refused batches stay
  queued on clients, and health gates hold rather than advance without data.
  It does not cap registrations per application.
- The dashboard keeps the refresh token in `sessionStorage`, readable by
  script in the dashboard origin; an XSS in the dashboard could steal it. The
  dashboard renders only API data through React (no raw HTML). Release notes
  that are being written are kept there too, until they are saved or discarded,
  someone signs out, another account signs in or the tab is closed (ADR 0025).
  After a session ended they stay readable for whoever has that browser tab.

## M6 controls and residual risks

- Automatic rollouts change only through `runDueRollouts`, under row locks
  with re-checked state; concurrent workers, retries and restarts cannot
  advance a rollout twice, and revocation serializes with evaluation through
  the release lock.
- Health gates use update telemetry, which clients can falsify. Each
  installation counts once per stage, by its latest outcome, and only if the
  server offered it the release (`update_offers`), so one installation in the
  cohort cannot outweigh others by inventing thousands of attempts. A
  malicious or buggy fleet of many installations can still hold a rollout (no
  data) or pause it (fake failures), and many fake successes could let a bad
  release advance. Gates are
  operational guardrails, never authorization; keep minimum durations and
  human review for high-risk releases.
- A manual advance past the gates is possible for publishers and CI keys with
  `releases.publish`, but always requires a reason and is recorded in the
  decision history and audit log.
- Backups contain password hashes, hashed credentials and update telemetry;
  protect them like the database.

## Crash-tool integration controls and residual risks (ADR 0011)

- Shipmap still stores no crash data; the SDK's update context is local and
  never includes the installation credential.
- Webhooks are an egress path. URLs must be https and public unless the
  operator opts in; the worker re-checks every resolved address on each
  delivery (DNS rebinding), refuses loopback, private, link-local, CGNAT,
  unique-local and multicast addresses, never follows redirects and times out
  after 10 s. Error records keep only codes, so tokenized URLs never reach
  logs; the audit log stores the host only.
- Webhook secrets are stored retrievably to sign deliveries, so database
  backups contain them. A leak allows forging deliveries to that receiver
  until the secret is rotated. Payloads carry IDs, versions, states and
  aggregated gate counts only.
- Incoming webhooks can only pause the running rollout of one configured
  channel (availability impact only); nothing can advance or resume from
  outside, so no external signal can push a release further. The URL token is
  256 bits, stored as a SHA-256 hash, rate limited (60 calls per minute) and
  rotatable; unknown and disabled URLs look the same (404). An optional body signature (HMAC-SHA256 in a configured header) binds
  calls to the sending tool's secret. Request bodies are
  never parsed beyond hashing and never stored.
- Residual: an incoming webhook URL is a bearer credential that lives in the
  crash tool's configuration and may appear in proxy access logs unless they
  exclude `/v1/hooks/in/`.
- Residual: delivery order is not guaranteed and a receiver can see a delivery
  more than once after a worker crash; receivers deduplicate by
  `Shipmap-Delivery`. NAT64 addresses (64:ff9b::/96) are not specially
  treated.

## Email controls and residual risks (ADR 0012)

- Email is optional; with it off, no account email exists and none of the
  controls below apply. Recipients are only Shipmap accounts at their own
  address, except invitations, which go to the address an owner or admin
  types; emails carry no tracking pixels or redirect links. Invitations and
  "added to an organization" notices are limited per organization
  (`INVITATION_EMAIL_RATE_LIMIT_PER_HOUR`, default 50) and per address (5 an
  hour); a refused add or re-invite changes nothing. An owner can still send
  that many emails to addresses of their choosing (residual, bounded).
- Password-reset tokens are 256-bit, stored only as a SHA-256 hash, valid for
  1 hour, single use, replaced by a newer request and voided by a password
  change in Account. Completing a reset revokes every session of the account
  and emails a "password changed" notice. Requests answer 202 for any address
  (unknown, pending and active alike) and are rate limited to 3 per address
  and to LOGIN_RATE_LIMIT_ATTEMPTS × 10 per network address per window, which
  also bounds mailbox flooding. Pending accounts get no reset email.
- Activation and reset completion are unauthenticated: they share
  LOGIN_RATE_LIMIT_ATTEMPTS × 10 attempts per network address and window, and
  look the token up before hashing the new password, so a wrong token costs no
  Argon2 work. Tokens are 256-bit, so the limit bounds load, not guessing.
- Webhook test deliveries (`ping`) are limited per webhook
  (`WEBHOOK_PING_RATE_LIMIT_PER_HOUR`, default 20), so the worker cannot be
  made to send an endless stream of requests to an endpoint's address.
- Links carry tokens after `#` so they do not reach server, proxy or analytics
  logs or `Referer` headers; the dashboard removes the fragment from the
  address bar on load. Names inside emails are HTML-escaped and headers are
  reduced to one line (no header injection).
- The API only queues; the worker alone talks to SMTP and requires STARTTLS
  or implicit TLS unless `SMTP_ALLOW_INSECURE` is set. Logs carry counts and
  error codes, never recipients, bodies or links.
- Alerts (ADR 0012 §4) go only to current members at their account address,
  one email each (no shared recipient lists). The recipient's role is checked
  when each alert is queued, so a demoted or removed member stops getting
  them, and removal deletes their choices. Alerts carry names, versions,
  percentages and gate numbers, never crash data, installation details, API
  key secrets or IDs, webhook secrets or webhook URL paths (often tokens).
  Who caused an event is kept on the outbox row, outside webhook payloads.
  Turning an alert off needs a signed-in session: there are no unsubscribe
  tokens in emails. Test emails go only to the caller, one a minute.
- Residual: an alert reveals rollout state to whoever reads the member's
  mailbox, the same information the member sees in the dashboard.
- Residual: control of a mailbox is control of the account. Anyone who can
  read a member's email can reset their password.
- Residual: a queued message holds a live link in PostgreSQL until it is sent
  or abandoned (about 30 minutes at most); the database enforces that sent and
  failed rows have no body. A backup taken in that window contains the link.
- Residual: requesting a reset for an active account does slightly more work
  (one update and one insert) than for an unknown address, a timing
  difference small next to network jitter but not eliminated.
- Residual: an invitation link is valid for 7 days; anyone who receives a
  forwarded invitation can activate the account first. The owner or admin can
  remove the member or issue a new token.

## Instance administrator controls and residual risks (ADR 0018)

- The instance administrator flag is separate from organization roles. All
  `/v1/admin` routes re-check, inside their transaction, that the caller's
  account is active and flagged; API keys and installation credentials are
  refused. Granting it over HTTP needs an existing administrator; the first
  one comes only from server-side commands with database access
  (`bootstrap:owner`, `admin:grant`), never from configuration or the first
  sign-up, and the migration grants nobody.
- At least one active administrator always remains: revoking and disabling
  serialize on an advisory lock and a deferred constraint trigger refuses any
  write that leaves none. An administrator cannot disable their own account.
- Disabling revokes every session (and so every refresh token and access
  token, which are checked against the session per request) and erases
  pending activation and reset tokens; a database check keeps disabled
  accounts free of them. Sign-in reveals `account_disabled` only after the
  right password; otherwise the answer stays `invalid_credentials`.
- Disabling never moves ownership: it is refused while the account is the
  only active owner of an organization, so no organization is left without a
  usable owner by it.
- Administrator-issued reset tokens follow the emailed-reset rules (256-bit,
  SHA-256 hash only, 1 hour, single use, replaced by a newer one, completion
  revokes every session). The token is returned once and is never logged or
  written to the audit log; `user.password_reset_issued` records who issued it.
- Users list and revoke only their own sessions; another user's session id
  answers 404 like an unknown one. Sessions keep the sign-in User-Agent
  (client-supplied, shown only to the session's owner as a label, control
  characters removed, at most 512 characters) and no IP address.
- Residual: an instance administrator can take over any account, including
  every organization owner's, by issuing a reset token and using it. The
  action is audited at instance level and the holder is signed out (and
  emailed with email on), but nothing prevents it. Grant the flag sparingly.
- Residual: the reset token travels through the administrator to the user out
  of band; whoever sees it in that hour can set the password.
- Residual: CI API keys created by a disabled account keep working; they are
  application credentials and are revoked per application.
- Residual: membership changes still count a disabled owner as an owner, so an
  organization owner can be removed or demoted while the only other owner is
  disabled; an instance administrator can enable that account again.

## Enrollment and registration quota controls and residual risks (ADR 0016)

- Enrollment tokens (`sme_…`) carry 256 bits of secret, are shown once, stored
  as SHA-256 hashes and compared in constant time. Only owners and admins
  (`credentials.manage`, user sessions; never API keys) create, list and
  revoke them, each route resolves the tenant through the token's application,
  and creation and revocation are audited without the secret.
- A token is bound to one application and one private channel. Registration
  rejects malformed, unknown, revoked, expired, used-up and other
  applications' tokens with the same 403 `invalid_enrollment_token`, so a
  holder cannot learn more about a token than they already know. It is not a
  bearer credential on any route, cannot name another channel, and does not
  bypass `registrationEnabled`, the per-IP limit or the quota.
- The use limit is enforced by one conditional `UPDATE` in the registration
  transaction and a database check (`use_count <= max_uses`), so concurrent
  registrations cannot exceed it.
- Registration is capped per application per 24 hours
  (`REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY`) after validation, so invalid
  requests spend only the per-IP limit. 429 responses carry `Retry-After`; the
  SDK persists the retry time (capped at 30 hours) and makes no registration
  request before it.
- Offer records are written only by the server from its own selection result;
  clients cannot create, alter or inflate them, and they feed only the funnel
  metric, never rollout gates or security decisions.
- Residual: a token compiled into a distributed build can be extracted by
  anyone who has the build. Expiry, use limits and revocation bound the
  damage; installations it already enrolled stay in the private channel until
  an admin moves or deletes them.
- Residual: an attacker with many IPs can use up an application's daily
  quota and delay genuine new installations for up to a day (existing
  installations are unaffected). Operators can raise the quota; enrollment
  tokens count toward it as well.

## Deletion controls and residual risks (ADR 0019)

- Deleting a channel or application needs `applications.manage` (owner,
  admin) and a user session; deleting an organization needs
  `organization.manage` (owner). The owning tenant is resolved through
  `AccessService` before anything else, so a foreign or unknown resource is
  404 and the slug confirmation (`?confirm=`) is compared only after
  authorization: it cannot be used to probe other tenants' slugs.
- The slug confirmation guards against mistakes (a wrong ID in a script, a
  misclick), not against a compromised owner or admin session.
- Deletion is one transaction under the lock order application → channels →
  releases → rollouts; concurrent writes of children wait and then fail on
  their foreign keys instead of leaving rows behind.
- Releases stay undeletable and artifacts of non-draft releases immutable
  except while a transaction has set `shipmap.purge_application` to their own
  application id. Only the deletion service sets it, after authorization;
  setting it for one application does not unlock another (tested).
- Installation credentials, API keys, incoming-webhook URLs and outbound
  webhook secrets of a deleted application are deleted with it and stop
  working at once. Unsent outbox events and webhook deliveries are dropped,
  so nothing about the application leaves the instance afterwards.
- Residual: deletion is final. A compromised owner session can delete an
  organization and its bucket objects; recovery needs database and bucket
  backups from before the deletion.
- Residual: the audit history of a deleted organization stays in the database
  for the operator; it contains member and API key IDs, slugs and names until
  the operator deletes it.
- Residual: an upload through a presigned URL issued before the deletion can
  still write a staging object for up to `UPLOAD_URL_TTL_SECONDS`; it is an
  orphan that `storage:gc` removes. Download URLs issued before the deletion
  fail once the object is gone.
- Residual: anyone who can run SQL as the application's database user can set
  the purge switch, but such a user can already drop the triggers.

## Residual risks (known from the handover)

- Revocation cannot uninstall an update, invalidate cached artifacts or stop
  already-issued short-lived URLs immediately.
- Offline installations cannot be recalled; recovery defaults to a
  higher-version signed build.
- Telemetry-based rollout gates are operational signals and can be abused by a
  determined client; they are not security controls.
- Local development uses a local S3-compatible RustFS instance and loopback
  HTTP allowances; neither is a production configuration.
