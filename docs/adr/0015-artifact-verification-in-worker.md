# ADR 0015: Artifact verification in the worker

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0003 (artifact storage), ADR 0010 (CLI exit codes)

## Context

Finalizing an artifact used to copy the uploaded staging object to a fresh
immutable key and hash that copy inside the API request. Artifacts may be up
to `MAX_ARTIFACT_SIZE_BYTES` (4 GiB by default), so a finalize request could
run for minutes: long enough for proxies, load balancers and client timeouts
to cut it off, and it ties up an API process on storage I/O. The worker
already runs PostgreSQL-backed background jobs (rollouts, webhooks, email).

## Decision

### States

An artifact is `pending` → `verifying` → `finalized` or `rejected`.

- `POST /v1/artifacts/{id}/finalize` checks that the upload exists and has
  the declared size (one `HEAD`, so a missing or truncated upload still fails
  at once with `409 upload_missing` / `422 size_mismatch`, the latter making
  the artifact `rejected`), then sets `verifying` and returns **202** with the
  artifact. An already finalized artifact returns 200; a verifying one returns
  202 again. A `rejected` artifact can be finalized again (for example after
  a new upload through a still valid URL) or re-declared.
- While an artifact is verifying its target cannot be re-declared
  (`409 artifact_verifying`); it can still be deleted.
- The worker's `ArtifactVerificationJob` runs `verifyDueArtifacts` from
  `@shipmap/database` every `ARTIFACT_VERIFICATION_INTERVAL_SECONDS` (2 s). For
  each verifying artifact, oldest first, it re-checks the staging size, copies
  the staging object to `artifacts/<app>/<release>/<artifact>/<random uuid>`,
  streams that copy through SHA-256 and commits `finalized` (object key, size,
  digest) or `rejected` (`size_mismatch`, `digest_mismatch`,
  `upload_missing`). Both are audited with the system actor
  (`artifact.finalized`, `artifact.rejected`); the request is audited as
  `artifact.verification_requested` with the caller. The staging object is
  deleted after finalization and kept after a rejection.
- Publishing refuses a release with a verifying artifact
  (`409 artifacts_verifying`) or a pending or rejected one
  (`409 artifacts_pending`).

### Claims

A worker claims an artifact (`FOR UPDATE SKIP LOCKED`) by writing a fresh
`verification_token` and `verification_lease_until`
(`ARTIFACT_VERIFICATION_LEASE_SECONDS`, 120 s, renewed every third of it while
hashing). The result commits only under the locks the API uses (release, then
artifact) and only while the row is still verifying with that token.
Otherwise the worker deletes its copy and discards the result. A crashed
worker's claim lapses with its lease and another worker picks the artifact up;
a storage error keeps the claim and retries after
`ARTIFACT_VERIFICATION_RETRY_SECONDS` (30 s). Storage errors never reject an
artifact, only a measured mismatch or a missing upload does.

### Invariants kept

- **Immutability (ADR 0003).** The digest is still computed over a copy at a
  fresh, never-reused key, never over the writable staging object, and the
  ETag is never trusted. The database now enforces it as well: an artifact
  becomes `finalized` only out of `verifying` and only with `size_bytes` and
  `sha256` equal to its declared values, its declaration cannot change while
  it is verifying, new rows start `pending`, and a release can be published
  only when every artifact is finalized.
- **Storage GC.** The staging object of any artifact that is not finalized is
  kept, and while an artifact is verifying every object under its key prefix
  is kept (the worker's copy is unreferenced until the result commits, and
  hashing may outlast the grace period). A copy left by a crashed worker
  becomes collectable after the artifact leaves `verifying` and the grace
  period passes.
- **Bytes and URLs.** The worker reads artifact bytes only to hash them, with
  the same `S3_*` settings as the API. It still never signs or issues URLs and
  never serves bytes; the API remains the only component that does.

### No inline verification

Small artifacts are not verified inside the request. Two paths would double
the states to test and would make clients handle both anyway; the worker
picks a request up within seconds, and the CLI waits for the result. The
protocol is one rule: finalize returns the artifact, and the client polls the
release until no artifact it cares about is `verifying`.

### CLI

`shipmap artifact upload` waits after finalize until the artifact is
finalized, polling `GET /v1/releases/{id}` every `--poll-interval` seconds (2)
for at most `--verify-timeout` seconds (900); `--no-wait` returns the
verifying artifact. `shipmap release publish` first waits, with the same
options, until no artifact of the release is verifying. Exit codes stay as in
ADR 0010: a rejected artifact exits **3** (`code` is the rejection reason,
for example `digest_mismatch`); verification that does not finish in time
exits **4** like any other server-side failure. Network errors while polling
are retried until the deadline. Waiting again is safe: the work continues on
the server.

## Consequences

- Finalize requests are short regardless of artifact size; a release can be
  finalized only while a worker runs. The worker now needs the `S3_*`
  settings (required).
- CI pipelines see the same commands; uploads end when the artifact is
  verified, as before, but may take up to one poll interval longer.
- `Artifact` gains `verifying`/`rejected` and `verificationRequestedAt`; the
  dashboard shows the state as text next to the target until the design
  covers it (a verifying spinner and a rejection reason are the natural
  additions).

## Alternatives considered

- **Keep hashing in the request with longer timeouts:** rejected; proxies and
  clients cut long requests, and an API process should not stream gigabytes.
- **Redis/BullMQ queue:** PostgreSQL already holds the state and the claims;
  a queue would be a second source of truth for the same thing (AGENTS.md:
  Redis is scheduling infrastructure only).
- **A new `GET /v1/artifacts/{id}` to poll:** not needed; the release already
  lists its artifacts, and no new route means no new tenant boundary.
