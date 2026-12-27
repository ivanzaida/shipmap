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
`%SystemRoot%\System32\msiexec.exe /i <file> /passive|/quiet /norestart
REBOOT=ReallySuppress /l*v <log>` with separate arguments (no shell), by
absolute path from the system directory (until 2026-12-27 it was started as
`msiexec.exe` by name), without waiting, so the application can exit and let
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

### Windows MSI path against the real Windows Installer (2026-12-27, issue #1)

Verified on Windows 11 without an administrator against real packages built
with WiX 5 (`crates/shipmap-sdk/tests/windows_msi.rs`, `TEST_WINDOWS_MSI=1`,
and a Windows job in CI). Decisions:

- **No automatic restart:** every command carries `/norestart` and
  `REBOOT=ReallySuppress`. In testing, ordinary programs that held a file the
  package replaces — including a windowed program that refused to shut down
  — were closed by Windows Installer's Restart Manager, also with `/quiet`
  and `/passive`; the install then ended with only the new files and nothing
  pending for the next restart.
  **Residual risk:** Restart Manager can fail to close a holder (a service, a
  process in another session). Windows Installer then falls back to its own
  handling, which can leave files to be replaced at the next restart (exit
  code 3010, pending file rename); the detached adapter does not see the exit
  code. Stopping every known holder and keeping services out of the replaced
  files is the host's and the package's job (README of `shipmap-updater`).
  The test keeps a program open over the update, in both UI modes.
- **Waiting for processes:** `WindowsMsiAdapter::install_waiting_for(artifact,
pids, timeout)` waits until the given processes have exited before starting
  `msiexec` (`PROCESS_WAIT_SECONDS` = 10 minutes, like the macOS and Linux
  helpers; any timeout can be passed). The list is the application's own
  helpers; the host stops them, the calling process exits after the call
  returns and must not be listed (`InstallError::WaitForOwnProcess`). A
  process still running after the timeout ends the call with
  `InstallError::ProcessesRunning` and the installer is not started. `timeout`
  is the deadline for accepting that the processes are gone: the waiting, the
  `tasklist` lookups (a lookup that runs too long is ended; ending it can run
  slightly past the deadline) and filtering the result count against it, and
  artifact re-verification and starting the installer follow. A zero timeout
  looks nothing up and reports every listed process as running. A snapshot of
  `tasklist /NH /FO CSV` is used only when
  every line is a complete five-field process row and it lists this process
  itself; otherwise it counts as "still running", so error text in any
  language can never pass for an empty process list. Process existence is
  read from `tasklist.exe` in the system directory, because the workspace
  forbids `unsafe` and therefore the Win32 API; the system root is taken from
  `%SystemRoot%` only when it is an absolute local path with plain components
  (`C:\Windows` otherwise). `PlatformAdapter::install` is unchanged and does
  not wait.
- **Package requirements** (the README of `shipmap-updater` states them):
  per-user scope, a stable `UpgradeCode`, `MajorUpgrade` with
  `Schedule="afterInstallExecute"`, and opening the new version after
  `InstallFinalize` also for a quiet install. In the test package the default
  `afterInstallValidate` schedule removed the old product before the new
  transaction began, so a failing upgrade left no old version at all (found
  while testing, fixed in `examples/demo-app/package/windows.wxs`); with
  `afterInstallInitialize` the same package restored files and registry
  values on rollback but lost the entry under installed apps. These are
  observations about that package, not rules of Windows Installer for every
  package. `afterInstallExecute` restored everything in a normal and in a
  failing upgrade (exit 1603), provided the WiX component rules are kept:
  stable component GUIDs, and files a later version drops in components of
  their own.
- **A version that installs but does not start** is not covered by Shipmap.
  Windows Installer rolls back a failed installation; a new version that
  crashes at its start is not noticed. The SDK never offers a downgrade and
  nothing runs when the new version does not. This stays the application's
  job (first-start confirmation and its own recovery), with rollout health
  gates, revocation and a fixed release on the server side.
- **Cancelled installs:** `/passive` shows only a progress bar without a
  Cancel control (checked through UI Automation) and `/quiet` shows nothing;
  closing the window or ending the client process did not cancel the
  installation in testing. Windows Installer rolls back a cancelled install
  (1602) the same way as a failed one; the tests exercise the rollback with a
  package whose deferred action fails after its files are copied.
