# ADR 0010: Client-side update trust, local state and the MSI adapter

- **Status:** Accepted
- **Date:** 2026-12-15
- **Refines:** ADR 0004 (signing boundary), ADR 0009 (manifest v1)

## Context

M4 delivers the Rust SDK, the updater and the CLI. HANDOVER §10 requires
that the SDK never installs unverified bytes, pins publisher keys, rejects
older versions, never blocks application startup, confirms success on the next
launch, and stores installation identity in app-scoped durable storage, using
OS credential storage "when practical". The first platform adapter is Windows
MSI.

## Decision

### Verification order (`shipmap-updater`)

1. The offer's `keyId` must name a key pinned in the application. Keys sent by
   the server are never trusted.
2. Ed25519 `verify_strict` over the exact manifest bytes, then the canonical
   check (ADR 0009).
3. The manifest must name the configured application, the offered release and
   version, and contain an artifact for the installation's exact target.
4. The version must be strictly newer (SemVer precedence) than both the
   running version and the highest version this installation ever confirmed.
5. The artifact must not exceed the configured maximum size.

Only after all checks does the SDK request `/v1/client/updates/authorize` for a
fresh download URL. The download streams into a new file created with
`create_new` (so an existing file or symlink is never followed), aborts as soon
as it exceeds the signed size, hashes while writing, and is renamed to
`shipmap-<releaseId>.<ext>` only when size and SHA-256 match. The file name is
derived from the validated release UUID, never from server-supplied paths.
`VerifiedArtifact` has no public constructor; adapters accept only that type
and re-hash the file immediately before launching the installer.

### Local state (`shipmap-sdk`)

- One JSON file, `shipmap-state.json`, in the data directory the application
  provides: installation id and credential, highest confirmed version, the
  pending update attempt and a bounded list (32) of completed attempts for
  M5 reporting. Writes are atomic (temporary file, fsync, rename); on Unix
  the file is created with mode 0600.
- **Deviation:** the installation credential is stored in that app-scoped file,
  not in the OS credential store. The credential only authorizes update
  checks for one installation and is not a human identity or a trusted-device
  proof (HANDOVER §5), cross-platform keychain integration would add native
  dependencies to every host application, and an attacker who can read the
  application. OS credential storage remains a possible later addition behind
  the same state interface. It was added in ADR 0017 as the opt-in
  `os-credential-store` feature of `shipmap-sdk`. Without that feature the
  credential stays in this file.
- `ShipmapClient::initialize` only reads and writes this file; it performs no
  network I/O. A pending attempt is resolved there: if the running version is
  at least the attempt's target, the update succeeded and the highest
  confirmed version is raised; otherwise it is recorded as failed.
  When the application is still running and starts an install after
  downloading again, the earlier attempt did not happen either and is recorded
  as failed then; starting the same install twice continues one attempt.
- Every request has connect and total timeouts. Background polling uses
  exponential backoff with jitter (`backoff::next_poll_delay`).
- HTTPS is required; plain HTTP is accepted only for loopback endpoints with
  an explicit development flag.

### Windows MSI adapter

`WindowsMsiAdapter` re-verifies the artifact and starts
`msiexec.exe /i <file> /passive|/quiet /norestart /l*v <log>` with separate
arguments (no shell), without waiting, so the application can exit and let
Windows Installer replace its files. Authenticode signatures on the MSI remain
the external pipeline's responsibility (ADR 0007) and are enforced by Windows;
the manifest signature is an additional layer.

### CLI

`shipmap release publish` computes artifact digests from the publisher's own
files and signs a manifest built from them; it never signs digests reported by
the server. Signing keys are generated locally (`shipmap key generate`, OS
randomness via `getrandom`), written once to a new file and never printed. The
CLI authenticates with `SHIPMAP_API_KEY` and exits with stable codes (0, 2
usage, 3 rejected, 4 server/network, 5 local).

### Synchronous client API (2026-12-16)

The SDK and `download_verified` are blocking (reqwest's blocking client, with
the same connect, request and download timeouts); every public method is a
plain function and the state lock is a `std::sync::Mutex` never held across
network I/O. Applications need no async runtime and run update checks on a
background thread. Async applications call the SDK from `spawn_blocking`;
calling it directly inside an async task is not supported. A transport error
while reading the download body stays a retryable `UpdateError::Http`.

## Consequences

- A compromised server, storage bucket or CDN cannot get an unpinned key,
  another application's release, an older version or altered bytes installed.
  It can still withhold updates or delay them until URLs expire.
- A local attacker who can write the application's data directory can delete
  the state (losing the highest-version record) or replace a verified file
  between re-verification and the installer opening it; both are outside the
  update channel's threat model, and OS code signing still applies to the MSI.
- The MSI adapter was verified by unit tests of the command it builds and by
  re-verification tests; it was not exercised against a real Windows Installer
  run in this repository's automated tests.
- macOS adapters were added by ADR 0013 and Linux adapters by ADR 0014. OS
  credential storage and TUF-style metadata freshness remain future work.

## Alternatives considered

- **Trusting the server-advertised key list:** rejected by ADR 0004.
- **Verifying after rename / in place:** rejected; a partially written or
  wrong file would briefly exist under the final name.
- **OS credential storage now:** deferred as above.
- **Waiting for `msiexec` to finish:** rejected; the running application holds
  the files the installer must replace.
