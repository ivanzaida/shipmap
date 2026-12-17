# ADR 0012: Email for account flows and alerts

- **Status:** Accepted
- **Date:** 2026-12-17
- **Refines:** ADR 0006 (update-only telemetry), ADR 0011 (crash-tool integration)

## Context

Shipmap sends no email today. That leaves three gaps:

1. **Invitations.** An owner or admin who adds a member with no account gets a
   one-time activation token and has to deliver it by hand (a direct message,
   for example).
2. **Password recovery.** A forgotten password cannot be reset at all: not by
   the person, not by an owner or admin. The next tasks named an instance
   administrator role as the way out.
3. **Alerts.** A health gate or a crash tool's incoming webhook can pause a
   rollout at any hour, and nobody learns about it until they open the
   dashboard or have wired an outbound webhook to their chat tool.

Shipmap is self-hosted, so it cannot depend on one email provider, and it must
keep working where nobody configures email.

## Decision

### 1. Transport: SMTP only, optional

- The API and worker send through SMTP with `nodemailer`, configured by
  `SMTP_URL` (`smtp://` with STARTTLS or `smtps://`), `MAIL_FROM` and
  `PUBLIC_URL` (the dashboard origin that links point to). Every provider worth
  supporting (a company mail server, Amazon SES, Postmark, Mailgun, Gmail)
  offers SMTP, so no provider SDKs are added.
- **Email is off unless all three are set.** With email off, Shipmap behaves as
  today: activation tokens are delivered by hand and there is no password
  recovery. The dashboard asks the API whether email is on and shows only the
  flows that work.
- TLS is required (STARTTLS must succeed) unless `SMTP_ALLOW_INSECURE=true`,
  meant for a local catcher.
- Local development and tests use Mailpit in `docker-compose.yml` (SMTP on
  1025, web UI on 8025).

### 2. Delivery: a mail queue in PostgreSQL

- Sending never happens inside a request. The producer writes an
  `email_messages` row (kind, recipient user and address, subject, rendered
  text and HTML body) in the same transaction as the change that causes it.
  The worker delivers it with retries: 6 attempts with exponential backoff
  over about 30 minutes for account emails, so a password-reset link is still
  valid when it arrives.
- After delivery, or after the last failed attempt, the body is erased and only
  metadata stays: kind, recipient, status, attempts, last SMTP response and
  timestamps. A database backup taken while a message is still queued
  contains a live link; this residual risk is recorded in the threat model.
- Message bodies, links and tokens are never logged. Redis only schedules the
  job; the table is authoritative.

### 3. Account emails

Transactional; nobody can unsubscribe from them.

| Kind                    | Sent when                                                             | Contains                                                            |
| ----------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `invitation`            | A member is added and has no account; an activation token is reissued | Organization, role, who added them, an activation link valid 7 days |
| `added_to_organization` | A member is added who already has an account                          | Organization, role, who added them, a sign-in link                  |
| `password_reset`        | Someone asks to reset the password of an active account               | A reset link valid 1 hour                                           |
| `password_changed`      | A password is changed by any means                                    | When, and what to do if it was not them                             |

**Links carry the token in the URL fragment** —
`<PUBLIC_URL>/activate#token=…` and `<PUBLIC_URL>/reset-password#token=…` — so
browsers never send it in a request and it does not reach server, proxy or
analytics logs. The page reads the fragment, removes it from the address bar
with `history.replaceState` and submits it in the request body. Pasting the
token by hand keeps working, and the dialog that shows an activation token
once to the owner or admin is unchanged.

**Password reset:**

- `POST /v1/auth/password-reset` with an email always answers `202`, whether
  or not an active account has that email, so the endpoint cannot be used to
  find accounts. It is rate limited to 3 requests per email and to the
  sign-in limit × 10 per network address in each sign-in rate-limit window. For an active account it stores a new token (32 random bytes, kept
  as a SHA-256 hash, valid 1 hour, single use) and replaces any earlier
  unused one. Pending accounts get nothing; they need a new activation token.
- `POST /v1/auth/password-reset/complete` with the token and a new password
  sets the password, signs out every session of the account, queues
  `password_changed` and clears any other pending reset. A wrong, used or
  expired token gets one answer. Like a password change in Account it writes
  no organization audit entry, because an account spans organizations.
