# ADR 0008: RustFS for local S3-compatible storage

- **Status:** Accepted
- **Date:** 2026-12-15
- **Supersedes:** ADR 0005

## Context

Shipmap uses the standard S3 API for artifact storage and needs a working
local S3-compatible endpoint for development, health checks and integration
tests. The handover proposed MinIO for local development, but MinIO's official
public container images are no longer directly pullable (Docker Hub repository
removed; anonymous Quay pulls unavailable), and the replacement first tried,
LocalStack `stable` 2026.11.3, exits on startup without a license token:

```text
License activation failed!
Reason: No credentials were found in the environment. Please set the
LOCALSTACK_AUTH_TOKEN variable to a valid auth token.
```

That behavior makes LocalStack unusable as a dependency that boots from a fresh
clone without an account. RustFS is an Apache-2.0, S3-compatible object store
with official multi-architecture images and a web console, and runs without a
license token for local use.

## Decision

- The local Compose `s3` service runs the pinned `rustfs/rustfs:1.0.7` image
  with credentials taken from the generated `.env` (`S3_ACCESS_KEY_ID` /
  `S3_SECRET_ACCESS_KEY`), data in the `rustfs-data` volume and ports 9000
  (S3 API) and 9001 (console), bound to loopback.
- A one-shot `s3-init` service using the pinned `rustfs/rc:v0.1.38` image waits
  for the RustFS readiness endpoint, then idempotently creates the configured
  bucket.
- Application code continues to use only the standard S3 API through the
  existing `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, credentials and path-style
  settings. No RustFS-specific API is used.
- RustFS is a local development dependency only; it is not a production
  storage recommendation. Production deployments point the `S3_*` variables at
  a supported S3-compatible store (managed or self-hosted) and provision the
  bucket separately.
- Any migration of the local service is an operator-facing Compose change and
  must be covered by `docker compose up` plus the API readiness check.

## Consequences

- A fresh clone with Docker can start PostgreSQL, Redis and S3-compatible
  storage with `docker compose up -d`, without a commercial license token.
- Local state is preserved in named volumes; clearing the volume resets local
  artifacts, and `s3-init` recreates the bucket.
- RustFS is a relatively young project. Its image tag is pinned, upgrade
  cadence should be intentional, and S3 behavior exercised by artifact tests
  must be verified rather than assumed.
- LocalStack remains a viable future choice only if the project adopts the
  required license/account; that would require a new ADR.

## Alternatives considered

- **MinIO images:** rejected because the official public images are not
  available for anonymous pulls.
- **LocalStack:** rejected because the current stable image requires an auth
  token before it starts.
- **SeaweedFS / Garage / other self-hosted S3 services:** credible candidates
  with their own bootstrap and configuration overhead; RustFS was selected
  because it provides the S3 API, a browser console and simple bucket creation
  while remaining self-hosted and license-free for local use.
- **S3 mock only for tests, no local service:** rejected because the MVP
  requires a working local stack and real storage-path tests.
