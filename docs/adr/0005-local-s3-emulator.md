# ADR 0005: Local S3 emulator instead of MinIO containers

- **Status:** Superseded by ADR 0008 (LocalStack requires a license token)
- **Date:** 2026-12-15

## Context

> Superseded: when this ADR was implemented, the pinned LocalStack `stable`
> image exited during startup because no `LOCALSTACK_AUTH_TOKEN` was present.
> Local development therefore moved to RustFS as recorded in ADR 0008.

The handover proposes MinIO for local development as a default, not an
immutable requirement. As of December 2026 MinIO no longer publishes publicly
pullable official container images (its Docker Hub repositories are gone and
anonymous pulls from Quay are no longer available), while Shipmap still needs
an S3-compatible endpoint to exercise artifact storage locally and in
integration tests.

The product's storage contract is the S3 API (ADR 0003), not a particular
server implementation. Production self-hosting can use any supported
S3-compatible store.

## Decision

- Local development and CI use **LocalStack's S3 API emulation** as the
  `s3` service in `docker-compose.yml`. A LocalStack init hook creates the
  configured bucket when the service becomes ready.
- The application still talks only to the standard S3 API through
  `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, credentials and path-style
  addressing. No LocalStack-specific API is used by application code.
- The emulator is for local development and tests only. It is not a production
  storage recommendation and holds no data that matters outside development.
- This decision does not change which S3-compatible service operators use in
  production. It only replaces the local development dependency; if a
  maintained, publicly pullable MinIO image or another lightweight
  S3-compatible service is preferred later, change the compose service and
  supersede this ADR.

## Consequences

- `docker compose up` remains self-contained and anonymous pulls work from
  Docker Hub.
- LocalStack is heavier than a single-purpose gateway and may lag behind S3
  features; integration tests must fail clearly if a required S3 behavior is
  unsupported rather than silently passing against emulation.
- The team must keep the bucket-creation init hook in sync with the configured
  bucket name and region.

## Alternatives considered

- **Retain MinIO images from a third-party mirror:** rejected; supply-chain risk
  and no guarantee of future availability.
- **No local S3 service (tests only):** rejected; developers need a working
  local stack and the MVP acceptance criteria require local boot.
- **Other self-hosted S3-compatible services (SeaweedFS, Garage):** viable
  candidates for production or a future local choice, but each needs its own
  bucket/bootstrap configuration; LocalStack provides the S3 API needed now
  with the least setup.