- Control of the mailbox is control of the account. That is the usual trade-off
  for self-service recovery; operators who do not accept it leave email off.

### 4. Alerts

- Alerts are a **fan-out of events Shipmap already produces** to members who
  asked for them, never a new event pipeline and never product or crash data
  (ADR 0006). The sources are outbox events (for example `rollout.paused` by a
  health gate or an incoming webhook, `rollout.completed`, `release.revoked`)
  and a few operational conditions Shipmap itself owns (an outbound webhook
  that keeps failing, an API key about to expire).
- Recipients are only members of the organization, at the email of their
  account. Each member chooses per application and event; owners and admins
  start subscribed to rollout pauses. Permission is checked again when the
  message is queued, so a removed member or a lost role stops alerts.
- Outbound webhooks stay the way to reach chat tools.

Built as follows (the alerts milestone):

- **Alerts:** `rollout.paused`, `rollout.completed`, `rollout.stopped`
  (cancelled), `rollout.started` (started or scheduled), `release.revoked`
  (revoked or withdrawn from a channel), `release.published`, and for
  `credentials.manage` roles `api_key.expiring` and `webhook.failing`. The
  other alerts need `releases.read`. Owners and admins start with
  `rollout.paused` and both operations alerts on; everything else starts off.
  Stage advances are not alerts. A rollout revoked with its release, or
  cancelled by a withdrawal, is reported only by the release alert.
- **Choices:** `notification_preferences` keeps a member's explicit choices
  per application; a missing row is the role default, so new applications are
  covered. Rows are deleted with the membership or the application. Changing
  them is personal and not audited. `GET`/`PUT
/v1/applications/:appId/notifications[/:alert]` and `POST …/test` (one test
  email a minute) need a user session.
- **Fan-out in the worker:** the outbox row written with each state change
  carries its actor in columns that never reach webhook payloads, and an
  `alerts_processed_at` marker separate from webhook fan-out. Every
  `ALERTS_INTERVAL_SECONDS` the worker locks unprocessed rows, finds the
  recipients (active members whose role allows the alert and whose choice or
  default is on, minus the member who caused the event), renders and queues
  one email per recipient and marks the rows in the same transaction. This
  keeps one code path for the API and the scheduler; the outbox already makes
  the event durable with the change. With email off the rows are only marked,
  so nothing is sent later about the past; the migration marks existing rows.
- **Operational alerts:** API keys are warned 7 days before expiry and on the
  day (within 24 hours of expiring); the stage sent is stored on the key.
  An enabled outbound webhook with a delivery that gave up produces at most
  one alert per 24 hours, stored on the endpoint; the email shows the URL's
  origin only.
- **Links:** `<PUBLIC_URL>/<org>/<app>/<page>`; the dashboard opens these
  addresses (after sign-in if needed) and keeps its address in step.

### 5. What emails never contain

No tracking pixels, no click-tracking redirects, no marketing, no
per-installation data. Plain text with a minimal HTML version; links point
only to `PUBLIC_URL`.

## Consequences

- Invitations and password recovery work without an instance administrator
  role when email is configured; with email off nothing changes.
- New configuration (`SMTP_URL`, `MAIL_FROM`, `PUBLIC_URL`,
  `SMTP_ALLOW_INSECURE`), a new table, a worker job and an SMTP egress path.
- Reset links make the mailbox a recovery factor; queued bodies are secrets at
  rest until delivered or given up on, about 30 minutes at most.
- The dashboard needs to know whether email is on before sign-in, so a public
  endpoint reports it (and nothing else about the configuration).
- The sign-in page gains Forgot your password?, Check your email and Set a new
  password, and opens activation links.

## Alternatives considered

- **Provider APIs (SES, Postmark, SendGrid SDKs):** rejected; SMTP covers them
  all without new dependencies per provider.
- **Sending inside the request:** rejected; a slow or failing SMTP server would
  fail sign-up and reset requests, and there would be no retries.
- **Tokens in the query string:** rejected; query strings reach server and
  proxy logs and the `Referer` header.
- **Admin-initiated password reset only (instance administrator role):** still
  useful when email is off, but it does not replace self-service recovery.
- **Alerts through outbound webhooks only:** kept for chat tools, but they need
  a receiver that most small teams do not run.
