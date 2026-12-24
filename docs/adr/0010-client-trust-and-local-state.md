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

### Damaged state (2026-12-23)

A state file that cannot be parsed (empty, cut short, filled with zeros) used
to fail `initialize` on every launch, which ended updates for that
installation. Now the file is renamed to `shipmap-state.corrupt.json` and the
client starts from a clean state. The name is fixed, so only the newest
damaged file is kept, for diagnosis. A file that cannot be read, for example
without access, stays an error and is not touched: it may be intact. The
public `state::load` only reads and still reports damage as an error.

Starting clean loses the same as a deleted state file, which this ADR already
accepts:

- the highest confirmed version. The running version is recorded as the
  highest at once, so an offer still has to be newer than what runs. It may be
  older than a version that ran here earlier;
- the freshness floor (ADR 0021). An older but unexpired head is accepted once
  more, until the next valid head sets a new floor;
- the installation. It registers again under a new ID, with the consequences
  listed under "Registered target";
- unsent reports, the attempt in progress and the count of failed installs.

The file is replaced with one rename on every system. The SDK up to 0.1.2
removed it first on Windows, so a reader could find no state, and a crash in
between lost it. `rename` replaces an existing file on Windows too. Under
heavy load Windows may still tell a reader for an instant that the file is
missing (once in some 760,000 reads), so a missing file is looked for three
times before it counts as a new installation.

### Registered target (2026-12-23)

The server picks artifacts by the platform, arch and package type given at
registration, while the client verifies against its build's target. When a
build for another target took over the data directory, every download failed
verification and nothing registered again. The state file now records the
registered target (`registeredTarget`), and an installation whose build has
another one registers again before it checks for an update.

- The old registration stays until the server has accepted the new one. It is
  not used to check or download meanwhile, because it would fetch the other
  target's package and report a failed verification. Unsent reports are sent
  under it first, because they describe that installation. That is best
  effort: reports the server does not take then go out under the new one.
- If the new registration cannot be saved, it is used until the process ends,
  so that a full disk does not register one installation per check. The next
  launch finds the old one in the file and registers again.
- Threads that need a registration at once wait for one another and share it.
- A 429 defers this registration like any other (ADR 0016). Another refusal is
  returned to the application, and the next check tries again.
- `SdkState` is public and not `#[non_exhaustive]`, so the target is not a
  field of it. It is stored next to it in the same file. Code that saves an
  `SdkState` itself, or an older SDK, drops it, and it is then unknown.
- **An unknown target**, as in every state written up to 0.1.2, does not
  trigger a registration, which would spend the registration quota on the
  whole fleet and count every installation twice. The next update check names
  the build's target instead, which `/v1/client/updates/check` has always
  accepted. A valid answer to the check confirms it, or a 400
  `validation_failed` for `platform`, `arch` or `packageType` shows that it
  differs, and only then does the installation register again. No request is
  added for the others.

A new registration is a new installation: another ID, another rollout cohort,
and the old record counts as an installation until it stops looking active.
The client sends the configured channel and enrollment token again, and never
retries without them. It also records that a registration used a token (never
the token), and when the build no longer has one, an update check returns
`SdkError::InvalidConfig` instead of registering. The installation then gets no
updates until a build has a token. That is the safer side: the other way it
would join a public channel, and once a public build is installed there is no
way back to an older version. What the client cannot do:

- tell that an administrator moved the installation, or that an SDK up to
  0.1.2 registered it with a token. It registers in the channel the build
  names, or the default one, and has to be moved again;
- register in a private channel by its name. The server refuses that
  (`channel_not_selectable`), and with a token that is revoked, expired or
  used up it refuses too. The old registration stays, and there are no
  updates until the build names a public channel or has a valid token.

Two builds with different targets that take turns in one data directory
register at every change. They need a directory each.

### What counts as a failed release (2026-12-23)

`update.verification.failed` is terminal and feeds the health gates, which can
pause a rollout for everyone. It is reported for what the server or the
artifact did wrong: digest, size, signature, an oversized body or an HTTP error
status. Local trouble (`UpdateError::Io`, such as a full disk, and
`UpdateError::UnsafeDirectory`) says nothing about the release. It is handled
like a transport error: nothing is reported, and the next download continues
the same attempt.

The SDK keeps offering a release whose install failed. `UpdateOffer::failed_installs`
says how often that happened, and the application decides when to stop
closing itself for it.

## Consequences

- A compromised server, storage bucket or CDN cannot get an unpinned key,
  another application's release, an older version or altered bytes installed.
  It can still withhold updates or delay them until URLs expire.
- A local attacker who can write the application's data directory can delete
  or damage the state (losing the highest-version record) or replace a verified file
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
