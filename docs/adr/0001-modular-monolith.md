# ADR 0001: Modular monolith with a separately deployed worker

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

Shipmap needs an HTTP API, background jobs (rollout evaluation, aggregation
later) and a dashboard. The handover proposes a modular monolith with a
separate worker rather than microservices, and warns against introducing
Kubernetes or distributed systems before measured load requires them.

## Decision

- The API is a NestJS application in `apps/api`. It owns authentication,
  authorization and every invariant that protects releases, rollouts and
  tenant data.
- The worker is a separate process in `apps/worker`, deployed from the same
  repository. As later milestones add job processors, it imports shared
  application services and repositories instead of writing release tables
  directly.
- Shared code is factored into workspace packages as the need appears:
  `@shipmap/contracts` for transport schemas, `@shipmap/domain` for pure rules,
  `@shipmap/database` for persistence. M0 adds only the boundaries proven
  necessary so far.
- PostgreSQL is authoritative. Redis and BullMQ are scheduling/queue
  infrastructure and must never hold state that cannot be reconstructed from
  the database (outbox records, persisted rollout state and job payloads).
- The web dashboard is a static Vite build that talks to the API.

## Consequences

- One deployable codebase and one release cadence; local development runs all
  processes against the same PostgreSQL and Redis.
- The worker cannot bypass API-owned business rules because those rules live in
  shared services/domain modules rather than in HTTP controllers.
- Scaling is still possible by running additional worker or API replicas; no
  service boundary has to be crossed to begin.
- A future split into services is possible but not planned. It requires a new
  ADR and evidence of a concrete scaling or ownership problem.

## Alternatives considered

- **Microservices per concern** (auth, releases, telemetry): rejected for the
  MVP because transactions across tenant-owned invariants would become
  distributed and operational cost would rise without measured benefit.
- **Worker embedded in the API process:** rejected because long-running jobs
  must survive API restarts and deploys, and because job load should not affect
  HTTP latency.
- **Serverless functions:** rejected for the self-hosted deployment target.