- The outcome stays the SDK's next-launch rule: launching the new version
  reports `UpdateSucceeded` and queues `update.install.succeeded`; launching
  the old one reports `UpdateFailed` and queues `update.install.failed` with
  `not_installed`.

### Review fixes (2026-12-27)

The first independent read-only review found the residual Restart Manager
risk above, a process lookup that trusted any successful `tasklist` output
and was not bounded by the timeout, tests that could pass without proving the
lock and that inferred completion from intermediate state, an unchecked
`SystemRoot`, cleanup skipped when an assertion failed, gaps in the CI
wrapper and Windows-only unit tests not run in CI. The second pass found a
non-portable path expectation in the command test (Unix `join` uses `/`), a
PowerShell property-access bug in the CI wrapper (`$code.tmp`), a lookup
whose result was still accepted after the deadline, a partial stdout read
that could pass for a complete snapshot, a holder's natural expiry and a
reused log that could be taken for the end of an installation, and cleanup
paths that could panic while a test unwinds. The third pass (no high-severity
finding left) found that a missing `LOCALAPPDATA` made the test cleanup
delete a relative directory, that the deadline was checked before filtering
the snapshot, that the passive test checked a log path it had not used, that
the log was read twice after validation, and that public docs still stated
the timeout and Restart Manager guarantees more absolutely than the README.
All were addressed the same day:
snapshot validation and bounded lookups with read errors refused (`wait.rs`),
a validated `SystemRoot` (`adapter.rs`), a portable expectation in
`update_trust.rs`, `${code}.tmp` and atomic publication in CI, test holders
with a ready/release handshake and an expiry record, a fresh log path per
installation with the client's (`MSI (c)`) exit code parsed from it (only 0
accepted; 3010 is a failure), non-panicking cleanup guards for products and
children, the temporary standard-user launch on the Windows runner (with
`DisableMSI` set to 0 there, as Windows Server treats its absence as 1 for
non-administrators) and exit-code checks with a job timeout plus
`cargo test -p shipmap-updater` on Windows, the test cleanup refusing a
relative or missing `%LOCALAPPDATA%` and storing the validated directory,
the deadline checked again after filtering (with the lookup sleep capped by
the remaining budget), the passive test asserting the log path actually
passed to `msiexec`, one log snapshot returned by the wait, and the
qualified wording in the README, this ADR, the adapter docs and the status. A
fourth pass found no high or medium defect left; it asked for the
helper-release test to assert, right after `install_waiting_for` returns,
that the release file exists and the helper has already exited, for XML
escaping of the payload path in the generated WiX, for the strict startup
cleanup to report directory removal errors other than `NotFound`, and for
the last two timeout descriptions (the `wait.rs` module header and the
README) to use the acceptance-deadline wording. All were done the same day.

## Consequences

- A compromised server, storage bucket or CDN cannot get an unpinned key,
  another application's release, an older version or altered bytes installed.
  It can still withhold updates or delay them until URLs expire.
- A local attacker who can write the application's data directory can delete
  or damage the state (losing the highest-version record) or replace a verified file
  between re-verification and the installer opening it; both are outside the
  update channel's threat model, and OS code signing still applies to the MSI.
- The MSI adapter was verified by unit tests of the command it builds and by
  re-verification tests. Since 2026-12-27 the Windows path is also tested
  against the real Windows Installer on Windows 11 without an administrator
  (see above): quiet and passive upgrades, rollback of a failed upgrade, a
  program holding a file open, waiting for processes with a timeout and the
  next-launch reports. Not covered by that suite: an account name with spaces
  and non-ASCII letters (the install path, log path and state directory have
  them), and the new CI job had not run on GitHub when this was written.
- macOS adapters were added by ADR 0013 and Linux adapters by ADR 0014. OS
  credential storage and TUF-style metadata freshness remain future work.

## Alternatives considered

- **Trusting the server-advertised key list:** rejected by ADR 0004.
- **Verifying after rename / in place:** rejected; a partially written or
  wrong file would briefly exist under the final name.
- **OS credential storage now:** deferred as above.
- **Waiting for `msiexec` to finish:** rejected; the running application holds
  the files the installer must replace.
