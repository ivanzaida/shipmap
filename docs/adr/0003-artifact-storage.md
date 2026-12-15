# ADR 0003: S3-compatible object storage and immutable artifacts

- **Status:** Accepted
- **Date:** 2026-12-15

## Context

Releases contain platform-specific installer artifacts that can be hundreds of
megabytes. Artifact downloads must not pass through the API data plane, and
the storage provider must be replaceable for self-hosting (MinIO, S3, other
S3-compatible services). Integrity and availability decisions must not rely on
provider-specific behavior such as an S3 ETag.

## Decision

- Artifacts are stored in an S3-compatible object store. The application uses
  the standard S3 API; provider-specific features are not required.
- Uploads use a staging object key with a short-lived, scoped presigned URL
  issued only after the caller's permission and release checks. The CLI
  uploads bytes directly to storage.
- Finalization verifies the object's size and SHA-256 digest computed by the
  server (or against a server-verifiable manifest), never trusting the S3
  ETag as a SHA-256 substitute. A failed finalization leaves the release in
  draft state.
- Final artifacts are immutable objects. Published releases and artifacts are
  never overwritten; a corrected build is a new version. Retention and garbage
  collection of unreferenced objects are separate, explicit operations after a
  retention period.
- Update checks and downloads use short-lived presigned URLs. Signed update
  manifests bind the artifact digest and target metadata, not the temporary
  URL. All tenant ownership, release eligibility and revocation checks happen
  before a URL is issued, and authorization is rechecked before install when
  online.
- The API is the only component that signs or issues artifact URLs; the worker
  does not proxy artifact bytes.
- Local development uses a local S3-compatible endpoint (RustFS). That local
  service is an implementation detail of the development stack and not a
  production storage recommendation (see ADR 0008).

## Consequences

- Downloads can be served directly from S3/CDN; the API is not a bandwidth
  bottleneck.
- The storage interface is exercised through the S3 API, so moving from local
  development to a self-hosted MinIO/Ceph or managed S3 service is a
  configuration change.
- Failed or partial multi-target uploads leave drafts; publishing requires the
  configured target coverage to be satisfied.
- Storage verification tests must cover corrupted uploads, wrong sizes/digests,
  replacement attempts and unauthorized URL issuance.

## Alternatives considered

- **Store artifacts on the API filesystem:** rejected for durability, scaling
  and CDN/presigned URL support.
- **Stream through the API:** rejected as a data-plane bottleneck and because
  the handover explicitly requires short-lived presigned URLs.
- **Trust S3 ETags:** rejected; multipart uploads and encryption can make ETags
  unsuitable as a SHA-256 integrity proof.
