# ADR 0016: Enrollment tokens, registration quota and server-recorded offers

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0006 (update-only telemetry), HANDOVER §7 (client
  protocol) and §11 (release metrics)

## Context

Three gaps remained in the client protocol after M6:

1. A private channel only received installations that an administrator moved
   there one by one. Internal testers, pilot customers and staged fleets need
   a way to land in a private channel at first launch without making the
   channel public.
2. Registration is public. It was limited per client IP and application only,
   so a botnet or a misbehaving deployment could grow `installations` without
   bound for an application.
3. Update metrics counted attempts (download, verification, install) but the
   server kept no record of what it offered, so nobody could see how many
   installations were offered a release and how many of those installed it.

## Decision

### 1. Scoped enrollment tokens

- An **enrollment token** belongs to exactly one private channel of one
  application. Owners and admins (`credentials.manage`, user sessions only;
  API keys cannot manage them) create it with a name, an optional expiry
  (`expiresInDays`, 1–365, omitted means no expiry) and an optional use limit
  (`maxUses`, 1–1 000 000). Creating one for a public channel is refused
  (422 `channel_not_private`): public channels need no token.
- The token is `sme_<id>_<256-bit secret>`, returned once at creation. Only
  the secret's SHA-256 is stored, compared in constant time, like API keys
  and installation credentials.
- Registration accepts `enrollmentToken`. A valid token puts the new
  installation into the token's channel; `channel`, if also sent, must name
  that same channel (otherwise 422 `channel_not_selectable`). The use is
  counted with one conditional `UPDATE … RETURNING` in the same transaction
  that inserts the installation, so concurrent registrations can never exceed
  `maxUses`, and a registration that fails later does not spend a use.
- Unknown, malformed, revoked, expired and used-up tokens, and a token of a
  different application, all get the same answer: 403
  `invalid_enrollment_token`. The response never tells which, so a token
  cannot be probed for state without its secret mattering.
- A token grants exactly one thing: a new installation in its channel. It is
  not a bearer credential on any other route, it cannot pick another channel,
  it does not bypass `registrationEnabled`, the per-IP rate limit or the
  per-application quota, and the installation it creates gets an ordinary
  installation credential. The installation records `enrollment_token_id`
  (set to null if the token row is ever deleted) so administrators can find
  what a token enrolled.
- Revocation (`POST /v1/enrollment-tokens/:id/revoke`) is idempotent and stops
  new registrations at once; installations already enrolled stay where they
  are (move or delete them explicitly). Creation and revocation are audited
  (`enrollment_token.created`, `enrollment_token.revoked`); every use updates
  `use_count` and `last_used_at`.
- The SDK takes the token in `ShipmapConfig::enrollment_token`, sends it only
  at registration and never prints it (`Debug` is redacted). A token embedded
  in a distributed build can be extracted; use expiry, use limits and
  revocation accordingly, or give each tester their own token.

### 2. Per-application registration quota

- `REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY` (default 50 000) caps successful
  registrations per application in a fixed 24-hour window, in the same Redis
  fixed-window limiter as `UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY`. It is
  charged only after the request passed validation (application, registration
  enabled, channel or token), so malformed floods spend the per-IP limit, not
  the application's quota. Registrations with an enrollment token count too:
  a leaked token must not be a way around the bound.
- Exceeding it returns 429 `registration_quota_exceeded`. Every 429 from
  registration (this one and the per-IP `rate_limited`) carries `Retry-After`
  with the seconds until the window resets.
- The SDK treats a 429 at registration as "not now": it stores the earliest
  retry time in its state file (`Retry-After` plus up to 25 % jitter, or
  exponential backoff from 5 minutes to 6 hours without the header) and
  returns `SdkError::RegistrationDeferred` without network I/O until then.
  Startup never touches the network, so a refused registration never blocks
  or fails the host application. The stored time is capped, so a wrong clock
  cannot defer registration indefinitely.
- An installation that registers again because its build's target changed
  (ADR 0010, "Registered target") is deferred the same way and keeps its old
  registration meanwhile. Its unsent reports still go out. When its target was
  unknown to the SDK, each check first asks the server about it.
- The trade-off is deliberate: a flood that exhausts the quota delays new
  installations of that application (existing ones keep updating) instead of
  growing the database without bound. Operators raise the quota for large
  fleets.

### 3. Server-recorded offers; no `update.check.completed` events

- **Check completion is not recorded as an event.** The server already
  records every check in `installations.last_seen_at` and `current_version`
  (throttled by `LAST_SEEN_WRITE_INTERVAL_SECONDS`), which is what "active
  installations" and version adoption are computed from. A row or counter per
  check would add a write per request and a hot row per application for no
  metric that the throttled timestamp does not already give.
- **Offers are recorded as a bounded projection, not as events.** When a
  check returns `update_available`, the server upserts one row per
  (installation, release) in `update_offers`: `first_offered_at`,
  `last_offered_at` and the first non-null rollout, exactly as `mergeAttempt`
  keeps the first rollout of an attempt. Repeated checks only move
  `last_offered_at`, and only once per `LAST_SEEN_WRITE_INTERVAL_SECONDS`, so
  the table holds at most one row per installation and offered release, rows
  go with their installation or release, and the worker deletes rows whose
  last offer is older than `UPDATE_ATTEMPT_RETENTION_DAYS`. Authorization
  rechecks (`/updates/authorize`) do not write.
- `update.offered` is **not** an update-attempt state and clients cannot report
  it: the server is the only source of an offer, so the record is exact and
  needs no client trust. `UPDATE_ATTEMPT_STATES`, `mergeAttempt` and the raw
  report table are unchanged.
- `GET /v1/applications/:appId/metrics/funnel` (`metrics.read`, optional
  `releaseId`, `rolloutId`, `windowDays`) returns, per release, the
  installations offered it during the window and how many of exactly those
  started an attempt, succeeded or only failed, counted from the attempt
  projection (`update_attempts`), never from raw reports. Each stage is a
  subset of the previous one, so rates are against `offered` and never exceed
  100 %. Installations offered before this change have no offer row and are
  not in the funnel.
- Offers do not feed rollout health gates or any security decision; gates
  keep using terminal attempt outcomes only (ADR 0006).

## Consequences

- New tables `enrollment_tokens` and `update_offers`, a nullable
  `installations.enrollment_token_id`, and admin routes:
  `GET /v1/applications/:appId/enrollment-tokens`,
  `POST /v1/channels/:channelId/enrollment-tokens`,
  `POST /v1/enrollment-tokens/:tokenId/revoke` and the funnel metric. Each
  resolves its tenant through `AccessService` and is in a cross-tenant probe
  list.
- A check that returns an offer costs one extra indexed upsert; with an
  unchanged row inside the throttle window it updates nothing.
- The SDK's state file gains two optional fields; older files still load.
- The quota is per instance configuration, not per application; a
  per-application override would need a schema change and was not needed.

## Alternatives considered

- **Admin assignment only:** rejected; it does not scale past a handful of
  testers and needs each installation ID copied from a user's machine.
- **Allowing private channel slugs at registration:** rejected; slugs are
  guessable names, not secrets.
- **Signed (stateless) enrollment tokens:** rejected; they cannot be revoked or
  use-limited without server state, which a table gives anyway.
- **Recording every check or offer as a raw event and counting later:**
  rejected; it is the generic event stream ADR 0006 removed, grows with check
  frequency instead of fleet size, and would need its own deduplication.
- **Having clients report `update.offered`:** rejected; the server knows its
  offers exactly, and client reports would be untrusted and duplicable.
