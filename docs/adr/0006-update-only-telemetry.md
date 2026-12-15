# ADR 0006: Update-only telemetry; no product analytics, custom events or crash reporting

- **Status:** Accepted
- **Date:** 2026-12-15
- **Supersedes scope in:** HANDOVER.md §11, the Event entity in §6, and the
  event endpoints in §9

## Context

Shipmap's domain is publishing, distributing and controlling desktop
application updates. The original handover also included product analytics
(application/session events), custom application events, an event-query
dashboard and optional crash reporting. These capabilities pull the product
toward a general product-analytics and monitoring platform: they add arbitrary
client-controlled payloads, privacy and retention obligations, event-explorer
UI and a second ingestion surface that is unrelated to release correctness.

Rollout health gates and release adoption metrics do need a small, trustworthy
record of what the updater did: whether an update was offered, downloaded,
verified and installed, and whether it failed. That is update lifecycle data,
not product usage tracking.

## Decision

- Product analytics, session/usage tracking, custom events and crash reporting
  are removed from Shipmap's scope, API, data model, SDK and dashboard.
- The generic `Event` entity, `POST /client/events/batch`,
  `GET /applications/:appId/events`, the Events dashboard page, the generic
  `track`/`flush` SDK methods and client-supplied event names/properties are
  removed.
- Shipmap retains the minimal **update telemetry** needed to operate updates:
  installation registration (stable installation ID and credential),
  update-check results, and update-attempt reports for the built-in update
  lifecycle states (download, verification, install). Reports use strict
  server-defined schemas, derive application/installation from authentication,
  carry an attempt ID, occurred time, app/SDK version, optional
  release/rollout IDs and a bounded error code, and accept no arbitrary JSON
  properties.
- Update-attempt reports are idempotent and out-of-order tolerant; final
  outcomes are counted once. Rollout health gates and adoption metrics use only
  these update records. Telemetry is an operational signal and never a
  security decision.
- The application-facing SDK has no generic event-tracking API and no crash
  upload. The updater reports its built-in update outcomes automatically;
  applications cannot add event names or properties. Crash reporting and crash
  rate gates are out of scope; crash symbolication remains a non-goal.
- Release metrics remain limited to active installations, version/release
  adoption, update success/failure and pending attempts. The API routes move
  from `/analytics/...` to `/metrics/...`.
- The milestone formerly called "Telemetry, dashboard and analytics" becomes
  "Update telemetry, dashboard and release metrics".

## Consequences

- The data model and API surface shrink; there is no event explorer, custom
  event storage or crash ingestion to secure, retain or migrate.
- Privacy exposure is reduced: no arbitrary event payloads, session tracking,
  stack traces or application-defined properties are collected.
- Rollout gating still works from update attempts, but is limited to what the
  updater observes. There is no product-usage or crash signal to gate on.
- If product analytics or crash reporting is needed later, it should be
  evaluated as a separate product/service integration, not reintroduced as a
  generic event pipeline in Shipmap.

## Alternatives considered

- **Keep custom events as an optional feature:** rejected; optional generic
  ingestion still expands the trust boundary, schema and privacy surface.
- **Keep a generic event store but hide it in the UI:** rejected; the storage
  and API surface remain, and the product still owns analytics data.
- **Keep crash reporting alongside updates:** rejected; crash capture, symbol
  uploads and crash analytics are a distinct domain and were already partly
  excluded by the crash-symbolication non-goal.
