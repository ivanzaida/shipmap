# ADR 0011: Integration points for external crash-reporting tools

- **Status:** Accepted
- **Date:** 2026-12-16
- **Refines:** ADR 0006 (update-only telemetry)

## Context

Crash reporting is out of scope for Shipmap (ADR 0006, HANDOVER non-goals):
Shipmap never receives crash dumps, stack traces, crash counts or arbitrary
events, and crash rates are not rollout gates (HANDOVER §8). Teams still run a
crash-reporting tool (Sentry, Bugsnag, Crashpad back ends, an in-house
collector) next to Shipmap and need it to work well with staged rollouts:

1. crash reports should carry the release and rollout an installation runs, so
   the tool can tell "crashes in 1.1.0 at 15%" from noise;
2. the tool should learn when releases are published, revoked or rolled out;
3. when the tool sees a crash spike, an operator (or the tool's alert acting
   for them) should be able to stop the rollout from expanding quickly.

ADR 0006 says such needs are met by integrating a separate product, not by a
generic event pipeline in Shipmap.

## Decision

Shipmap offers three integration points and stores no crash data.

### 1. Local update context in the SDK

`ShipmapClient::update_context()` returns synchronously (no async runtime, no
network call) what the
SDK already knows locally: application ID, installation ID, running version,
configured channel, and the release and rollout the running version was
installed from (when Shipmap installed it). The application attaches these values as tags to its own crash
reports. Nothing new is sent to Shipmap. The installation credential is never
part of the context.

### 2. Outbound webhooks

Per application, owners and admins register up to 10 HTTPS endpoints and choose
event types: `release.published`, `release.revoked`, `release.withdrawn`,
`rollout.started`, `rollout.scheduled`, `rollout.advanced`, `rollout.paused`,
`rollout.resumed`, `rollout.completed`, `rollout.cancelled`, `rollout.revoked`.
`held` decisions are not events (they repeat every few minutes).

- **Producer:** every state change writes an `outbox` row in the same
  transaction, including scheduler decisions in `runDueRollouts`.
- **Consumer:** the worker fans outbox rows out to matching endpoints as
  `webhook_deliveries`, then delivers them with retries (exponential backoff,
  9 attempts — the first plus 8 retries — over about 22 hours). Delivery order is not guaranteed; receivers use
  the delivery ID for idempotency.
- **Payload:** event ID, type, time, application and organization IDs, and the
  release / channel / rollout identifiers and states involved. For a pause by a
  health gate it includes the gate's aggregated counts. No credentials, no
  per-installation data.
- **Authenticity:** each delivery carries `Shipmap-Signature:
t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>` with a per-endpoint
  secret shown once at creation. Receivers reject stale timestamps.
- **SSRF:** URLs must be `https` unless `WEBHOOK_ALLOW_INSECURE_HTTP=true`.
  Loopback, private, link-local, CGNAT, unique-local and unspecified addresses
  are refused unless `WEBHOOK_ALLOW_PRIVATE_TARGETS=true`; the check runs on the
  resolved addresses at delivery time (not only at registration), and
  redirects are not followed.
- **Secret storage:** the secret is needed to sign, so it is stored
  retrievably in PostgreSQL (not hashed). Backups therefore contain webhook
  secrets; a leak lets someone forge deliveries to that receiver until the
  secret is rotated. Recorded in the threat model.

### 3. Incoming webhooks

Crash tools send alerts as webhooks in their own format and cannot add an
`Authorization` header, so Shipmap receives them on a URL it issues.

- Incoming webhooks are **typed by the event** they report, not by the
  provider. Today there is one type, `crash_spike`: the sending tool decides
  that crashes crossed its own threshold (for example a Sentry metric alert
  on crash-free sessions) and Shipmap **pauses the running rollout of the
  chosen channel**. Each type has one fixed action; no advance, resume,
  cancel or start can be configured, and new types are added deliberately,
  never as a generic event store. Owners and admins create them per
  application with a name, event type and channel.
- Shipmap returns a URL `/v1/hooks/in/whin_<random>`; the token is shown once
  and stored only as a SHA-256 hash, like API keys. It can be rotated.
- The trigger accepts any body up to 64 KiB and does not parse or store it:
  no crash data enters Shipmap (ADR 0006). Optionally a signature is configured as a
  header name and shared secret; the request must then carry the hex
  HMAC-SHA256 of the raw body in that header, compared in constant time. This
  is provider-neutral (Sentry, for example, sends `Sentry-Hook-Signature`).
- A `crash_spike` call pauses the channel's running rollout with the reason
  `Crash spike reported via incoming webhook "<name>"` (decision actor `incoming_webhook`, audited),
  is idempotent and answers 200 with the event type and `paused`,
  `already_paused` or `no_running_rollout` so senders do not retry. Unknown or disabled tokens
  answer 404, a bad signature 401; calls are rate limited per webhook.

Pausing has the HANDOVER §8 meaning: the rollout stops expanding, but
installations that were already eligible stay eligible and can still be
offered the release. To stop offering it, a person cancels the rollout
(Channels) or revokes the release (Releases); the hook deliberately cannot.

This is a configured operator action, not a health gate: Shipmap does not see
or evaluate crash rates, cannot be made to advance by any external signal,
and a person decides what happens after the pause.

In the dashboard, outbound webhooks (section 2) are presented as **Events**
and incoming webhooks as **Incoming webhooks**, so the two directions are not
confused; the API keeps the name `webhooks` for the outbound ones.

## Consequences

- Rollout-aware crash triage works with any crash tool, and Shipmap's data
  model gains no crash or event store.
- The outbox finally gets its producer and consumer; the worker gains a
  delivery job and an HTTP egress path, guarded against SSRF.
- Webhook secrets become stored secrets that backups must protect.
- An incoming webhook URL is a bearer secret: anyone who has it can pause that
  one channel's rollout (availability only). It lives in the crash tool's
  configuration and may appear in proxy logs, so reverse proxies should not
  log `/v1/hooks/in/` paths; it can be rotated or disabled at any time.
- The hook limits damage (no further expansion) but does not stop offers to
  the already-eligible share; stopping a bad release remains a human decision.

## Alternatives considered

- **Accept crash counts as a gate input:** rejected by HANDOVER §8 and ADR 0006;
  it would reintroduce product-usage signals into rollout decisions.
- **Store crash reports or counts per release:** rejected; that is crash
  reporting.
- **Reuse `releases.publish` keys for crash tools:** rejected; that scope can
  publish, start and advance, far more than an alert needs.
- **A narrow `rollouts.pause` API key scope:** rejected before release; crash
  tools cannot send an `Authorization` header or a Shipmap-shaped body, so an
  issued URL with an optional provider signature is the usable form.
