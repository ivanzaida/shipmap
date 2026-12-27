# Implementation status

Last updated: 2026-12-27

## Current milestone

**M6 — Automatic rollout and hardening: complete. All MVP milestones (M0–M6)
are implemented.**

Everything passes against real PostgreSQL and RustFS; the automatic rollout
path was additionally exercised end to end with the real worker and checked
in a browser. Remaining gaps are listed under "Not verified / known gaps".

## Preparing v0.2.1 — Release history in update offers (#2)

Update checks include publication time and bounded release history (ADR 0025).
History reuses approved releases from the channel snapshot and retains only
the newest 50 entries plus one to detect omissions. The shared response schema
requires all three fields. The SDK accepts older offers and the demo shows
changes as text. Local checks passed for the SDK, contracts and API unit tests.
PostgreSQL and object storage coverage runs in CI.

## Release v0.2.0 (2026-12-27): Windows updates through MSI

### Windows MSI path against the real Windows Installer (issue #1)

- **Adapter (ADR 0010):** `msiexec.exe` is started by absolute path from
  `%SystemRoot%\System32` (the root is used only when it is an absolute local
  path with plain components, `C:\Windows` otherwise); the command always
  carries `/norestart` and `REBOOT=ReallySuppress`. New
  `WindowsMsiAdapter::install_waiting_for(artifact, pids, timeout)`: waits until
  the given processes have exited (`PROCESS_WAIT_SECONDS` = 10 minutes) before
  starting `msiexec`. The calling process must not be listed
  (`InstallError::WaitForOwnProcess`); a timeout returns
  `InstallError::ProcessesRunning` and starts nothing. `timeout` is the
  deadline for accepting that the processes are gone: the waiting, the
  `tasklist` lookups (a lookup that runs too long is ended; ending it can run
  slightly past the deadline) and filtering the result count against it, and
  re-verification and starting the installer follow. A zero timeout looks
  nothing up. A `tasklist /NH /FO CSV` snapshot
  is used only when every line is a complete five-field process row and it
  contains this process itself, so localised error text cannot pass for an
  empty list. Process existence is read from `tasklist.exe` in the system
  directory, because the workspace forbids `unsafe`. `PlatformAdapter::install`
  is unchanged.
- **Decisions (ADR 0010):** in testing, ordinary programs holding a file in
  use — including a windowed program that refused to shut down — were closed
  by Windows Installer's Restart Manager, also with `/quiet` and `/passive`,
  and the installer never restarts the computer. Residual risk,
  recorded as the host's job: a holder Restart Manager cannot close (a
  service, another session) can leave files to be replaced at the next
  restart (exit 3010), which the detached adapter cannot see. A version that
  installs but does not start is the application's job (the SDK never
  downgrades); `/passive` has no Cancel control and `/quiet` none, so a
  cancelled install (1602) would roll back like a failed one; the tests
  exercise the failed-install rollback, not cancellation.
- **Package:** `examples/demo-app/package/windows.wxs` now uses
  `MajorUpgrade Schedule="afterInstallExecute"`. In the test package the
  default `afterInstallValidate` a failed upgrade had removed the old product
  and left nothing behind; `afterInstallInitialize` restored files and values
  but lost the installed-apps entry (observations on that package, not rules
  for every package); `afterInstallExecute` restored everything, with the
  usual WiX component rules (stable component GUIDs, removed files in
  components of their own). `crates/shipmap-updater/README.md` states what a
  package needs: per-user scope, one upgrade code, `MajorUpgrade` with that
  schedule, and opening the new version after `InstallFinalize` also with
  `/quiet`. The SDK README points to it.
- **Tests:** `wait.rs` unit tests (complete snapshots, malformed, empty,
  foreign-owner and localised output refused, waiting, timeout, zero timeout)
  and `update_trust.rs` (command with an absolute system path and
  `REBOOT=ReallySuppress`, validated `SystemRoot`, tampered file with the
  waiting adapter, refusing other systems), all on Windows; new
  `crates/shipmap-sdk/tests/windows_msi.rs` (`TEST_WINDOWS_MSI=1`, WiX 5 on
  PATH) builds per-user MSIs at test time. A test holder reports readiness
  and is released explicitly, and records in a file when its own time limit
  runs out (a test never accepts that as the end). Every installation uses a
  log path of its own; it counts as finished when its `msiexec` verbose log
  ends, and the exit code is the last client (`MSI (c)`) `MainEngineThread is
returning N` line (parser fixtures for 0, 3010, 1603, server-only and
  missing). Only 0 is accepted (3010, success with a restart pending, fails
  the test):
  - quiet upgrade 1.0.0 → 2.0.0 through the SDK with a mocked server: files,
    HKCU version and one installed-apps entry; the state directory has spaces
    and non-ASCII letters; the UTF-16 log names the product; the next launch
    reports `UpdateSucceeded` and the four attempt reports arrive;
  - passive upgrade with spaces and non-ASCII letters in the install path
    and log path;
  - a failing package (deferred action after `InstallFiles`) is seen writing
    its files, ends with 1603 and is rolled back completely to 1.0.0 (files,
    registry, single installed-apps entry, no `.rbf` or pending rename); the
    next launch reports `UpdateFailed` and queues `update.install.failed` with
    `not_installed`;
  - a program keeps `app.txt` open through the update, in both UI modes:
    Restart Manager closes it without its own 120 s limit running out, only
    2.0.0 is in place, no restart pending;
  - `install_waiting_for`: a missing pid starts at once, the own pid is
    refused, a helper is confirmed released and already exited when the
    adapter returns, and a helper still running at the timeout yields
    `ProcessesRunning` with no `msiexec` log written (the installer was not
    started);
  - products and holders are removed by guards also when an assertion fails;
    cleanup paths do not panic (a panic while unwinding would abort the test)
    and refuse a relative or missing `%LOCALAPPDATA%`.
- **CI:** new `Windows MSI` job on `windows-latest` (WiX 5 installed
  machine-wide into `%ProgramData%`; `cargo test -p shipmap-updater` runs the
  Windows-only updater tests; the suite runs as a temporary standard local
  account without administrator rights, which is removed again; the wrapper's
  exit code (written atomically) is checked, 20-minute job timeout; the suite
  refuses a token whose Administrators group is enabled). The integration
  suite's executable is located through cargo's JSON messages (newer cargo no
  longer puts it in `target/debug/deps`). What the job had to do for the
  hosted runner, found while tagging `v0.2.0` and fixed the same day (the tag
  was moved to the fixes, as nothing had been published yet):
  - an unused constant off Windows failed Ubuntu clippy;
  - the executable was looked for in the wrong directory;
  - de-elevating the administrator's own token does not work there:
    `runas /trustlevel` gives a restricted token under which `msiexec` returns
    1625, and `schtasks` with `/rl LIMITED` still gets the administrator's
    token (the runner's UAC setting does not split it);
  - the runner is Windows Server, where an absent `DisableMSI` policy counts
    as 1 and Windows Installer rejects installations by users without
    administrator rights (1625, "Non-assigned apps are disabled for non-admin
    users"). The job sets `HKLM\SOFTWARE\Policies\Microsoft\Windows\Installer\DisableMSI`
    to 0 for its lifetime, as Microsoft documents for that default, so the
    standard user can install per-user packages as on a client Windows.

  The Windows job then passed on the runner (a `workflow_dispatch` run on
  `main`, 2026-12-27). `Images` waits for it. A failing install prints the
  tail of the `msiexec` log.

- **Review fixes:** four independent read-only reviews (Codex on
  gpt-6.3-astra) found the residual Restart Manager risk, the unchecked and
  unbounded `tasklist` lookup, the lock test that could pass without proving
  the lock, completion inferred from intermediate state, the unchecked
  `SystemRoot`, cleanup skipped on failure, CI wrapper gaps and Windows-only
  tests not run in CI; the second pass found a non-portable expectation in
  the command test (Unix path separator), a PowerShell property-access bug in
  the CI wrapper, a lookup still accepted after the deadline, partial stdout
  reads passing for a snapshot, natural holder expiry and reused logs, and
  panicking cleanup; the third pass found the relative cleanup directory
  without `LOCALAPPDATA`, the deadline checked before filtering, the passive
  test checking a log path it had not used, a second log read after
  validation, and doc wording that overstated the timeout and Restart
  Manager; the fourth pass found no high or medium defect and asked for the
  helper-release test to prove the ordering (release file present and the
  helper already exited right after the call returns), XML escaping of the
  payload path in the generated WiX, strict startup removal errors and two
  left-over timeout descriptions. All were addressed the same day (ADR 0010,
  "Review fixes"). The
  absolute guarantee against mixed files for a holder Restart Manager cannot
  close is not something the detached adapter can give; it is documented as
  the host's and package's responsibility.
- **Verified here:** Windows 11, non-elevated: the suite passed 7 of 7 in
  about 62 s (started from a copy outside the workspace, because this
  development environment labels files Low integrity and Windows Installer
  refuses such a client with 1601); `cargo test --workspace` passes (CLI 14,
  SDK 32 + 42 client flow, updater 40 + 18; the five installer tests of
  `windows_msi` skip without the variable, its two fixtures run always); `cargo fmt --check` and
  `cargo clippy --workspace --all-targets -- -D warnings` are clean.
- **Not verified:** the new CI job has not run on GitHub; a Windows account
  name with spaces and non-ASCII letters (paths, log and state directory
  have them; creating such an account needs an administrator); cancellation
  through a real UI; a holder that Restart Manager cannot close (a service or
  another session; needs an administrator to set up, documented as the
  host's risk); a real application's package other than the demo recipe and
  the test packages.

## Release v0.1.3 (2026-12-24): release notes, SDK fixes, license

### Release notes in the application (ADR 0025)

- An update offer carries the notes of the offered release, and
  `UpdateOffer::notes()` gives them to the application, which shows them as it
  likes. They are not signed, so they must be shown without HTML. Notes of
  releases published before this change reach clients too.
- `shipmap release create --notes-file CHANGES.md` reads them from a file.
- The dashboard shows the notes of every release (Releases, column Notes) and
  edits those of drafts in a formatted editor with a Markdown mode. Notes it
  could not keep open as Markdown, and it says so when Markdown cannot express
  what it shows. The text stays when saving fails or when the release was
  published meanwhile. Design: `design/design.pen`, row Releases.
- Notes that someone else saved meanwhile are not overwritten: the API answers
  409 `notes_changed`, and the dashboard shows both texts and asks which stays.
- Notes that are being written stay in the tab when the session ends or the page
  is reloaded, and open again after signing in to the same account.
- A server that fails or cannot be reached no longer signs people out of the
  dashboard; only a rejected refresh token does.
- `apps/web` has its first tests (Vitest), for the conversion, for showing
  hostile notes, for the dialog and for the session; `npm test` runs them.

**Verified on Windows** with a throwaway PostgreSQL, RustFS and Redis: a file
with Markdown, HTML and Cyrillic goes through the CLI, the API and the SDK
unchanged (M4 end-to-end suite). An independent review found 15 defects in the
first version, among them text and formatting lost in the conversion; all are
fixed, and the conversion then kept 18,000 random documents. In a browser
against a real API: viewing, typing, shortcuts, links, pasting from a page,
saving, a failed save, a release published while editing, notes that are too
long, notes with a table, and a viewer's read-only access. After the review
fixes the browser check covered nested items, links, saving and opening again,
and the new notice, and then a conflict with another edit and a session that was
revoked while writing; the dialog tests cover the rest. Tests: 271 API and 8
end-to-end, 53 database, 38 worker, 284 domain, 9 contracts and 138 dashboard;
Rust: 140, 77 in the SDK with `os-credential-store`.

**Not verified:** macOS and Linux, other browsers than Chromium, and an
application that renders the notes.

**Known limits:** a script that edits notes without `expectedNotesSha256` still
overwrites what others saved. Unsaved text is lost when the tab is closed.

### Seven SDK fixes (ADR 0010)

The public API of 0.1 is unchanged apart from one added method.

- **Damaged state:** a state file that cannot be parsed made `initialize` fail
  on every launch. It is now set aside as `shipmap-state.corrupt.json` (one
  copy) and the client starts clean, with the running version as the floor. A
  file that cannot be read stays an error. The state is replaced with one
  rename on Windows too; 0.1.2 removed the file first, so it could vanish.
  Windows under load can still report the file missing for an instant, so it is
  looked for three times before the client counts as a new installation.
- **Changed target:** the SDK records the target it registered with and
  registers again when the build has another one. The old registration stays
  until the server accepts the new one, and a 429 defers it as usual. State
  written by 0.1.2 has no target: the next update check names it once, and only
  a server that answers "registered with another target" causes a registration.
  A build that no longer has the enrollment token gets an error instead of
  leaving its private channel.
- **Local trouble:** a full disk or a missing download folder is no longer
  reported as `update.verification.failed`, which could pause a rollout for
  everyone. The next download continues the same attempt.
- **Failed installs:** `UpdateOffer::failed_installs()` says how many installs
  of the offered release failed here. The example stops closing the app for a
  release after two.
- **Unrecorded install:** when `begin_install` could not save the state, the
  attempt stayed in memory and was later reported as a failed install that
  never started. It is now recorded only when it was saved.
- **Reports sent twice at once:** two threads sending the same reports could
  drop one queued in between. Only what was sent is removed now.
- **Late 401:** a rejection of an old credential no longer drops a registration
  another thread made since.

**Verified on Windows:** 28 new tests. 21 were seen failing without the fix, at
least one for each bug. An independent review found six defects in the first
version of the fixes, all reproduced by tests and fixed. With a throwaway
PostgreSQL and RustFS and the real API, state written by the published 0.1.2
kept its registration under the same target and registered again once under
another one (checked before the review fixes); 0.1.2 itself got `SizeMismatch`
there. The M4 and M21 end-to-end suites pass with the final code. Rust: 138
tests, 76 in the SDK with `os-credential-store`.

**Not verified:** macOS and Linux, a disk that is really full, a real
installer prompt that is declined, and registering again with a real
enrollment token or in a channel an administrator chose. The Rust jobs of CI
run only on Linux, where the test for the vanishing state file passes even with
the bug.

**Known limits:** registering again gives a new installation ID and rollout
cohort, and the old record counts as active until it ages out. An installation
an administrator moved, or one 0.1.2 enrolled with a token the build no longer
has, lands in the channel the build names or the default one. One that this
version enrolled with a token stays where it is and gets
`SdkError::InvalidConfig` instead of updates until a build has a token. With a
token that is used up or expired it gets no updates either. Two builds with
different targets need a data directory each.

### License (ADR 0024)

- The server, worker, dashboard, CLI and deployment files are under
  AGPL-3.0-only (`LICENSE`); `shipmap-sdk` and `shipmap-updater` stay under
  MIT, and `examples/demo-app` is now under it too. Before this, nobody else was allowed to run the public images.
- Both images now carry the license text and name it in
  `org.opencontainers.image.licenses`; the web image used to name only
  Caddy's. The v0.1.3 images are the first with it.

## Release v0.1.2 (2026-12-23): SDK on crates.io, first deployment, demo app

- **crates.io (ADR 0023):** the tag also publishes `shipmap-sdk` and
  `shipmap-updater`, both under the MIT license, after the images
  (`scripts/publish-crates.sh`). Every CI run packages them. The script was
  tested with stand-ins for `cargo` and `curl`; v0.1.2 is its first real run,
  and the first run of the `Release page` job.
- **Portainer deployment:** `deploy/portainer-stack.yml` runs the published
  images behind an existing Traefik (`docs/deployment.md`, "Portainer"). The
  v0.1.1 images run this way on a server with Let's Encrypt certificates: the
  first real pull and the first real certificates. Both Compose files now name
  every storage and signing variable, because an env file without `S3_BUCKET`
  left the API restarting in a loop. CI validates the new file.
- **Demo app:** `examples/demo-app`, a windowed app on the Rust SDK with its own
  Cargo workspace, tries what the SDK offers: every answer to a check, download
  and install as separate steps, channels, enrollment tokens, signed heads,
  update reports, the OS credential store, the update context, background
  checks, and drills that must be refused.
- **SDK:** `begin_install` ends an earlier attempt as failed
  (`not_installed`) when the update was downloaded again since. That attempt
  was forgotten before and stayed pending in Shipmap forever. Starting the
  same install twice continues one attempt, so it is no failure for a health
  gate.

**Verified on Windows against the deployed server:** an installed MSI updated
itself twice (0.2.0 to 0.3.0 with a progress bar, 0.3.0 to 0.4.0 silently) and
confirmed both on the next launch; a changed file, a key that is not pinned and
a package over the size limit were refused; a missing head and a release not in
the head were refused under `Enforce`, and signed heads accepted; a revoked
release was reported and then replaced; the SDK fix gave the first of two
failed installs its outcome. Rust: 110 tests, plus 5 in the demo app.

**Not verified:** the demo app and its package on a Mac (it only compiles for
`aarch64-apple-darwin`; lurq 0.84.0 to 0.85.1 do not compile there with their
`image` feature, so the app leaves it out), registration with an enrollment
token from the app, and uninstalling the MSI.

## Released: v0.1.1 (2026-12-22)

- Same application as v0.1.0; it adds the published Docker images. Pushing a
  `v*` tag now runs CI and then the Images workflow, which builds
  `ghcr.io/ivanzaida/shipmap-server` and `shipmap-web` (`linux/amd64`), starts
  the Compose stack with them (`scripts/smoke-images.sh`) and pushes them under
  the release version.
- GitHub's registry refused the first push of each new package and took the
  same push of `shipmap-server` on the next run, so the workflow tries each
  push up to three times.
- The Node job starts Mailpit and runs the SMTP suite, which was skipped for
  v0.1.0 (worker 38 tests, none skipped).
- Added after v0.1.1: the `Release page` job creates the GitHub release once
  the images are published (`scripts/release-notes.sh`). Its steps were tested
  locally against a stand-in for `gh`; it first runs on GitHub with the next
  `v*` tag.

## Released: v0.1.0 (2026-12-22)

- The first GitHub release, `v0.1.0`, is on `408cc12`. The CLI has no
  binaries; it is built from the tag. Its images are incomplete: only
  `shipmap-server:0.1.0` was published, so deploy v0.1.1 instead.
- The first run on the tag (2026-12-18, `0ee6d67`) failed in the worker's
  database outage test. On Linux the PostgreSQL driver reports a dropped
  connection without an error code, so the job failure line said only
  `QueryFailedError`. `errorLabel` now also reads the wrapped driver error's
  code and shows three known connection-loss messages; the tag was moved to
  the fix.
- All four jobs passed on GitHub for `408cc12`: Node (651 tests: contracts 9,
  domain 284, database 53, API 270, worker 35 incl. the lifecycle suite), Rust
  (120 tests), Rust end-to-end (8 tests: `m4.e2e`, `m21.e2e`) and Compose
  config.

## Completed after M6: signed, expiring channel heads (ADR 0021, option B)

ADR 0021 is **Accepted** (2026-12-18) and option B is built; deviations from
its design sketch are listed in the ADR's last section.

- **Format and vectors:** `shipmap.head.v1` (canonical JSON as ADR 0009, at
  most 16 KiB and 32 releases sorted by `releaseId`, `expiresAt` at most 90
  days after `issuedAt`, `sequence` 1…2^53 − 1) in an envelope with one or
  two signatures. `docs/test-vectors/head-v1.json` (generated by
  `scripts/generate-head-vectors.mjs`, release key shared with the manifest
  vectors, two test-only freshness keys) covers every client case of the ADR
  plus the server's expected code; the TypeScript domain and the Rust updater
  both verify it. Existing vectors are unchanged.
- **Domain (`packages/domain`):** `head.ts` (parsing, envelope checks,
  `verifyHeadSubmission`, `permittedHeadReleases`, expiry helpers),
  `selectUpdate` input `permitted` and the pure `channelBaseline`; alert
  `channel_head.expiring` and its email; webhook events
  `channel_head.refresh_needed` and `channel_head.expiring`.
- **Database:** migration `AddChannelHeads1798400021000`:
  `signing_keys.purpose` (`release` | `freshness`, fixed by a trigger;
  releases publish only with release keys, also by a trigger),
  `applications.freshness_mode` (`off` default), the immutable
  `channel_heads` history (unique per channel and sequence, only the expiry
  alert stage may move forward, cascades with its channel) and the new
  event and alert values. Up, down and up again verified on a scratch
  database; the down refuses while freshness keys exist.
- **API:** `GET/PUT /v1/applications/:appId/channels/:slug/head`,
  `GET …/heads`, `GET …/head-draft`; every server-side check under the
  channel lock; the current head in every update-check status once one
  exists (no `head` field otherwise, so old SDKs see the old shape); in
  `enforce` only the head's releases are offered and authorized and the
  baseline falls back to the highest approved release the head lists;
  `freshnessMode` on applications (`applications.manage`, audited);
  `purpose` on signing keys; publishing with a freshness key is 422
  `wrong_key_purpose`; `channel_head.refresh_needed` on promote, rollout
  start (which promotes), withdraw and revoke for channels with a head or a
  mode other than `off`; audit `channel_head.published`.
- **Worker:** the alerts job records `channel_head.expiring` for a channel's
  current head 3 days before and on expiry (once each), delivered as webhook
  and, through `fanOutAlerts` and `alertRecipients`, as email.
- **Rust:** `shipmap-updater::head` (pure verification in the ADR order,
  floor per pinned freshness key set and channel, time floor clamped to clock
  - 1 day, `VerifiedHead` without a public constructor) and
    `VerificationPolicy.head`; `shipmap-sdk` `FreshnessPolicy` (`Off` default,
    `Monitor`, `Enforce`), `freshness_keys`, `UpdateCheck::MetadataStale`,
    `freshness_status()`, the persisted floor and `head_seen` ratchet;
    `initialize` refuses a policy without a pinned channel or freshness keys,
    and a key in both roles. CLI `head show|sign|refresh` and
    `release publish --sign-head`.
- **Dashboard:** Channels page "Signed head" panel, freshness mode setting,
  key purpose; plain MUI, **no Pencil design yet**.
- **Docs:** README, OpenAPI, threat model (section "Metadata freshness"),
  operations (refresh cron, expired head, freshness key rotation), AGENTS.md.
- **Tests:** domain `head.test.ts` (vectors server side, parsing, checks,
  expiry) and selection cases; database `channel-heads.integration.test.ts`
  (constraints, triggers, cascade); `m21.integration.test.ts` (12, real
  PostgreSQL + RustFS: purposes, draft, storing, every refusal, rotation with
  two signatures, revoked key, concurrent uploads, heads in check
  responses, enforce narrowing and baseline fallback, mode permissions and
  audit, refresh events, expiry events and alert email, permissions and
  scopes, cross-tenant probes); Rust updater vectors and negatives, SDK
  `client_flow` freshness cases, CLI refresh policy; `m21.e2e.test.ts`
  (CLI signs, refreshes and `publish --sign-head`; an enforcing SDK updates
  only within heads and refuses a missing head, an offer outside the head, a
  replayed older head and an expired head).
- **Checked in a browser** against a scratch API and database: the head
  panel (expiring head, no head, enforce warning), the freshness mode
  setting with its confirmation, and key purposes. Not verified: the head
  history list and drift warnings with real releases in the browser (covered
  by the API tests only), the migration on a large production database, a
  real publisher CI cron.

## Completed after M6: editing rollout plans and audit filters (ADR 0020)

- **Rollout plan edits:** `PATCH /v1/rollouts/:id/policy` (`releases.publish`,
  the same callers as starting a rollout, matching the dashboard design)
  changes the plan of a scheduled, running or paused staged rollout. The body
  holds the stages from the current one on, the gates, an optional reason and
  the `expectedPolicyVersion` / `expectedStage` the editor loaded; passed
  stages are kept from the stored policy. Once started, the current share is
  fixed but its duration may change (still from when the stage was entered);
  a scheduled rollout may change every stage and keeps its start time. The
  edit never moves the rollout (a paused one stays paused); a running one is
  re-timed so the next scheduler check applies the new plan. Rules live in the
  pure `checkPolicyEdit`; the service locks channel → release → rollout like
  `runDueRollouts`. Refusals: 409 `rollout_changed` (stale version or stage;
  details carry status, version and stage), `policy_unchanged`,
  `rollout_not_active`, `rollout_not_automatic`; 400 `validation_failed` with
  every problem as `{path, code, message}` (`too_many_stages`,
  `invalid_share`, `invalid_duration`, `current_share_fixed`,
  `below_current_share`, `not_rising`, `last_not_full`, `invalid_gate`).
  Each edit records an `edited` decision (before → after in its details) and
  an audit entry `rollout.policy_changed`; no webhook event or alert.
  `policyVersion` is now on every rollout and decision.
- **Database:** migration `EditableRolloutPolicyAndAuditApplication1798200000000`
  rewrites `shipmap_rollouts_guard()` to allow only such edits (a real change,
  version + 1, same status, stage, percentage and stage start, passed stages
  unchanged, and the live share unchanged once started) and adds `edited` to
  the decision constraint.
- **Audit filters:** `GET /v1/organizations/:orgId/audit` gains
  `applicationId`, `from` (inclusive) and `to` (exclusive), ISO 8601 with Z or
  an offset, `from` before `to`; no maximum range (the existing
  `(organization_id, created_at, id)` index serves it). Entries gain a
  nullable `application_id` column, written explicitly by every audit call
  (`AuditEntryInput.applicationId` is required) and backfilled by the same
  migration from the entry's resource, or its recorded application or
  channel, unless that application exists in another organization; entries
  of a deleted application (ADR 0019) keep its plain id, so the filter still
  finds them, including `application.deleted`;
  new partial index `(organization_id, application_id, created_at DESC, id
DESC)`. Another organization's application ID matches nothing. Entries now
  return `applicationId`.
- **Tests:** domain `policy-edit.test.ts` (12); `m20.integration.test.ts`
  (13) against PostgreSQL + RustFS: extend/shorten and replace stages with the
  scheduler following the new plan, history and audit with actors and no
  outbox event, gates of a paused rollout (stays paused), every stage of a
  scheduled rollout, stale version or stage, per-field validation codes, every
  other refusal, roles and API-key scopes, cross-tenant 404s, two concurrent
  editors (one 409), an edit racing a scheduler tick (both orders end
  consistent), the database guard by direct SQL, application and time filters
  with paging, and the backfill reproducing what the API wrote. The route is
  in the M3 cross-tenant probe list; the audit `applicationId` probe is in
  M1's.
- **Dashboard (designed by the coordinating session, not built):** the
  Channels "Edit plan" dialog sends `PATCH /v1/rollouts/:id/policy` with the
  loaded `policyVersion` and `currentStage`, marks fields from the 400
  details' `path` / `code`, and reloads on 409 `rollout_changed`; the
  decision history already labels `edited` ("plan edited"). On the Audit log
  page, an application picker and a date range sent as `applicationId` /
  `from` / `to`, and the entry's application taken from `applicationId`
  instead of guessing from details.
- Not verified: the dashboard (no UI change beyond the decision label); the
  backfill on a large production audit table (one `UPDATE` with per-row
  lookups); entries about rows deleted before the migration (e.g. a deleted
  installation) keep a null application unless their details named one.

## Completed after M6: instance administrator (ADR 0018)

- **Data:** migration `1798092000000-AddInstanceAdmin` adds
  `users.is_instance_admin` and `users.disabled_at`, checks that `disabled_at`
  is set exactly while disabled, that disabled accounts hold no activation or
  reset token and that pending accounts are never administrators, and a
  deferred constraint trigger that refuses any write leaving no active
  administrator once one exists.
- **First administrator:** `bootstrap:owner` now makes the bootstrap owner an
  instance administrator; `npm run admin:grant -w @shipmap/api -- --email …`
  (new CLI, needs `DATABASE_URL`) grants it on existing installations and for
  lock-out recovery. No env bootstrap, no first-user rule, and the migration
  grants nobody.
- **Domain:** pure `evaluateDisableUser`, `evaluateInstanceAdminChange` and
  `statusAfterEnable` with unit tests.
- **API (`/v1/admin`, instance administrators only, re-checked in each
  transaction):** list accounts (paged; `q`, `status`, `instanceAdmin`
  filters; each row with memberships and `lastSignInAt`), account detail with memberships and live session count, disable
  / enable, grant / revoke the flag (`PUT` / `DELETE …/instance-admin`), issue
  a one-time password-reset token (`POST …/password-reset`, shown once,
  `resetUrl` when `PUBLIC_URL` is set) and the instance-level audit log
  (`GET /v1/admin/audit`, entries with no organization plus the history of
  deleted organizations, each with `organizationId`). Disabling revokes
  every session and pending token, keeps memberships and history and is
  refused with 409 `sole_owner` (listing the organizations) while the account
  is the only active owner somewhere: no implicit transfer. Also refused: 403
  `cannot_disable_self`, 409 `last_instance_admin`, 409 `user_not_active`.
  Sign-in of a disabled account with the right password answers 403
  `account_disabled`. Audit actions `user.disabled`, `user.enabled`,
  `user.instance_admin_granted` / `_revoked`, `user.password_reset_issued`
  (never the token). `GET /v1/me` reports `user.instanceAdmin`.
- **Own sessions:** `GET /v1/me/sessions` (live sessions, newest first, at most
  200: created, last used, expiry, the User-Agent sent at sign-in (new
  `auth_sessions.user_agent`, cleaned and at most 512 characters), current
  flag; no IP is stored) and `DELETE /v1/me/sessions/:sessionId` (own sessions only;
  another user's id answers 404).
- **Contracts and docs:** `packages/contracts/src/admin.ts`, OpenAPI, README,
  operations (first administrator, runbooks for leavers and lock-out), threat
  model, ADR 0018.
- **Tests:** `apps/api/src/m11.integration.test.ts` (22 cases, one with a deleted organization): permission
  probes on every admin route for an organization owner without the flag, a
  CI API key and anonymous callers; flag grant/revoke including the last
  administrator and the database trigger; disabling (self, sole owner with a
  disabled co-owner, sessions and refresh tokens revoked, sign-in errors,
  memberships kept, activation and reset tokens erased, enable back to active
  or pending); administrator-issued reset (hash only, not in the audit log,
  single use, replaced, expires, signs out every session, refused for pending
  accounts, no link without `PUBLIC_URL`); own sessions (listing scope,
  current flag, sign-in User-Agent kept cleaned and bounded, revoking another user's session answers 404, revoking the
  current one, expired sessions omitted).
- **Not built:** dashboard screens (to come from a Pencil design). Needed: an
  administration area shown when `me.user.instanceAdmin` (accounts list with
  search and status filter; account detail with memberships, sessions count,
  disable/enable with the `sole_owner` organization list, grant/revoke
  administrator, issue reset showing the token/link once; instance audit log)
  and a sessions list with per-session sign-out in the account dialog.
  `apps/web/src/auth/permissions.ts` models organization roles only and needs
  no change; the dashboard should read `me.user.instanceAdmin`.

## Completed after M6: CI end-to-end and worker lifecycle

- **Rust end-to-end suite in CI**: `.github/workflows/ci.yml` has a fourth job,
  "Rust end-to-end", with its own PostgreSQL and RustFS services, a stable Rust
  toolchain and `Swatinem/rust-cache`. It builds the packages, prebuilds the
  `shipmap` CLI and the SDK's `e2e_update` example (so the suite's own
  `cargo build` stays inside its per-command timeout) and runs
  `TEST_RUST_E2E=1 npm test -w @shipmap/api -- m4.e2e`. The Node, Rust and
  Compose jobs are unchanged.
- **Worker lifecycle integration tests** (`apps/worker/src/worker.integration.test.ts`,
  run with `TEST_DATABASE_URL` and `TEST_REDIS_URL`, so also in the CI Node
  job): the worker module starts against real PostgreSQL and Redis; Redis and
  database outages are simulated through a local TCP proxy, never by stopping
  the shared servers; shutdown is checked through `app.close()` and through
  SIGTERM on the compiled worker, plus a startup failure that must exit with
  code 1.
- **Fixes found by those tests**:
  - Nest calls every `onApplicationShutdown` hook at once, so `WorkerRuntime`
    destroyed the database pool under a job run still in flight. Jobs now stop
    their timers in `beforeApplicationShutdown` and wait for runs in flight
    (`JobSchedule`); stopped jobs refuse new runs. After the merge with ADR
    0015 the artifact verification job follows the same pattern, and the
    lifecycle suite passes the worker its `S3_*` settings (`TEST_S3_*` in CI).
  - The Redis client had no `error` listener, hence the
    `[ioredis] Unhandled error event` line on every reconnect attempt. The
    worker now logs one warning per outage and one line when Redis is back
    (`watchRedisConnection`), with the error code only.
  - Shutdown during a Redis outage sent `QUIT` to a client that was not
    connected and left its reconnect timer running. The worker now
    disconnects such a client, and waits (bounded) for a connected one to
    end after `QUIT`.
  - Job failure lines now carry the error code (`Error ECONNREFUSED`, a
    PostgreSQL SQLSTATE) besides the name, or one of three known
    connection-loss messages (since v0.1.0); never any other message.

## CI end-to-end and worker lifecycle verification performed

| Command / check                                                                                                                                                                                                  | Result                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cargo build -p shipmap-cli -p shipmap-sdk --bin shipmap --example e2e_update`, then `TEST_RUST_E2E=1 npm test -w @shipmap/api -- m4.e2e` against a scratch database and bucket (the CI job's steps, on Windows) | Passed: 4 tests                                                                                                                                                                                                                             |
| Worker lifecycle suite against real PostgreSQL and Redis (Windows)                                                                                                                                               | Passed: 8 tests, twice in a row; with either fix reverted the matching test fails                                                                                                                                                           |
| Full AGENTS.md list with the scratch env (`TEST_DATABASE_URL`, `TEST_S3_*`, `TEST_REDIS_URL`, `TEST_SMTP_URL`, `TEST_MAILPIT_URL`, `TEST_RUST_E2E=1`)                                                            | Passed: lint, format, typecheck, build, `npm test` 478 tests (contracts 9, domain 217, database 43, API 176 incl. 4 M4 end-to-end, worker 33 incl. 8 lifecycle), `cargo fmt`, `cargo clippy -D warnings`, `cargo test --workspace` 51 tests |
| Same list after merging main (`446ea95`, ADRs 0014–0017, 0019, 0021)                                                                                                                                             | Passed: `npm test` 524 tests (contracts 9, domain 225, database 45, API 210 incl. the M4 end-to-end suite, worker 35 incl. 8 lifecycle), `cargo test --workspace` 82 tests, lint, format, typecheck, build, fmt and clippy clean            |

The workflow was not run on GitHub from this branch. On the v0.1.0 tag the Rust
end-to-end job first passed there on 2026-12-18 and the lifecycle suite on
2026-12-22. On Windows the SIGTERM test makes the worker raise SIGTERM on
itself (Windows cannot deliver it to another process); the real signal path
runs only on Linux, in CI.

## Completed after M6: Docker images and a Compose deployment (2026-12-18)

- `Dockerfile` with two targets: `server` (API, worker and migrations on
  `node:24-bookworm-slim`, production dependencies only, runs as `node`) and
  `web` (the built dashboard in Caddy). `.dockerignore` keeps secrets,
  dependencies and build output out of the context.
- `deploy/docker-compose.yml` (project `shipmap-stack`), `deploy/Caddyfile`
  and `deploy/.env.example`: PostgreSQL, Redis, RustFS with bucket creation,
  a migration job the API and worker wait for, and Caddy as the only
  published service (dashboard with SPA fallback and security headers, `/v1`
  to the API with `TRUST_PROXY=1`, artifact storage on its own host name so
  presigned URLs keep their signed Host). Guide: `docs/deployment.md`.
- Checked locally (HTTP on port 8088, no real TLS): images build, migrations
  run, `/readyz` is ok, the owner is bootstrapped in the stack, the CLI
  uploads through the storage host and publishes, the worker verifies, and
  the SDK example installs 2.0.0 with the published bytes. CI's Compose job
  also validates the deployment file.

## Completed after M6: fixes from the ADR 0021 review (2026-12-18)

An independent read-only review of the signed channel heads found the client
and the routes sound, and the CLI signing side steerable by a compromised
server. Fixed (ADR 0021, deviation 12):

- **CLI signer state (high).** `head sign`, `head refresh` and `release
publish --sign-head` keep a state file of the last head each signer stored
  per channel and refuse a server head that is older, different at the same
  sequence or missing; without a record an expired head needs
  `--accept-current-head`. A channel's first head needs `--first-head`
  (`publish --sign-head` then lists only the published release).
- **Explicit additions (medium).** `refresh` adds only `--add` releases (or
  all with `--allow-changes`) and reports the rest; `publish --sign-head`
  adds only its release.
- **Server sequence (low).** `channel_head_sequences` (migration
  `AddChannelHeadSequences1798500000000`) keeps the highest accepted sequence
  per application and slug across channel deletion;
  `POST …/channels/{slug}/head/reset-sequence?confirm=<slug>` (owners and
  admins, audited) recovers a jammed one.
- **Expired heads (low).** In `enforce` the server offers nothing from an
  expired head.
- Tests: CLI unit tests (replayed, different and hidden heads; expired head
  without a record; additions only as asked; state file round trip), three
  new `m21` integration tests (expired head in enforce, sequence kept across
  recreating a channel, reset permissions/confirmation/audit) and the reset
  route in the cross-tenant probes, and the `m21` end-to-end suite (the CLI
  refuses to sign on from a replayed older head and from an expired head
  without a record). Disabling each fix fails its test.
- Not changed (recorded as residual): removals rely on the server reporting
  them; an offer held in memory is not re-checked against the head's expiry
  before download; the dashboard has no reset button (API only).

## Completed after M6: abuse limits from the security review (2026-12-18)

- Activation and password-reset completion: `LOGIN_RATE_LIMIT_ATTEMPTS` × 10
  per client address and window (shared), and the token is looked up before
  the new password is hashed, so wrong tokens cost no Argon2 work.
- Invitation email (adding a member, re-inviting): with email on, at most
  `INVITATION_EMAIL_RATE_LIMIT_PER_HOUR` per organization (default 50) and 5
  per address per hour; a refused request rolls back and answers 429 with
  `Retry-After`.
- Webhook pings: `WEBHOOK_PING_RATE_LIMIT_PER_HOUR` per webhook (default 20).
- Suite `m13-abuse-limits.integration.test.ts` (4 tests, including a spy that
  no password is hashed for unknown tokens); disabling each limit, or hashing
  before the lookup, fails its test.

## Completed after M6: fixes from the security review (2026-12-18)

An independent read-only review (one high, three medium and five low
findings) led to these fixes; the low findings remain open (see known gaps).

- **Invitation takeover (high), ADR 0022.** An account must prove its mailbox
  before a second organization can add it: `users.email_verified_at` is set by
  an emailed activation or password reset, the bootstrap owner or an instance
  administrator (`POST /v1/admin/users/:userId/verify-email`, Administration →
  Confirm email…). Tokens shown to whoever added the member or issued by an
  administrator do not count (`activation_token_disclosed`,
  `password_reset_via_email`). Other organizations get 409
  `account_unverified`. With email on, add and reissue no longer return the
  activation token. Migration `AddEmailVerification1798300000000` treats
  existing active accounts as proven and existing pending ones as disclosed.
  Suite `m12-mailbox.integration.test.ts` (7 tests: the takeover with email
  off, a disclosed pending account, administrator confirmation and its 403,
  an administrator-issued reset is no proof, emailed activation and reset are,
  no token in responses with email on); removing the rule fails 4 of them.
- **Per-IP limits behind a proxy (medium).** `TRUST_PROXY` (`false` by
  default, a hop count, or addresses, CIDR ranges and `loopback` /
  `linklocal` / `uniquelocal`; `true` refused) sets Express `trust proxy`.
  Tests: environment parsing and `trust-proxy.test.ts` (ignored without a
  trusted proxy, taken from a trusted one, spoofed leftmost entries ignored).
- **Health gates from one installation (medium).** A stage sample is one
  installation, by its latest outcome in the window, and only installations
  the server offered the release (`update_offers`). Two new scheduler tests:
  50 attempts from one installation hold, and 20 installations never offered
  the release hold.
- **deb/rpm swap before the root install (medium), ADR 0014 amended.**
  `pkexec` runs a fixed root helper that copies the package into a
  root-only directory, checks the signed SHA-256 and installs the copy; a
  mismatch exits 73 and is reported as `DigestMismatch`. The helper's tests
  (installs the checked copy, refuses a swapped file before the package
  manager runs) passed on Linux (WSL Debian 12), with the whole updater suite.

## Completed after M6: dashboard for instance administration, sessions and rollout plan edits

- **Instance pages** live under `/-/` (no organization slug can start with
  `-`): `/-/admin/users` and `/-/account`, kept in the address bar like the
  organization pages and opened directly after sign-in.
- **Administration** (`pages/AdminPage.tsx`, sidebar item for instance
  administrators only): every account with name, admin tag, memberships,
  status and last sign-in; search (`q`) and All / Active / Pending / Disabled
  / Administrators; a row menu per state (own row: Your account; disabled:
  Enable; pending: Disable; active: reset link, make or remove administrator,
  disable); the disable dialog with what happens and the refusals
  (`sole_owner` naming the organizations, `last_instance_admin`); the
  one-time reset link with its expiry; the guide and the first-admin command.
  Without the flag the page explains it is for administrators (the API
  answers 403).
- **Your account** (`pages/AccountPage.tsx`): own sessions with a device
  label from the stored User-Agent, signed in and last active, Sign out per
  session and Sign out other sessions, and the password row. The account
  menu now has Your account, Change password… and Sign out; the password
  dialog only changes the password. Signing in to a disabled account shows
  that it is disabled (`account_disabled`).
- **Edit policy** (`pages/EditRolloutDialog.tsx`) on scheduled, running and
  paused staged rollouts for publishers and up: passed stages locked, the
  current stage's share fixed, "was …" beside changed values, an optional
  reason, the change count and time to 100%; it sends
  `expectedPolicyVersion` and `expectedStage`, shows the API's per-field
  problems and, for `rollout_changed`, offers Reload. The decision history
  describes an `edited` decision by its changes and reason.
- **Verified in a browser** against the demo stack at 1440 px: the
  Administration deep link after sign-in, disabling and enabling an account,
  a reset link, Your account with Sign out and Sign out other sessions, and
  an edit of a running rollout (card, next check and history updated). Not
  seen in a browser: the sole-owner and last-admin refusals, granting and
  removing the administrator flag, the not-an-administrator page, the
  disabled sign-in message and a `rollout_changed` conflict.

## Completed after M6: dashboard for enrollment tokens and deletion

- **Design:** `design/design.pen` rows "Settings — enrollment tokens" and
  "Deleting channels, applications and organizations" (screens, states, page
  maps), approved before porting.
- **Enrollment tokens** (`pages/settings/EnrollmentTokenSettings.tsx`): a
  section under Channels on Settings · Channels for owners and admins
  (`credentials.manage`): table with name and creator, channel, uses, expiry,
  last use and status; New token (name, a private channel, 7 / 30 / 90 days,
  1 year or never, a use limit or No limit) and the token shown once with the
  SDK line; Show installations and Revoke in the row menu; notes for no
  private channel, no tokens yet and closed registration. Installations shows
  "Enrolled with …" as a removable filter (`?enrollmentTokenId=`) and "via
  token …" under an enrolled installation's channel.
- **Deletion** (`pages/settings/DangerZone.tsx`): Danger zone on Settings ·
  General (Delete application for owners and admins, Delete organization for
  owners) and, for an organization without applications, under its
  Applications list; Delete channel… in the channel row menu (off for the
  default channel). Each dialog lists what goes and what stays, refuses a
  channel with a scheduled, running or paused rollout, and needs the slug
  typed; the toast uses the API's counts, a warning one when storage was not
  fully purged. Deleting the current application opens Applications;
  deleting the organization switches to the next one. Toasts gained a warning
  tone; the API client gained `delete` for responses with a body.
- **Verified in a browser** against the demo stack at 1440 px: creating a
  private channel and a token (dialog, shown-once token, row), Show
  installations with its filter, the disabled delete on the default channel,
  the active-rollout refusal on Beta, deleting a channel with a token
  (installations moved, token gone), deleting a scratch application and a
  scratch organization. Not seen in a browser: an installation enrolled by a
  token (the "via token" line), revocation, and storage leftovers.

## Completed after M6: deleting organizations, applications and channels (ADR 0019)

- **Rules (ADR 0019):** hard delete, immediately, in one transaction; the
  request echoes the slug (`?confirm=<slug>`, else `422
confirmation_mismatch`, checked after authorization). Channels and
  applications need `applications.manage` (owner, admin), organizations
  `organization.manage` (owner); API keys get `403 user_credentials_required`.
- **Channel** (`DELETE /v1/channels/{id}`): refuses the default channel
  (`409 default_channel`) and a scheduled, running or paused rollout
  (`409 active_rollout`, pure `evaluateChannelDeletion` in the domain).
  Installations move to the default channel; finished rollouts with their
  decisions, promotions and the channel's incoming webhooks are deleted;
  releases stay. Audited as `channel.deleted`.
- **Application** (`DELETE /v1/applications/{id}`): locks application →
  channels → releases → rollouts, then deletes rollouts (running ones too),
  promotions, telemetry, installations, artifacts, releases, signing keys, API
  keys, outbound and incoming webhooks, notification preferences, the
  application's outbox events, channels and the application
  (`purgeApplicationRows`). After the commit its objects are deleted through
  `ArtifactStorage` (`purgeApplicationObjects`: the two key layouts
  `storage:gc` knows, no grace period); failures leave orphans for
  `storage:gc` and are reported as `storage.complete: false`. Audited as
  `application.deleted` (snapshot and counts) and
  `storage.application_purged`; the audit history stays.
- **Organization** (`DELETE /v1/organizations/{id}`): every application as
  above, then memberships, then the organization. Users stay. Audit rows keep
  the organization id and end with `organization.deleted`; they are readable
  only by the operator (SQL).
- **No outbox events or alerts** for deletions (ADR 0019 §6).
- **Migration `AllowDeletingTenants`:** the release no-delete trigger and the
  artifact guard allow deletes only while the transaction-local
  `shipmap.purge_application` names the row's application; the foreign key
  from `audit_logs` to `organizations` is dropped;
  `system_bootstrap.organization_id` becomes nullable (`ON DELETE SET NULL`).
- Contracts (`packages/contracts/src/deletion.ts`), OpenAPI, README,
  operations runbooks (deleting; undoing by restore), threat model.
- **Verification:** see "Deletion verification performed".
- **Dashboard (not built):** needs a danger zone on the channel, application
  and organization settings pages (owner/admin; organization: owner only)
  with a dialog that explains what is removed (and, for channels, where
  installations go), asks for the slug and shows the result, including
  `storage.complete: false`. Refusals `default_channel` and
  `active_rollout` need their own messages. `permissions.ts` already has
  `applications.manage` and `organization.manage`.

## Deletion verification performed

Run on 2026-12-18 against a scratch PostgreSQL database and RustFS (local
Compose stack), Redis db 7 and Mailpit:

- `m11-deletion.integration.test.ts` (10 tests): every foreign key into the
  deleted tables is CASCADE/SET NULL or handled (read from `pg_constraint`);
  channel, application and organization deletion with cross-tenant probes
  (404), viewer/publisher/admin refusals (403), API keys (403
  `user_credentials_required`), no session (401), missing (400) and wrong
  (422) confirmation, `default_channel` and `active_rollout` (running and
  paused) refusals; installations moved, rows of every purged table gone,
  bucket objects gone (published, pending staging, leftover) while an
  unknown-layout key and the other tenant's rows and objects stay;
  installation credential and API key answer 401 afterwards; audit entries
  kept and visible to the organization; after an organization deletion users
  sign in with no organizations, audit rows remain with the organization id,
  `system_bootstrap` points to null and the slug can be reused; the purge
  switch for one application does not unlock another's artifacts.
- Mutation check: removing the purge switch or a handled table makes the
  suite fail (3 tests).
- Unit tests: `evaluateChannelDeletion` / `confirmsDeletion` (domain) and
  `purgeApplicationObjects` with a failing delete and an unreachable bucket.
- `npm run lint`, `format:check`, `typecheck`, `npm test` (all suites;
  only the Rust end-to-end suite skipped, `TEST_RUST_E2E` not set),
  `npm run build`, `cargo fmt --check`, `cargo clippy -D warnings`,
  `cargo test --workspace`: pass.
- Not verified: deletion of a large application (many objects) and its
  request time; concurrent deletes racing with uploads or registrations
  (covered by the lock design, not by a test); the dashboard (not built).

## Completed after M6: enrollment tokens, registration quota and offers (ADR 0016)

- **Enrollment tokens:** owners and admins (`credentials.manage`, user
  sessions) create `sme_…` tokens per private channel with an optional expiry
  (`expiresInDays`) and use limit (`maxUses`), shown once and stored as
  SHA-256; list them per application (filter by channel) and revoke them
  idempotently. Creation and revocation are audited. Registration accepts
  `enrollmentToken` and places the installation in the token's channel; the
  use is counted by a conditional `UPDATE` in the registration transaction.
  Every unusable token is 403 `invalid_enrollment_token`. Installations record
  `enrollmentTokenId` (list filter `enrollmentTokenId`).
- **Registration quota:** `REGISTRATION_QUOTA_PER_APPLICATION_PER_DAY`
  (default 50000), charged after validation; 429
  `registration_quota_exceeded`. Both registration 429s now send
  `Retry-After` (`RateLimiter.secondsUntilReset`).
- **Offers:** a check that returns an offer upserts `update_offers` (one row
  per installation and release, `last_offered_at` throttled by
  `LAST_SEEN_WRITE_INTERVAL_SECONDS`, first rollout kept); `authorize` does
  not record. `GET /v1/applications/:appId/metrics/funnel` returns offered →
  started → succeeded / failed installations from the attempt projection.
  Check completion is deliberately not recorded beyond `last_seen_at`
  (ADR 0016 §3). The worker's retention also deletes old offer rows.
- **Schema:** migration `AddEnrollmentAndOffers1798090000000`
  (`enrollment_tokens`, `installations.enrollment_token_id`, `update_offers`).
- **SDK:** `ShipmapConfig::enrollment_token` (`EnrollmentToken`, redacted
  `Debug`, sent only at registration). A 429 at registration stores a retry
  time in the state file (`Retry-After` plus up to 25 % jitter, or 5 min–6 h
  backoff; capped at 30 h) and returns `SdkError::RegistrationDeferred`
  without network I/O until then; startup is unaffected. The e2e example reads
  `SHIPMAP_ENROLLMENT_TOKEN`.
- **Not done here:** dashboard screens (enrollment tokens, funnel); the CLI
  needs no change because API keys cannot manage enrollment tokens.

## Enrollment and registration quota verification performed

- All AGENTS.md commands pass on 2026-12-18 against real PostgreSQL (a scratch
  database), RustFS, Redis and Mailpit, with `TEST_RUST_E2E=1`: lint,
  format, typecheck, build, `cargo fmt`, `cargo clippy -D warnings`,
  `cargo test --workspace`. `npm test` results: domain 221, contracts 9,
  database 43, API 192 (21 suites), worker 20.
- `m11-enrollment.integration.test.ts` (12 tests):
  - Tokens are created by owners and admins only. Public channels, publishers,
    API keys and bad input are refused. The token is shown once and its hash
    is stored.
  - Registration with a token lands in the private channel and counts each
    use.
  - These are all refused alike, and none of the refusals spends a use:
    - malformed, wrong prefix, wrong secret and unknown tokens;
    - another application in the same tenant and in another tenant;
    - used-up, expired and revoked tokens.
  - Eight concurrent registrations against `maxUses: 3` give exactly 3
    installations.
  - The token is not a bearer credential, cannot pick another channel and
    does not bypass `registrationEnabled`.
  - Revocation is idempotent and audited without the secret.
  - Cross-tenant probes on every new route return 404.
  - The quota counts only valid registrations; a 429 carries `Retry-After`;
    token registrations count too and keep their use.
  - Offer rows: one per installation and release, throttled, with the
    rollout. They are not written by `authorize` or by up-to-date checks.
  - Funnel: nested counts, filters and window; a stray installation that was
    never offered is excluded.
  - Retention deletes offer rows.
- `m3`: the per-IP 429 now carries `Retry-After`. Rate-limiter unit tests and
  the real-Redis test cover `secondsUntilReset`; env tests cover the quota
  variable.
- SDK (`client_flow.rs`, 3 new tests):
  - Deferral after a 429 survives a restart, makes no further requests and
    clears after a successful registration.
  - A deferral past the cap is ignored.
  - The token is sent only at registration and never appears in `Debug`, in
    other requests or in the state file.
  - `backoff.rs` unit tests cover the delay bounds.
- Rust e2e (`m4.e2e.test.ts`, new case), real API and SDK binary:
  - The token enrolls into a private channel; the client installs 2.0.0 and
    confirms it.
  - The funnel shows both installations offered 2.0.0 as installed.
  - The single-use token then refuses a second installation.
- **Not verified:** the migration's `down` on a populated database; funnel
  query cost at fleet scale (indexed, exercised at test scale only); dashboard
  screens (none yet).

## Completed after M6: artifact verification in the worker (ADR 0015)

- **Flow:** `POST /v1/artifacts/:id/finalize` checks the upload's size with
  one `HEAD` (missing → `409 upload_missing`, wrong size → `422
size_mismatch` and `rejected`), sets `verifying` and answers `202`; an
  already finalized artifact answers `200`. The worker's
  `ArtifactVerificationJob` (`verifyDueArtifacts` in `@shipmap/database`)
  copies the upload to a fresh random key, hashes that copy and commits
  `finalized` or `rejected` (`size_mismatch`, `digest_mismatch`,
  `upload_missing`), audited as `artifact.finalized` / `artifact.rejected`
  with the system actor; the request is audited as
  `artifact.verification_requested`. Re-declaring a verifying target is
  `409 artifact_verifying`; a rejected artifact can be uploaded and finalized
  again. Publish answers `409 artifacts_verifying` while any artifact is
  verifying and `artifacts_pending` for pending or rejected ones.
- **Claims:** `FOR UPDATE SKIP LOCKED`, then a fresh `verification_token` and
  a lease (`ARTIFACT_VERIFICATION_LEASE_SECONDS`, 120 s, renewed every third
  while hashing). Results commit under the release → artifact locks only
  while the token still holds; otherwise the copy is deleted. Storage errors
  retry after `ARTIFACT_VERIFICATION_RETRY_SECONDS` (30 s), never reject.
- **Schema:** migration `AddArtifactVerification1798003500000`: statuses
  `verifying` and `rejected`, `verification_requested_at` (set exactly while
  verifying), `verification_token` / `verification_lease_until` (paired, only
  while verifying), `rejected` needs a `failure_reason`, partial index on
  verifying rows. The artifact guard now allows `finalized` only out of
  `verifying` with the declared size and digest, freezes the declaration
  while verifying and requires new rows to be `pending`; the release guard
  refuses to publish a release with any unfinalized artifact. Old pending
  rows with a failure reason become `rejected`.
- **Storage GC:** keeps the staging object of every unfinalized artifact and
  every object of a verifying artifact (`kept.verifying`), so a long hash is
  never collected under the worker.
- **Worker:** needs the `S3_*` settings (required now); new
  `ARTIFACT_VERIFICATION_INTERVAL_SECONDS` (2). Its own small S3 client
  (`S3ArtifactObjects`: head, copy, digest, delete); it never issues URLs.
- **Contracts / API docs:** `ArtifactStatusSchema`, `Artifact.verificationRequestedAt`,
  OpenAPI finalize `202`, new error codes.
- **CLI:** `artifact upload` waits for its artifact and `release publish`
  waits until nothing is verifying, polling `GET /v1/releases/:id` every
  `--poll-interval` (2 s) for at most `--verify-timeout` (900 s);
  `artifact upload --no-wait`. Rejected → exit 3 with the reason as `code`;
  timeout → exit 4. No new route, so no new tenant boundary.
- **Dashboard:** the Releases table marks artifacts `(verifying)` /
  `(rejected)` as plain text and the audit log describes the new actions.
  Later the design should show verification progress (requested time) and
  the rejection reason, and offer re-upload guidance for rejected artifacts.
- **Verification:** `m2.integration.test.ts` (real PostgreSQL and RustFS):
  verifying → finalized, digest mismatch → rejected with the copy deleted,
  publish refused while verifying (`artifacts_verifying`) and after rejection
  (`artifacts_pending`), re-finalizing a rejected artifact, re-declaring a
  verifying target refused, staging rewritten between copy and hash cannot
  change the finalized bytes, a result discarded when the artifact is deleted
  or re-claimed mid-hash, a live lease not taken until it lapses, a vanished
  upload rejected as `upload_missing`, a storage error retried after its
  delay; existing finalize probes stay in the cross-tenant list.
  `release-constraints.integration.test.ts`: the new guard and check
  constraints. `storage-gc` unit and integration tests: verifying objects
  kept. Worker env tests. CLI unit tests for state handling. The Rust
  end-to-end suite (`TEST_RUST_E2E=1`) runs the CLI against the API with a
  verifier loop in the harness, including an upload that times out (exit 4)
  while no verifier runs and a publish that then waits for verification.
  Not run: the worker process itself against RustFS (the job is a thin
  wrapper around the tested `verifyDueArtifacts`), and multi-gigabyte
  uploads.

## Completed after M6: OS credential store in the SDK (ADR 0017)

- `shipmap-sdk` has the opt-in feature `os-credential-store`, off by default.
  With it, the installation credential is kept in Windows Credential Manager
  (`Local` persistence), the macOS login Keychain or the Linux Secret Service,
  through `keyring-core` and the platform store crates. The SDK never sets a
  process-wide default store. The entry is keyed by
  `shipmap:<applicationId>` and the installation ID. The state file keeps the
  installation ID and holds no credential.
- `initialize` never touches the store. The store is first used when the
  credential is needed (update check or report flush). On first use a
  credential still in the file moves to the store, which is written first and
  then the file is rewritten. A new registration goes straight to the store.
  A credential the server rejects is deleted from the store.
- Any store failure falls back to the file. A failed read means the
  installation registers again. The store is not retried in that process; the
  next launch retries it and migrates. `ShipmapClient::credential_storage()`
  reports `StateFile`, `Pending`, `OsStore` or `StateFileFallback { reason }`.
  The reason never contains the credential. `ShipmapConfig` gains
  `use_os_credential_store` (feature only, default `true`).
- Verified on Windows: unit tests with an in-memory fake store (migration,
  fallback, no credential in the file, recovery on the next launch, rejected
  credentials) pass. Both real-store tests
  (`SHIPMAP_TEST_OS_CREDENTIAL_STORE=1`, a round trip and a full migration)
  passed against Windows Credential Manager and left no entries. Clippy and
  tests pass with and without the feature.
- Not verified: the macOS Keychain and Linux Secret Service paths were not
  compiled or run here. Cross-checking for macOS failed on `ring` needing a C
  cross-compiler, and no Linux target is installed.

## Completed after M6: Linux updater adapters (ADR 0014)

- **`LinuxAppImageAdapter`** (`appimage`): the installed AppImage comes from
  `APPIMAGE` (`for_current_app()`) or an explicit absolute path and must be a
  regular file. The artifact is streamed through the SHA-256 check into a
  hidden staging directory next to it, must start with the ELF and AppImage
  type 1/2 magic, gets the installed file's permissions, and a detached
  helper (fixed `/bin/sh` script, values as positional parameters) waits up
  to 10 minutes for the application to exit, swaps the file with a backup,
  rolls back if the new file cannot move in, and optionally relaunches it.
- **`LinuxTarballAdapter`** (`tar-gz`): replaces an installation directory
  with the single top-level directory of the archive. The verified bytes are
  streamed into GNU tar's standard input (`-x -z -f - --no-same-owner`); a
  relaunched program must lie inside the directory and exist at the same
  path in the new tree. Same swap helper.
- **`LinuxPackageAdapter`** (`deb`, `rpm`): runs apt-get `install` with
  `--yes`, `--no-remove` and dpkg options that keep changed configuration
  files, or dnf `install` with `--assumeyes`, as root through `pkexec` on the
  absolute path, and blocks until the package manager finishes. Missing
  tools fail with `MissingTool`.
- All three re-verify the artifact first, refuse other package types and
  refuse to run off Linux. `VerifiedArtifact` gained a crate-private
  `stream_verified` (hash while writing; `reverify` uses it). New
  `InstallError` variants: `NotAnAppImage`, `MissingTool`. Process helpers
  shared with the macOS adapters moved to `process.rs`. The SDK re-exports
  the adapters and the integration example uses the AppImage adapter on
  Linux. No platform signature is checked for any Linux format; the ADR says
  why for each.
- **Verification:** on Windows, 10 unit tests in `linux.rs` (commands, swap
  parameters, `APPIMAGE` parsing, AppImage magic, relaunch path, staging and
  installed-entry checks, tool lookup, backup name; 2 symlink tests run only
  on Unix and 3 swap tests only on Linux), 2 in `download.rs` (`stream_verified`)
  and 3 integration tests in `update_trust.rs` (a tampered file is never
  installed by any Linux adapter and nothing is staged, wrong package types
  are refused in both directions, refusal off Linux). On Linux (WSL Debian 12,
  GNU tar 1.34) the whole updater suite passed (32 unit, 19 integration),
  including the Linux-only swap tests (AppImage swap, directory swap with
  relaunch, roll-back) and 4 end-to-end installs through the real helper
  (AppImage replaced with its mode kept, non-AppImage refused, tar-gz tree
  replaced, tree without the relaunched program refused), and
  `cargo clippy --workspace --all-targets -- -D warnings` was clean. The
  helper's timeout (live process, nothing changed) and a path containing
  `$(…)` and backticks (swapped, nothing executed) were run by hand under
  `/bin/sh` on Linux. Not run: `pkexec` with apt-get or dnf (no polkit agent
  in WSL, no dnf), and no AppImage or package from a real application.

## Completed after M6: macOS updater adapters (ADR 0013)

- **`MacAppBundleAdapter`** (`zip`, `app-tar-gz`): reads the installed
  bundle's designated requirement with `codesign`, extracts the archive with
  `ditto` / `tar` into a hidden staging directory next to the installed
  bundle, accepts exactly one real `.app` directory, requires
  `codesign --verify --deep --strict -R=<requirement>` to pass, then starts a
  detached helper (fixed `/bin/sh` script, values as positional parameters)
  that waits up to 10 minutes for the application to exit, swaps the bundles
  with a backup, rolls back if the new bundle cannot move in, and optionally
  relaunches. `for_current_app()` finds the outermost `.app` around the
  running executable.
- **`MacPkgAdapter`** (`pkg`): `pkgutil --check-signature`, then opens the
  package in Installer.
- Both re-verify the artifact first, refuse other package types and refuse to
  run off macOS. New `InstallError` variants: `NotInAppBundle`,
  `InvalidBundle`, `CodeSignature`, `Tool`. The SDK re-exports both adapters
  and the integration example picks the adapter for the platform.
- **Verification:** 9 unit tests in `macos.rs` (commands, requirement parser,
  bundle lookup, staging checks; the symlink and two swap tests run only on
  Unix) and 3 integration tests in `update_trust.rs` (a tampered file is never
  installed by either adapter and nothing is staged, wrong package types are
  refused, refusal off macOS). Removing re-verification fails the tamper
  test. The swap script was run by hand under Git Bash `sh`: swap, roll-back
  when the new bundle is missing, and timeout with a live process. The
  Unix-only code was type-checked for `aarch64-apple-darwin`; the whole crate
  cannot be cross-checked here (`ring` needs a C toolchain for that target).
  Not run on a Mac.

## Completed after M6: email alerts (ADR 0012 §4)

- **Design:** `design/design.pen` rows "Settings — notifications" (screen,
  email-off variant, states, page map) and "Alert emails" (seven emails and
  their map); the Notifications tab was added to every Settings screen.
- **Domain:** `alerts.ts` (alert kinds, permissions, role defaults,
  `alertForEvent`, `apiKeyExpiryDue`) and `alert-templates.ts` (rollout,
  release, API-key, failing-webhook and test emails). The account email
  templates moved here from `apps/api/src/mail` so the worker can render too;
  the layout gained a facts table and a "turn it off" line. Email kinds
  `alert` and `test`.
- **Schema:** migration `AddAlerts1797984000000`: `notification_preferences`
  (cascades with the membership and the application), `outbox.actor_type` /
  `actor_id` / `alerts_processed_at` (existing rows marked handled),
  `api_keys.expiry_alert_stage`, `webhook_endpoints.failure_alerted_at`, and
  the wider `email_messages` kind check. Outbox purge waits for both markers.
- **Database package:** `fanOutAlerts`, `alertExpiringApiKeys`,
  `alertFailingWebhooks`, `alertRecipients`; release events now carry their
  actor (`recordReleaseEvent` takes it), rollout events take it from the
  decision.
- **API:** `GET /v1/applications/:appId/notifications`,
  `PUT …/notifications/:alert`, `POST …/notifications/test` (user sessions,
  one test email a minute, 409 with email off).
- **Worker:** `AlertsJob` every `ALERTS_INTERVAL_SECONDS` (15); reads
  `PUBLIC_URL` and sends alerts only with all three email settings.
- **Web:** Settings → Notifications as designed; dashboard addresses
  `/<org>/<app>/<page>` and `settings/<tab>` open from links (after sign-in
  when needed), unreachable ones show a note, and the address follows
  navigation.

## Email alerts verification performed

- Unit: domain `alerts.test.ts` (12: defaults, permissions, event mapping,
  expiry stages, every email's subject, links and escaping, no secrets or
  webhook paths), worker `config/env.test.ts` (alert settings).
- HTTP + PostgreSQL + S3 (`apps/api/src/m10.integration.test.ts`, 12): role
  defaults; saving only allowed alerts (403, 404 unknown alert, 400 body);
  API keys refused; cross-tenant probes on all three routes; one test email a
  minute; published release reaches only the member who chose it; no email
  to the member who paused, named actor for others; incoming-webhook pause
  names the hook and carries no request body; revoked release reported once
  with its rollouts; email off marks events without email; demotion and
  removal stop alerts and delete choices; API key warning and expiry notice
  once each; failing webhook at most once a day without the URL path.
- Browser, demo stack with Mailpit: the deep link to Notifications, a switch
  saved, test email delivered and a second one refused, a crash-tool pause
  emailed with the link opening Channels, resuming sent nothing, an
  unreachable link noted.
- Not verified: a health-gate pause email end to end (the template and fan-out
  path are tested separately), delivery through a real provider over TLS.

## Completed after M6: email for invitations and password reset (ADR 0012)

- **Config:** email is on only when `SMTP_URL`, `MAIL_FROM` and `PUBLIC_URL`
  are set (`emailEnabled` in the API config); the worker also reads
  `SMTP_ALLOW_INSECURE`, `EMAIL_DELIVERY_INTERVAL_SECONDS` and
  `EMAIL_RETENTION_DAYS`. Mailpit (`axllent/mailpit:v1.27`) is in
  `docker-compose.yml`; `.env.example` points at it.
- **Schema:** migration `AddEmail1797897600000`: `users.password_reset_token_hash`
  / `password_reset_expires_at` (paired, unique hash) and `email_messages`
  (kind, recipient, subject, bodies, status, attempts, retry state). A check
  constraint makes sent and failed rows body-free.
- **Domain:** `nextEmailAttemptAt` (6 attempts, about 30 minutes),
  `isPermanentSmtpFailure`, `PASSWORD_RESET_TTL_SECONDS`.
- **Database package:** `enqueueEmail` (in the caller's transaction),
  `deliverDueEmails` (claims with `SKIP LOCKED` and a lease, retries, erases
  bodies), `purgeEmailHistory`. Fixed `purgeWebhookHistory`, whose counts were
  always 2 because TypeORM returns `[rows, count]` for a top-level
  `DELETE … RETURNING`.
- **API:** `MailService` and plain-text/HTML templates (now in `@shipmap/domain`);
  `GET /v1/instance` (`emailEnabled`); `POST /v1/auth/password-reset` (202
  for any address, 3 per address per window) and `/complete` (revokes every
  session, emails a notice); invitations on adding a new member and on
  reissuing a token, an "added" note for active accounts, a "password changed"
  notice from Account (which also voids a pending reset link).
  `AddMemberResponse` / `ActivationTokenResponse` gain `emailQueued`.
- **Worker:** `EmailDeliveryJob` sends through `nodemailer` (STARTTLS required
  unless insecure is allowed, 10 s/30 s timeouts, `Auto-Submitted` header),
  5xx replies fail at once, other errors retry; hourly purge.
- **Web:** the sign-in pages from the design with routes `/forgot-password`,
  `/reset-password` and `/activate` (tokens read from `#token=` and removed
  from the address bar at once), show-password toggles, network and server
  errors told apart from a wrong password, the password cleared and focused
  after a failure, notes for Session ended, Account activated, Password
  changed and Email off, and the signed-in note when a link opens in a
  signed-in tab. Members: "Invitation sent to …" when email is on.

## Email verification performed

- Unit: domain `email.test.ts` (3) and `email-templates.test.ts` (6, moved from the API), API
  `config/env.test.ts`, worker `mail-sender.test.ts` (4).
- PostgreSQL (`packages/database/src/mail.integration.test.ts`, 6): sending
  erases bodies, six-attempt retry within 30 minutes, permanent failure, two
  concurrent runs never send one message twice, the body-erased constraint,
  purge keeps pending rows.
- HTTP + PostgreSQL (`apps/api/src/m9.integration.test.ts`, 12): instance
  endpoint; invitation link activates and matches the returned token;
  reissued token invalidates the first link; active account gets a note
  without a token; a pending account joining a second organization gets
  nothing; reset answers 202 for unknown, pending and malformed addresses and
  emails only an active account; completing signs out every session, the
  old password stops working and a notice is queued; used, replaced, expired
  and made-up tokens get one answer; per-address limit (4th request 429);
  Account password change voids a pending reset link; email off: 409
  `email_disabled`, `emailQueued: false`, nothing queued.
- Real SMTP (`apps/worker/src/mail-sender.integration.test.ts`, 3, needs
  `TEST_SMTP_URL` and `TEST_MAILPIT_URL`): delivery to Mailpit with text,
  HTML, sender and `Auto-Submitted`; an unreachable server is a retryable
  failure; STARTTLS required against a plain server fails.
- Browser, demo stack with Mailpit: invite from Members ("Invitation sent"),
  worker delivery, activation from the emailed link (token gone from the
  URL), wrong password, Forgot your password → Check your email, reset from
  the emailed link with live password checks, Password changed, the used link
  rejected, sign-in with the new password, a link opened in a signed-in tab,
  and Session ended after the sessions were revoked. Bodies of all three
  emails were erased in the database after sending.
- Not verified: the email-off note in a browser (covered by the API test
  only), delivery through a real provider over TLS.

## Completed after M6: dashboard management (HANDOVER §12)

- **API:** exact-match filters on `GET /v1/organizations/:orgId/audit`
  (`action`, `actorType`, `actorId`, `resourceType`, `resourceId`) and
  `GET /v1/applications/:appId/installations` (`platform`, `channelId`,
  `version`), validated by `AuditQuerySchema` / `InstallationQuerySchema`;
  invalid values are 400. No new routes, so tenant isolation is unchanged
  (existing probes cover both routes). Suite `m7.integration.test.ts`.
- **Web:** Settings tab (application, channels, members, CI API keys, signing
  keys, new application, new organization); release revocation with reason
  and type-to-confirm; rollout start (fixed percentage or staged policy JSON,
  optional start time) and manual advance; channel withdrawal; audit and
  installation filters. Shared `useApiMutation` / `ConfirmDialog` /
  `SecretDialog` helpers; one-time secrets are shown in a dialog and never
  stored. Controls follow a UI-only role map (`auth/permissions.ts`); the
  server still enforces every permission. Tabs a role cannot read (Audit,
  Installations, Overview metrics) are hidden or explained.

## Completed after M6: dashboard matches the design

- **Shell:** dark sidebar from `design/design.pen` (brand, organization menu
  with New organization, Applications, application menu with All applications
  and New application, the application's pages, account menu with password
  and sign-out); page headers with breadcrumbs; Geist fonts and design tokens
  in `apps/web/src/theme.ts`; lucide icons; shared primitives in
  `components/ui.tsx` (panels, status badges, fields with labels above,
  segmented control, toast).
- **Applications:** list with application ID (copy), default channel, new
  installations and created date; new-application dialog with a slug
  suggested from the name, live validation with the contract's `SlugSchema`,
  `slug_taken` marked on the field, and the registration switch; after
  creating, Overview shows the first-release checklist (CI key, signing key,
  first publish, first rollout) with steps marked done from real data, until
  the application has a published release.
- **Overview:** adoption bar and legend with revoked / rolling-out tags,
  platform and channel breakdowns, update health with a scope filter (all,
  a release, or a rollout opened from Channels), a hint under 30 finished
  attempts, a banner when update reporting is off, and Retry per panel.
- **Releases:** CLI hint, where each release is live (baseline or rollout per
  channel), revocation dialog with the consequence list and a toast, empty
  state with the CLI steps, refetch on focus.
- **Channels:** cards per channel; the active rollout shows eligibility, the
  stage track, the health gate of the current stage (from the latest gate
  decision) and pending attempts; advance as a dialog; pause, resume and
  cancel confirmations; a banner when the gate paused it, with a link to
  Releases; decision history in a side column with actor e-mails; New channel
  in the header (opens Settings · Channels); the start dialog has a stage
  editor, gate fields and Now / At a set time instead of a JSON policy; a
  failed refresh keeps the last data and says so.
- **Settings:** tabs; Integrations as designed (row menus, last call / last
  delivery, the URL and secret dialogs with what to do next, event presets,
  delivery history as a sub-page with a failing-receiver banner, and the
  SDK tagging snippet). General, Channels, Members, API keys and Signing keys
  follow the design's Settings row and page map: setting rows (switches flip
  at once and roll back with the reason under the row; turning update reports
  off asks first), the organization's name for owners, channels with what
  each offers now, rename and a new-channel dialog (`slug_taken` on the
  field), members with a role menu (owner only for owners, none on your own
  row), a role guide, add-member and one-time activation-token dialogs, API
  keys with scope cards, lifetime presets, an amber expiry under 14 days and
  the one-time secret, signing keys with signed-release counts (from the
  newest 100 releases) and a key id preview computed like `signingKeyId`.
  Sign-in has **Activate an account** (`POST /v1/auth/activate`).
- **Activation tokens:** `POST /v1/organizations/{org}/members/{user}/activation-token`
  replaces a pending member's token (7 days, shown once, the old one stops
  working; audit `member.activation_reissued`) under the same rules as
  changing the member. It answers 409 `not_pending` for active accounts and
  409 `pending_account_shared` while the pending account also belongs to
  another organization, since activating it takes over every membership of
  the account. Members carry `activationExpiresAt`; the Members tab shows
  the expiry and **New activation token** in the row menu. An admin acting on
  an existing owner now gets `cannot_modify_owner` (was `cannot_grant_owner`
  when the role stayed owner).
- **Installations:** as designed: filters for platform, channel, exact version
  and installation ID (`?id=`, scoped to the application, so another
  application's ID matches nothing), two-line rows with relative last seen,
  Load more, the closed-registration banner, an empty state with the
  application ID, and for owners and admins a row menu with Move to channel
  (what each channel offers, a note for private channels) and Delete (what
  happens when the app starts again).
- **Audit log:** as designed: each entry as a sentence with its action code,
  names resolved from members, channels, API keys and incoming webhooks (a
  removed member shows as Former member), the application from the entry's
  details, expandable before → after and the other recorded details with
  request, actor and resource IDs, Everything by … and History of this …
  filters as chips, Who / Area / Action menus (actions grouped by area), Copy
  as JSON, and Load more. Filtering by application or time range is proposed
  in the design; the API supports it (ADR 0020), the page does not use it yet.
- Sign-in matches its design (Sign in, Reset your password, Check your email,
  Set a new password, activation from an invitation link or a pasted token;
  see the email section below). The dashboard has no
  automated UI tests; it was checked by hand in the browser against the demo stack at 1024 px
  width: every page, the revoke and start-rollout dialogs, starting a staged
  rollout and its card, the rollout health scope, Integrations with the
  delivery sub-page, the new-application dialog and the switcher menus.

## Completed after M6: synchronous SDK

- `shipmap-sdk` no longer forces async: `check_for_update`, `download`,
  `begin_install`, `flush_reports`, `queued_reports`, `installation_id` and
  `update_context` are plain blocking functions (reqwest blocking client,
  `std::sync::Mutex`, no `tokio` dependency in the SDK itself).
  `shipmap_updater::download_verified` is blocking too and keeps mid-body
  transport errors as retryable `UpdateError::Http`. Examples use a plain
  thread. Recorded in ADR 0010. The CLI stays async internally (a binary,
  not an embedding API).
- Verified: SDK and updater tests run the blocking client through
  `spawn_blocking` against wiremock; one test runs with no async runtime at
  all; the Rust end-to-end suite (`TEST_RUST_E2E=1`: CLI publishes, SDK
  updates 1.0.0 → 2.0.0 and confirms, tampered storage rejected, unreachable
  server) passed against the real API, PostgreSQL and RustFS.

## Completed after M6: crash-tool integration (ADR 0011)

Crash reporting stays out of scope; Shipmap gives external crash tools three
integration points and stores no crash data.

- **SDK:** `ShipmapClient::update_context()` (synchronous, local, no network) returns
  application and installation IDs, running version, configured channel and
  the release and rollout that installed the running version. Completed
  attempts now remember their rollout (`serde(default)` keeps old state
  files readable). Never contains the credential.
- **Outbound webhooks:** migration `AddCrashToolIntegration1797811200000`
  (`webhook_endpoints`, `webhook_deliveries`, `incoming_webhooks`; actor
  type `incoming_webhook` for decisions and audit).
  Every release publish/revoke/withdraw and every rollout decision except
  `held` writes an outbox row in its own transaction, in the API and in
  `runDueRollouts`. The worker's `WebhookDeliveryJob` fans events out to
  subscribed endpoints (idempotent per endpoint and event), claims due
  deliveries with a lease, signs them (`Shipmap-Signature`, HMAC-SHA256),
  sends them through an SSRF-guarded client (https only, public addresses
  checked after DNS resolution, no redirects, 10 s timeout) and retries 8 times (9 attempts)
  over about 22 hours. API: list/create/update/delete, rotate secret,
  delivery history, ping; owners and admins with a user session; at most 10
  per application; the audit log stores the host, never the URL.
- **Incoming webhooks** (replaced an earlier `rollouts.pause` API-key hook
  before release: crash tools cannot send an `Authorization` header):
  owners and admins create a URL `/v1/hooks/in/whin_…` (token shown once,
  stored hashed) bound to one channel. A call — any body up to 64 KiB, never
  stored — pauses that channel's running rollout as actor `incoming_webhook`
  and answers `paused`, `already_paused` or `no_running_rollout`; unknown or
  disabled URLs answer 404; events are typed (`crash_spike` only, fixed action); an optional signature
  (hex HMAC-SHA256 of the body in a configured header, e.g. Sentry's
  `Sentry-Hook-Signature`) is then mandatory (401 otherwise, recorded as the
  last result); 60 calls per minute per URL. Management: list, create, update
  (name, channel, enabled, secret), delete, rotate token.
- **Design:** Settings · Integrations now separates **Incoming webhooks** and
  **Events** (outgoing webhooks); the Channels page map and pause screen were
  corrected (a pause does not stop offers).
- **Dashboard:** Settings has **Incoming webhooks** (table of event → action,
  verification and last call; create with event type, channel and optional
  signature header and secret; the full URL — dashboard origin plus the
  returned path — shown once; edit name, channel and signature
  keep/change/stop; enable switch; new URL and delete with confirmations)
  and **Events** (URL, subscribed events grouped by release and rollout,
  enable switch, edit, secret shown once on create and rotation, delete,
  delivery history with status, attempts, last response and next attempt,
  test event and refresh). Both sections are shown to owners and admins
  only, matching the API's `applications.manage`; inputs are validated with
  the shared contract schemas before sending.

## Crash-tool integration verification performed

| Check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Result      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| Domain unit tests: event mapping, retry schedule, signature against an independent Python HMAC vector, blocked address ranges incl. IPv4-mapped forms                                                                                                                                                                                                                                                                                                                                                                                                                                        | passed      |
| `webhook-url.test.ts` (registration-time URL rules) and `webhook-sender.test.ts` against a real local HTTP server (delivery, loopback refused by literal and by DNS, http refused, redirect not followed, timeout)                                                                                                                                                                                                                                                                                                                                                                           | passed      |
| `m8.integration.test.ts` against PostgreSQL + RustFS: management, validation, 10-endpoint cap, audit without URL or secret, role and API-key refusal, cross-tenant 404 probes for every new route, signed delivery of exactly the subscribed events, scheduler events, retry to `failed`, disabled endpoint; incoming webhooks: token shown once and hashed, pause once then idempotent, body stored nowhere, signature required in the configured header (Sentry's and another tool's header), 404 for unknown/disabled/rotated URLs, rate limit, owner/admin only with cross-tenant probes | 11 passed   |
| SDK unit tests for `update_context` and rollout id persistence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | passed      |
| Mutations: DNS address check removed; subscription filter ignored; incoming webhook signature check disabled                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | each caught |

Not verified: delivery to a real external receiver over the internet (tests
use a local receiver with private targets allowed), behavior with many
endpoints under load. The dashboard sections have no automated UI tests (the
web app has no test runner); they were checked by hand in the browser against
the built API and worker: create with signature, URL shown once with the
origin, unsigned call 401 and signed call 200 `no_running_rollout` reflected
as the last call, switching to URL token only; Events create with secret once,
test event retried with `ENOTFOUND` visible in the delivery history.

## Completed after M6: production readiness

- **Rate limiter:** `RateLimiter.consume` takes an optional cost (Redis
  `INCRBY`); invalid costs are rejected. New
  `rate-limiter.redis.integration.test.ts` runs the production
  `RedisRateLimiter` against real Redis (`TEST_REDIS_URL`): exact limit,
  per-key independence, window expiry, expiry not extended by retries (`NX`),
  50 concurrent attempts admitting exactly the limit, and costs.
- **Storage garbage collection:** `npm run storage:gc -w @shipmap/api`
  (`apps/api/src/cli/storage-gc.ts`, logic in `storage/storage-gc.ts`): dry
  run by default, `--apply` to delete, grace period (default 24 h, minimum
  1 h), optional `--application`. Collects staging objects without a pending
  artifact, staging copies of finalized artifacts and finalized-layout objects
  no row references; never touches referenced objects, pending uploads, recent
  objects or keys outside the two layouts. Re-checks the database before each
  deletion and audits `storage.orphans_deleted` per application (actor
  `system`). `ArtifactStorage.list` pages through `ListObjectsV2`.
- **Report quota:** `UPDATE_REPORT_QUOTA_PER_APPLICATION_PER_DAY` (default 500000) caps valid update reports per application per 24-hour window across
  installations; a batch that would exceed it is refused whole with 429
  `report_quota_exceeded` and stores nothing; invalid reports are not charged.
- **CI:** the Node job gains a Redis service and `TEST_REDIS_URL`.

## Production readiness verification performed

| Check                                                                                                                                                                           | Result                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| `rate-limiter.redis.integration.test.ts` against local Redis 7 (4 tests)                                                                                                        | passed                      |
| Mutation: dropping `NX` from the expiry                                                                                                                                         | caught (1 test fails)       |
| `storage-gc.test.ts` unit tests (5) and `storage-gc.integration.test.ts` against PostgreSQL + RustFS (3)                                                                        | passed                      |
| Mutations: deleting pending-upload staging; ignoring row references                                                                                                             | caught (4 and 3 tests fail) |
| Report quota test in `m7.integration.test.ts` (across installations, whole-batch refusal, invalid reports not charged, per-application)                                         | passed                      |
| CI emulation: RustFS 1.0.7 started exactly as the CI service (no volume, CI credentials) became healthy; full `npm test` against it, from an empty store, with `TEST_REDIS_URL` | passed                      |

Not verified: the workflow itself on GitHub (needs a push); `storage:gc`
against a large bucket (paging uses `ListObjectsV2` continuation tokens but
was only exercised with a few objects); a per-application registration cap is
not implemented.

## Completed after M6: account security

- **API:** `POST /v1/me/password` (current password required; per-user rate
  limit shared with the login limits; 403 `invalid_current_password`, 422
  `password_unchanged`; revokes every other session, keeps the caller's) and
  `POST /v1/me/sessions/revoke-others`. Both accept only user sessions (API
  keys get 403). Contracts `ChangePasswordRequestSchema`,
  `RevokedSessionsResponseSchema`. Not audited: the audit log is per
  organization and these are user-level actions.
- **Web:** account dialog (click the email in the header) with password change
  and "sign out other sessions". The start-rollout form now hides releases
  withdrawn from the channel and resets after a successful start.
- **Tests:** 4 new cases in `m7.integration.test.ts` (wrong/unchanged/short
  password, other sessions and refresh tokens revoked, old password rejected;
  rate limit; revoke-others scope including another user's session; API key
  and anonymous rejection). Mutation checks: skipping the current-password
  check fails 2 tests; skipping session revocation fails 1.
- **Browser:** wrong current password shows the error without signing out;
  mismatched confirmation keeps the button disabled; a successful change
  reported "1 other session was signed out" and the API confirmed that session
  got 401 and only the new password logs in; "sign out other sessions"
  revoked one session and the dashboard stayed signed in after reload; the
  start-rollout form offered only 1.1.0 after 1.0.0 was withdrawn (the API
  answers 409 when such a start is attempted).

## Dashboard management verification performed

| Check                                                                                                                                               | Result |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `m7.integration.test.ts` (filters, 400 on invalid values)                                                                                           | passed |
| Browser, owner: create application, CI key (shown once), register signing key; CLI publishes 1.0.0 and 1.1.0 with them                              | passed |
| Browser: staged rollout start, manual advance 5% → 30% with reason recorded in decision history                                                     | passed |
| Browser: revoke 1.1.0 (button disabled until reason and version entered); rollout ends; revoked release no longer selectable                        | passed |
| Browser: 100% fixed rollout of 1.0.0 becomes baseline; withdraw returns channel to no baseline                                                      | passed |
| Browser: audit filter `action=release.revoked` returns exactly one entry                                                                            | passed |
| Browser, viewer (added and activated through Settings): Audit and Installations hidden, metrics explained, settings read-only, only "leave" offered | passed |

Not verified in the browser: installation filters with real installations
(covered by the integration test), member role change and removal, signing key
and API key revocation dialogs, scheduled rollout start time, and the
new-organization dialog.

## Completed in M6

- **Domain (`policy.ts`):** strict rollout policy parsing and validation
  (HANDOVER §8: increasing stages ending at 10000 bps, per-stage minimum
  durations, optional health gates with `hold` / `pause`, optional
  `maxOverduePendingAttempts` coverage requirement) and a pure
  `evaluateRollout`: wait until the stage's minimum dwell time; with gates,
  hold on insufficient data (low traffic never auto-passes), hold on stale
  data, pause when the failure rate exceeds the threshold, hold when coverage
  is not met; otherwise advance exactly one stage, completing at 10000 bps.
  Health is measured only within the current stage. A `scheduled` state now
  occupies the channel slot without offering anything.
- **Schema (migration `AddAutomaticRollouts1797724800000`):** policy (immutable),
  policy version, current stage, stage entry time, next evaluation time,
  scheduled start and last decision on `rollouts`; the `rollout_decisions`
  history; the partial unique index covers `scheduled`; the guard trigger
  allows `scheduled → running|cancelled|revoked`, forbids stage regressions and
  policy changes; indexes for due rollouts and per-rollout telemetry.
- **Scheduler (`runDueRollouts`, shared by the worker):** evaluates each due
  rollout in its own transaction, locking channel (`FOR UPDATE SKIP LOCKED`),
  release (`FOR SHARE`) and rollout in the same order as every API path,
  re-checking state, due time and release status under the locks; writes the
  transition, decision history and audit record atomically; holds are recorded
  once per stage and reason. The worker runs it every
  `SCHEDULER_INTERVAL_SECONDS` without overlapping runs.
- **API:** `POST /v1/channels/:id/rollouts` accepts a policy and optional
  future `startsAt`; manual advance of an automatic rollout requires a reason,
  must target a later stage and is recorded as a gate bypass; resume restarts
  the stage's dwell; `GET /v1/rollouts/:id/decisions`; rollouts expose policy,
  stage, timing and last decision; global revocation stops scheduled, running
  and paused rollouts and records it. Manual transitions now lock the channel
  first (consistent lock order).
- **Dashboard:** per-channel rollout panel with the stage timeline, next
  evaluation, health-gate alert (with the failure rate and denominators that
  triggered it), hold notice, decision history, auto-refresh, and pause /
  resume / cancel with confirmation dialogs.
- **Operations:** [docs/operations.md](operations.md) (components,
  deploy/upgrade, monitoring signals, runbooks for bad releases, gate pauses,
  key compromise, secret rotation and outages, backup/restore) and
  `scripts/ops/backup-restore-check.mjs`, a backup/restore drill.

## Completed in M5

- **Domain (`telemetry.ts`):** the six built-in update lifecycle states
  (ADR 0006), their progress ranks and terminal outcomes
  (`install.succeeded` = succeeded; `install.failed` and
  `verification.failed` = failed), and a pure `mergeAttempt` projection that
  is independent of duplicates and arrival order. If one attempt reports both
  outcomes, the earliest terminal report wins (ties prefer failure), so every
  attempt counts once. Client timestamps more than 5 minutes ahead are clamped
  to the receive time; reports older than 30 days are rejected. Rates are
  integer basis points and `null` without a denominator. Property tests fold
  every permutation, with duplicates, to the same projection.
- **Schema (migration `CreateUpdateTelemetry1797638400000`):** append-only
  `update_attempt_reports` (unique installation + attempt + state, CHECKed
  states and bounded error codes), the `update_attempts` projection (one row
  per attempt, at most one outcome), tenant ids on both, cascade removal with
  the installation, indexes for window queries, and
  `applications.update_reporting_enabled`.
- **Ingest (`POST /v1/client/update-attempts`):** installation credential only;
  strict schema that rejects any extra property; at most 50 reports per
  request; per-installation request rate limit; release and rollout ids must
  belong to the installation's application (and the rollout to the release),
  otherwise the report is rejected individually; one multi-row insert with
  `ON CONFLICT DO NOTHING`, then each attempt's projection is folded under a
  row lock in a consistent order. Responses report accepted, duplicate and
  rejected reports. Applications can turn reporting off.
- **Metrics (`GET /v1/applications/:appId/metrics/overview|updates`):** user
  sessions with `metrics.read` only. Overview: active installations in the
  window (the denominator), registered installations, version adoption with
  shares, platforms and channels. Updates: terminal attempts (denominator),
  succeeded/failed with rates, pending and overdue (silent > 24 h) attempts,
  per-release breakdown and top error codes, filterable by release or
  rollout. Every response carries its window and generation time.
- **Retention:** `purgeExpiredTelemetry` deletes raw reports (default 90 days)
  and attempts (default 365 days after their last report) in bounded batches;
  the worker runs it at startup and every `RETENTION_INTERVAL_MINUTES`,
  never overlapping.
- **SDK:** each download starts an attempt; the SDK queues
  `download.started|completed`, `verification.failed` (bounded error codes),
  `install.started` and, on the next launch, `install.succeeded|failed`, all
  with the same attempt id. The queue is persisted (bounded to 200), flushed in
  batches of 50 before each update check, and disabled entirely by
  `report_update_attempts = false` (user opt-out).
- **Dashboard (`apps/web`):** sign-in (access token in memory, single-use
  refresh token in `sessionStorage`, one shared refresh on 401), organization
  and application switchers, Overview (window 1/7/30 days, adoption with
  denominators, update health), Releases, Channels (baseline and rollout
  eligibility, labelled as eligibility, not adoption), Installations and Audit
  (cursor pagination), with loading, error, empty and permission-denied
  states and dates in the browser's time zone. Read-only: release, rollout and
  settings mutations stay in the API/CLI.

## Completed in M4

- **ADR 0010** records the client verification order, local state, the
  app-scoped credential file (deviation from "OS credential storage when
  practical"), the MSI adapter and CLI signing rules.
- **`shipmap-updater`:** typed manifest v1 with canonical serialization;
  `verify_offer` (pinned key, strict signature, canonical bytes, application,
  release, version strictly newer than running and highest confirmed, exact
  target, local size limit); `download_verified` (streams into a `create_new`
  file, aborts past the signed size, hashes while writing, renames only on
  match, removes partial files on any failure); `VerifiedArtifact` with no
  public constructor and `reverify()`; `WindowsMsiAdapter` building a
  shell-free `msiexec /i … /passive|/quiet /norestart /l*v …` command,
  re-verifying the file first and starting msiexec detached.
- **`shipmap-sdk`:** `ShipmapClient::initialize` (no network; next-launch
  confirmation of the pending attempt; highest confirmed version), lazy
  registration with one re-registration if the credential is rejected,
  `check_for_update` returning only verified offers, `download` (authorize,
  then verified download), `begin_install` (persists the attempt), atomic
  JSON state with a bounded completed-attempt queue for M5, HTTPS-only
  endpoints (loopback HTTP only when explicitly allowed), timeouts and
  jittered exponential backoff. `examples/integration.rs` shows a
  non-blocking integration; `examples/e2e_update.rs` drives the end-to-end
  test.
- **`shipmap` CLI:** `key generate|show`, `release create|show|publish|revoke`,
  `artifact upload` (local digest, presigned streaming PUT, finalize),
  `rollout start|advance|pause|resume|cancel|status`; `--json`, stable exit
  codes, `SHIPMAP_API_KEY` from the environment and never printed. `release
publish` signs digests computed from local files, never server-reported
  ones.

## Completed in M3

- **Cohorts (HANDOVER §8):** `bucket = uint64_be(SHA256("shipmap-rollout-v1:"
  - rolloutId + ":" + cohortSalt + ":" + installationId)[0..8]) % 10000`,
eligible iff `bucket < percentageBps`, integer basis points only. Shared
vectors in `docs/test-vectors/cohort-v1.json`(reproducible generator`scripts/generate-cohort-vectors.mjs`) verified by the TypeScript domain and
by `shipmap-sdk::cohort` in Rust. Domain tests prove exact 0/10000 behavior,
    determinism, monotonic inclusion and a statistically correct share.
- **Rollout state machine (domain + DB trigger):** running ⇄ paused →
  completed | cancelled | revoked; percentages only increase; a paused rollout
  keeps its percentage; terminal rollouts never change; 10000 bps completes the
  rollout and approves the release in the channel.
- **Update selection (`selectUpdate`, pure domain function):** only published,
  non-withdrawn releases with an artifact for the installation's exact target;
  only versions with strictly higher SemVer precedence than the running one
  (no downgrades, also when paused, revoked or after a channel move); the
  active rollout's candidate only inside its cohort (paused rollouts keep
  serving their cohort; cancelled ones do not); otherwise the channel baseline.
  Results: `update_available`, `up_to_date`, `no_eligible_update`,
  `unsupported_target`, `current_release_revoked` (with a recovery offer when a
  newer safe release exists).
- **Baselines:** derived, not stored — the highest-version release approved by
  a completed rollout in the channel that is still published and not
  withdrawn. Revocation or withdrawal of the baseline therefore falls back to
  the previous approved release, or to "no update".
- **Schema (migration `CreateInstallationsAndRollouts1797552000000`):**
  `installations` (credential hash, target, version, channel; composite FKs
  keep the channel and organization consistent), `rollouts` (cohort salt,
  baseline, state) with a partial unique index allowing one running/paused
  rollout per channel, `channels.visibility` (public/private; default channels
  are public) and `channel_releases.approved_at`. Triggers forbid undoing a
  withdrawal or approval and enforce rollout transitions.
- **Client protocol (`/v1/client`):** public, rate-limited installation
  registration (default or public channel only; private channels need admin
  assignment) returning a one-time `smi_…` credential stored as a SHA-256 hash;
  `updates/check` (target from the registration, body target must match,
  throttled last-seen/version writes, decision and offer content read in one
  REPEATABLE READ snapshot, short-lived presigned download URL,
  `Cache-Control: no-store`); `updates/authorize` rechecks that the release is
  still the offer before install. Installation credentials work only on client
  routes, and user/API-key credentials do not work there.
- **Manual rollouts and withdrawal:** start (promotes into the channel if
  needed; must be newer than the baseline; channel row lock plus the unique
  index serialize concurrent starts), advance, pause, resume, cancel, channel
  distribution view, and per-channel withdrawal that cancels the release's
  active rollout without revoking it globally. Global revocation now marks the
  release's active rollouts `revoked`.
- **Installations administration:** list (metrics.read), assign to any channel
  including private ones, and delete (revokes the credential), all audited.
- **Configuration:** `DOWNLOAD_URL_TTL_SECONDS`,
  `REGISTRATION_RATE_LIMIT_PER_HOUR`, `LAST_SEEN_WRITE_INTERVAL_SECONDS`.

## Completed in M2

- **ADR 0009 — signed manifest v1:** canonical JSON (RFC 8785 restricted to
  objects, arrays, printable-ASCII strings and non-negative safe integers),
  Ed25519 over the exact submitted bytes, `keyId` = first 32 hex chars of
  SHA-256(raw public key), and the publish checks below.
- **Cross-language test vectors:** `docs/test-vectors/manifest-v1.json`
  (generated reproducibly by `scripts/generate-manifest-vectors.mjs`, test-only
  keys) with a valid vector and four negative ones (tampered bytes, flipped
  signature bit, other key, non-canonical bytes). Verified by the TypeScript
  domain tests (Node `crypto`) and by `shipmap-updater` in Rust
  (`ed25519-dalek` 2 `verify_strict`, `sha2`, `serde_json`).
- **Domain:** strict SemVer parsing and precedence keys (`semver`), release
  state rules (draft → published → revoked, revoked terminal), artifact
  targets (windows/macos/linux × x86_64/aarch64 × 11 package types), manifest
  canonicalization, parsing, signature verification and the
  manifest-vs-release comparison.
- **Schema (migration `CreateReleasesAndArtifacts1797465600000`):**
  `signing_keys`, `releases`, `artifacts`, `channel_releases`. A unique index
  on the build-metadata-free version rejects equal SemVer precedence.
  PostgreSQL triggers enforce immutability independently of the API: release
  identity never changes; status moves only draft → published → revoked; a
  published or revoked release's manifest, signature, key, notes and
  timestamps never change; releases are never deleted; artifacts can be
  inserted, changed or deleted only while their release is a draft; a
  finalized artifact's object key, size and digest never change; only
  published releases enter channels. Composite foreign keys keep artifacts,
  signing keys and channel entries inside their application.
- **Signing keys:** owners/admins register publisher Ed25519 public keys and
  revoke them (user sessions only). Private keys never reach the server.
- **Drafts and artifact handoff (ADR 0003/0007):** create drafts and edit
  their notes; declare an artifact (target, size, SHA-256) and receive a
  short-lived presigned `PUT` URL to a staging key; finalize copies the staged
  object to a fresh, never-reused object key and computes size and SHA-256 over
  that copy, so overwriting staging through a still-valid URL or racing two
  finalizations can never replace a finalized object. Mismatches leave the
  artifact pending with a `failureReason`. Drafts can delete artifacts.
  Uploads above `MAX_ARTIFACT_SIZE_BYTES` (default 4 GiB) are refused.
- **Publish:** requires an active key of the application, a valid signature,
  canonical v1 bytes, matching application/release/version, `issuedAt` at most
  5 minutes ahead, every artifact finalized and the manifest's artifact list
  equal to the finalized set (targets, sizes, digests). The exact bytes,
  digest, signature and key are stored and returned with the release.
- **Promotion and revocation:** published releases are promoted into channels
  of their application (idempotent, no re-upload). Global revocation is
  terminal and removes the release from `ChannelReleasesService.offerable`,
  the offer set M3 update selection will build on.
- **CI API keys on release routes:** the global guard now accepts `shm_…`
  keys. Release routes accept users or keys; a key sees only its own
  application (404 elsewhere) and needs the matching `releases.*` scope (403
  `insufficient_scope`). Administrative routes reject keys with 403
  `user_credentials_required`.
- **Configuration:** `S3_PUBLIC_ENDPOINT` (optional endpoint for presigned
  URLs), `UPLOAD_URL_TTL_SECONDS`, `MAX_ARTIFACT_SIZE_BYTES`. The S3 client
  sends checksums only when required, so presigned PUTs work against
  S3-compatible stores.

## Completed in M1

- **Domain (`@shipmap/domain`):** explicit role → permission matrix for
  Owner/Admin/Publisher/Analyst/Viewer (HANDOVER §5) and a pure
  `evaluateMembershipChange` rule: only owners grant or modify ownership,
  nobody changes their own role, and the last owner can be neither demoted nor
  removed. Slug validation and email normalization. 89 unit tests, including
  every cell of the role matrix.
- **Schema (migration `CreateIdentityAndTenancy1797379200000`):** `users`,
  `auth_sessions`, `refresh_tokens`, `organizations`, `memberships`,
  `applications`, `channels`, `api_keys`, `audit_logs` and the singleton
  `system_bootstrap`. Composite foreign keys enforce in the database that an
  application's default channel belongs to that application and that an API
  key's application belongs to the key's organization; role, scope, status and
  singleton CHECK constraints. `created_at` columns use millisecond precision
  so cursor pagination is exact.
- **Authentication:** Argon2id password hashing (`@node-rs/argon2`, OWASP
  baseline m=19 MiB, t=2, p=1) with timing equalization for unknown accounts;
  HS256 access JWTs (`@nestjs/jwt`, 15 min default) bound to a server-side
  session that is checked on every request; single-use refresh tokens stored as
  SHA-256 hashes and rotated on refresh, where replaying a used token revokes
  the whole session; logout revokes the session immediately; fixed-window login
  rate limiting in Redis per account and per IP. Routes are authenticated by a
  global guard; only `/healthz`, `/readyz` and `/v1/auth/*` are public.
- **Tenancy and access:** every resource route resolves the organization that
  actually owns the resource and checks the caller's membership. Missing
  resources and resources in other tenants both return `404 not_found`;
  members without the permission get `403`. Membership changes lock the
  organization row so concurrent requests cannot remove the last owner.
- **Endpoints (`/v1`):** `auth/login|refresh|logout|activate`, `me`,
  `organizations` (list/create/get/rename), `organizations/:orgId/members`
  (list/add/change role/remove), `organizations/:orgId/applications`
  (list/create; a `stable` default channel is created with each app),
  `applications/:appId` (get/update), `applications/:appId/channels`
  (list/create), `channels/:channelId`, `applications/:appId/api-keys`
  (list/create), `api-keys/:apiKeyId/revoke` and `organizations/:orgId/audit`.
  All lists are cursor-paginated. Documented in `docs/api/openapi.yaml`.
- **Members without an account:** adding an unknown email creates a pending
  user and returns a one-time activation token (7 days) for out-of-band
  delivery; `POST /v1/auth/activate` sets the password once.
- **CI API keys:** application-scoped, scopes limited to `releases.read`,
  `releases.write`, `releases.publish`, mandatory expiry (1–365 days),
  revocable, secret (`shm_<id>_<256-bit secret>`) shown once and stored as a
  SHA-256 hash. `ApiKeysService.verify` authenticates a key for a required
  scope; no route accepts API keys yet (publishing routes arrive in M2).
- **Audit and request IDs:** privileged mutations write an audit record in the
  same transaction (actor, tenant, action, resource, request ID, sanitized
  before/after; credential-like keys are rejected). Every response carries
  `X-Request-Id` (a well-formed inbound value is reused) and every error uses
  the `{code,message,requestId,details?}` envelope.
- **Bootstrap:** `SHIPMAP_BOOTSTRAP_PASSWORD=... npm run bootstrap:owner -w
@shipmap/api -- --email ... --name ... --org-slug ... --org-name ...` creates
  the first owner and organization once; the `system_bootstrap` singleton row
  makes any later run fail without changes. The password is never accepted as
  an argument.
- **Configuration:** new `JWT_ACCESS_SECRET` (≥ 32 chars, placeholder values
  rejected; generated by `npm run setup`), token/session TTLs and login rate
  limit settings in `.env.example`.

## Completed in M0

- npm workspace with strict TypeScript, ESLint, Prettier and project-level
  scripts for build, typecheck, lint, formatting and tests.
- Minimal NestJS API with validated environment configuration and
  `GET /healthz` / `GET /readyz`. Readiness checks PostgreSQL, Redis and the
  configured S3 bucket and returns `503` with per-dependency status when a
  dependency fails.
- Minimal NestJS worker that validates its environment, connects to PostgreSQL
  and Redis, and exits cleanly on shutdown. No job processors are registered in
  M0.
- React + Vite + MUI + TanStack Query dashboard scaffold showing API readiness.
- Shared `@shipmap/contracts` zod schemas and inferred types for health and the
  standard error envelope.
- `@shipmap/domain` package boundary (domain rules begin in M1).
- `@shipmap/database` TypeORM data source, outbox entity, the first migration
  and migration CLI commands (`run`, `revert`, `show`); the outbox table is
  infrastructure for later transactional jobs.
- Rust workspace with minimal `shipmap-sdk`, `shipmap-updater` and
  `shipmap-cli` crates. The CLI has clap-based parsing and a `--version` flag;
  no release commands exist yet.
- Docker Compose local dependencies: PostgreSQL 17, Redis 7 and RustFS as the
  S3-compatible endpoint, with a one-shot `s3-init` job that creates the bucket.
  `npm run setup` generates a git-ignored `.env` with local secrets.
- GitHub Actions CI workflow for Node checks/tests/build, Rust checks, and
  Compose configuration validation.
- `README.md`, `AGENTS.md`, `HANDOVER.md`, ADRs, API contract skeleton and an
  initial threat model.

## Product scope corrections recorded

- **ADR 0008 (supersedes ADR 0005):** MinIO no longer publishes publicly
  pullable official images and LocalStack `stable` refuses to start without a
  license token, so local development uses RustFS (`rustfs/rustfs:1.0.7`).
  Application code still uses only the standard S3 API; no RustFS-specific API
  is used.
- **ADR 0006:** product analytics, session tracking, custom events and crash
  reporting are removed. Only update lifecycle telemetry (update attempts) and
  installation/version registration remain, with strict schemas and no
  arbitrary event properties. The generic `Event` entity, event endpoints,
  Events dashboard and SDK `track`/`flush` APIs are removed from the product
  specification.
- **ADR 0007:** Shipmap never participates in the build pipeline. External
  systems (for example GitHub Actions) build and platform-sign artifacts and
  hand them over ready; Shipmap verifies the handoff, stores artifacts and
  manages releases, channels and rollouts. The CLI is an optional post-build
  release-operations client, not a build tool.

## M6 verification performed

| Check                                                                                  | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `format:check`, `typecheck`                                            | Passed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `npm test` with `TEST_DATABASE_URL`, `TEST_S3_*`, `TEST_RUST_E2E=1`                    | Passed: 352 tests (contracts 9, domain 186, database 37, API 113 incl. 6 M6, 12 M5 and 4 M4 end-to-end, worker 7)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `cargo fmt` / `clippy -D warnings` / `cargo test`                                      | Passed: 38 Rust tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `npm run build` (with `TMP`/`TEMP` in `target/tmp`)                                    | Passed, including the web dashboard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Scheduler suite (`rollout-scheduler.integration.test.ts`, test clock, real PostgreSQL) | 10 tests: dwell boundary to the second; one stage per evaluation after 500 h of downtime with the next stage's dwell starting at entry; hold on insufficient data recorded once, then advance when data arrives; hold on stale data; telemetry from before the stage ignored; pause on threshold breach and no further action; 5 concurrent runs plus a "restarted" worker with a new connection advance exactly once; 10 iterations of revocation racing a completing evaluation never complete after revocation; scheduled start; DB triggers reject stage regression, policy changes and a second active rollout |
| M6 HTTP suite (`m6.integration.test.ts`)                                               | 6 tests: strict policy validation; stage progression observed by real clients with exact cohort sets per stage; pause from real failure reports through the client API and dwell restart on resume; gate bypass requires a reason and is recorded; scheduled rollout holds the slot, offers nothing and is revoked with its release; tenant isolation of rollout and decision routes                                                                                                                                                                                                                                |
| Mutation checks                                                                        | Not restarting the dwell on stage entry failed 3 scheduler tests. Removing the due-time re-check under lock was **not** detected: it is redundant with the candidate filter, `SKIP LOCKED` and the restarted dwell, which each still prevent a double advance                                                                                                                                                                                                                                                                                                                                                       |
| Backup/restore drill                                                                   | `node scripts/ops/backup-restore-check.mjs shipmap_test shipmap-test`: 21 tables / 726 rows and migrations identical after `pg_restore`, 5 guard triggers restored, 7 finalized artifacts verified by size and SHA-256 in the restored bucket                                                                                                                                                                                                                                                                                                                                                                       |
| Real worker + browser                                                                  | Built API and worker (`SCHEDULER_INTERVAL_SECONDS=5`) on `shipmap_test`: the worker advanced a time-only rollout from 5 % to 30 % and paused a gated rollout after 2 of 4 real failure reports (50 % > 20 %); the dashboard showed the alert with its numbers, the stage timeline and history; resume (via the confirmation dialog) restarted the dwell, after which the worker held for insufficient data instead of re-using pre-resume failures; cancel removed the Beta rollout                                                                                                                                 |

## M5 verification performed

| Check                                                               | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `format:check`, `typecheck`                         | Passed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `npm test` with `TEST_DATABASE_URL`, `TEST_S3_*`, `TEST_RUST_E2E=1` | Passed: 316 tests (contracts 9, domain 168, database 27, API 107 incl. 12 M5 and 4 M4 end-to-end, worker 5)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `cargo fmt` / `clippy -D warnings` / `cargo test`                   | Passed: 38 Rust tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `npm run build` (with `TMP`/`TEMP` in `target/tmp`)                 | Passed, including the web dashboard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Mutation check                                                      | Making the latest terminal report overwrite the outcome failed 1 domain and 1 M5 test (concurrent conflicting reports); reverted                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Browser check                                                       | Dashboard served by Vite against the built API on the `shipmap_test` database with seeded data: wrong password shows an error; sign-in; Overview shows 6 active installations, adoption 50/33.3/16.7 % "of 6 active", success 83.3 % "5 of 6 finished attempts", 1 failure `msi_1603`; Releases shows the revoked 1.0.0 with its reason; Channels shows baseline 1.1.0 and a running 25 % rollout; Installations and Audit lists render; reload restores the session; sign-out clears the refresh token and returns to sign-in; no console errors besides the deliberate 401 |

The M5 suite (`apps/api/src/m5.integration.test.ts`, 12 tests) covers
order-independent and duplicate-safe ingestion, three concurrent requests with
conflicting outcomes for one attempt (counted once), strict schema rejection
(unknown states, extra properties, free-text error codes, batch bounds),
foreign/mismatched release and rollout ids, stale and future timestamps, the
per-installation rate limit, the per-application switch, credential
separation, update metrics with denominators, pending and overdue attempts,
adoption within the window, viewer/analyst/CI-key/foreign-member access, and
60 concurrent batches (3000 reports) ingested in about 3 seconds locally with
exact counts, then retried with every report reported as a duplicate and no
change to the metrics.

## M4 verification performed

| Check                                                                  | Result                                                                                                                                             |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cargo fmt` / `cargo clippy -D warnings` / `cargo test --workspace`    | Passed: 35 Rust tests (updater 16, SDK 14, CLI 5)                                                                                                  |
| `npm run lint`, `format:check`, `typecheck`                            | Passed                                                                                                                                             |
| `npm test` with `TEST_DATABASE_URL`, `TEST_S3_*` and `TEST_RUST_E2E=1` | Passed: 290 tests (contracts 9, domain 161, database 22, API 95 incl. the 4 M4 end-to-end tests, worker 3)                                         |
| `npm run build` with `TMP`/`TEMP` pointing inside `target/`            | Passed for all packages, API, worker **and web** (see below)                                                                                       |
| Mutation check                                                         | Disabling the SHA-256 comparison in `download_verified` failed the SDK corrupted-artifact test and the end-to-end storage-tampering test; reverted |

End-to-end (`apps/api/src/m4.e2e.test.ts`): the full API listens on a loopback
port against PostgreSQL and RustFS; the compiled `shipmap` CLI generates a
signing key (never printed), creates, uploads, signs locally and publishes
1.0.0, 2.0.0 and 3.0.0 and rolls them out; the compiled SDK example, running as
1.0.0, receives 2.0.0, downloads and verifies it, records the attempt and
"installs" the verified bytes; relaunched as 2.0.0 it reports the attempt as
succeeded and is up to date. After the stored 3.0.0 object is replaced
directly in S3, the client rejects the download with a SHA-256 mismatch and the
installer never receives bytes. An unreachable server yields an error within
seconds, and the CLI exits 3 when publishing with an unregistered key, 2
without an API key and 4 when the server is unreachable, without printing the
key.

**Environment finding:** native tools in this development environment cannot
delete files in the user `%TEMP%` directory. That was the cause of the earlier
`vite build` failures (esbuild) and also broke MSVC compilation of `ring`
(rustls). With `TMP`/`TEMP` pointing at the git-ignored `target/tmp`, both
build. This is an environment restriction, not a project defect.

## M3 verification performed

Same environment as M2 (PostgreSQL 17 and RustFS 1.0.7 in Docker).

| Check                                                       | Result                                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `npm run format:check`, `npm run typecheck` | Passed                                                                                                                          |
| `npm test` with `TEST_DATABASE_URL` and `TEST_S3_*`         | Passed: 286 tests (contracts 9, domain 161, database integration 22, API 91 incl. 21 M1, 24 M2 and 22 M3 integration, worker 3) |
| `cargo fmt` / `cargo clippy -D warnings` / `cargo test`     | Passed: 9 Rust tests, including the shared cohort and manifest vectors                                                          |
| Migration round trip on `shipmap_test`                      | `revert` → `run` of the M3 migration succeeded                                                                                  |
| Mutation checks                                             | Allowing equal-version offers failed 3 domain and 6 M3 tests; ignoring the cohort failed 2 domain and 3 M3 tests; reverted      |
| `npm run build`                                             | Packages, API and worker built; web `vite build` still fails with the environmental esbuild temp-file error                     |

The M3 suite (`apps/api/src/m3.integration.test.ts`) registers a fleet of 20
installations and checks, at 0, 2500, 5000 and 7500 bps, that the set offered
the candidate equals exactly the set the cohort function selects with the
rollout's stored salt, and that it only grows. It also covers registration
rules and rate limiting, credential separation, target validation,
baseline-at-100% with a downloaded artifact whose digest and signed manifest
verify, pause/resume/advance/cancel rules, no downgrades, completion and
baseline replacement, not-newer-than-baseline rejection, revocation fallback
and recovery offers, revocation of an active rollout, withdrawal (including of
the baseline), authorize/superseded/revoked, unsupported targets, five
concurrent rollout starts with exactly one winner, private-channel assignment,
installation deletion and cross-tenant probes of every rollout and
installation route.

## M2 verification performed

Run on Windows with Node.js 24.13.1 against the Docker Compose PostgreSQL 17
and RustFS 1.0.7 services (scratch database `shipmap_test`, bucket
`shipmap-test`).

| Check                                                       | Result                                                                                                                                                            |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `npm run format:check`, `npm run typecheck` | Passed                                                                                                                                                            |
| `npm test` with `TEST_DATABASE_URL` and `TEST_S3_*`         | Passed: 219 tests (contracts 9, domain 123, database integration 15, API 69 including 21 M1 and 24 M2 HTTP integration tests, worker 3)                           |
| `cargo fmt` / `cargo clippy -D warnings` / `cargo test`     | Passed: 7 Rust tests, including the shared manifest vectors                                                                                                       |
| Migration round trip on `shipmap_test`                      | `revert` → `run` of the M2 migration succeeded                                                                                                                    |
| Mutation checks                                             | Disabling signature verification failed 7 M2 tests; disabling the API-key application binding failed 2; changes reverted                                          |
| `npm run build`                                             | Packages, API and worker built; web `vite build` still fails with the environmental esbuild temp-file error (`Access is denied`) described in the M1 verification |

The M2 suite (`apps/api/src/m2.integration.test.ts`) uploads real bytes
through presigned URLs to RustFS and signs manifests with freshly generated
Ed25519 keys. It covers key registration rules, strict versions and equal
precedence, API-key scopes and binding, the full upload → finalize → publish →
promote → revoke path, digest/size/missing-upload/oversize rejection,
non-replacement of finalized objects after staging is overwritten, draft
artifact deletion, every publish rejection (unknown or revoked key, bad
signature, tampered bytes, non-canonical bytes, wrong digest/target/missing
target, wrong release/version/application, future `issuedAt`, no artifacts,
pending artifacts, double publish), immutability of published releases, 11
release-route probes from another tenant and from a foreign API key, and audit
entries with the acting principal type.

## M1 verification performed

Run on Windows with Node.js 24.13.1 against the Docker Compose PostgreSQL 17
service, using the scratch database `shipmap_test`.

| Check                                                       | Result                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run lint`, `npm run format:check`, `npm run typecheck` | Passed                                                                                                                                                                                                                                                                                   |
| `npm test` with `TEST_DATABASE_URL=.../shipmap_test`        | Passed: 153 tests (contracts 9, domain 89, database integration 8, API 44 including 21 HTTP + PostgreSQL integration tests, worker 3)                                                                                                                                                    |
| Migration round trip on `shipmap_test`                      | `run` → `revert` → `run` all succeeded                                                                                                                                                                                                                                                   |
| Mutation check of the tenant-isolation test                 | Temporarily granting non-members access to applications made the isolation test fail on `GET /v1/applications/:id`; change reverted                                                                                                                                                      |
| `cargo fmt` / `cargo clippy -D warnings` / `cargo test`     | Passed (no Rust changes in M1)                                                                                                                                                                                                                                                           |
| `npm run build`                                             | Packages, API and worker built. **Web `vite build` failed in this environment**: esbuild could not delete its own temp file (`Access is denied`) — reproduced with M0's contracts too and with another `TEMP` directory, so it is environmental, not caused by M1. Web typecheck passed. |

The API integration suite (`apps/api/src/m1.integration.test.ts`) boots the
full Nest application over HTTP against real PostgreSQL. It covers credential
rejection, forged/missing tokens, refresh rotation and reuse-triggered session
revocation, refresh expiry, logout, login rate limiting, request IDs, 17
cross-tenant probes (every M1 resource route returns 404 and changes nothing),
the role matrix over HTTP, privilege escalation and last-owner guards,
immediate effect of member removal, pending-account activation and expiry, API
key scopes/expiry/revocation/tampering, pagination and audit content, and
one-time bootstrap. Redis is replaced by an in-memory rate limiter in that
suite; the suite resets the schema and refuses to run unless the database name
contains `test`.

## M0 verification performed

Run on Windows with Node.js 24.13.1, npm 11.8.0, Rust 1.92.0-nightly,
PostgreSQL 18.4 (temporary local instance) and Docker CLI 27.0.3. Commands were
run from the repository root unless noted.

| Check                                                                                 | Result                                                                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `npm ci --no-audit --no-fund`                                                         | Passed (860 packages installed from `package-lock.json`)                                                     |
| `npm run lint`                                                                        | Passed                                                                                                       |
| `npm run format:check`                                                                | Passed                                                                                                       |
| `npm run typecheck`                                                                   | Passed for packages, API, worker and web                                                                     |
| `npm test` with `TEST_DATABASE_URL` pointing at a temporary PostgreSQL 18.4 database  | Passed: 21 tests (contracts 5, database integration 2, API 11, worker 3); `@shipmap/domain` has no tests yet |
| `npm run build`                                                                       | Passed for all packages, API, worker and web (Vite production build)                                         |
| `cargo fmt --all -- --check`                                                          | Passed                                                                                                       |
| `cargo clippy --workspace --all-targets -- -D warnings`                               | Passed                                                                                                       |
| `cargo test --workspace`                                                              | Passed (3 unit tests across the workspace)                                                                   |
| `npm run db:show` / `db:migrate` / `db:show` / `db:revert` against a scratch database | Passed; migration applied, reported up to date, and reverted                                                 |
| `docker compose config --quiet` with `.env` generated by `npm run setup`              | Passed                                                                                                       |

The database integration test ran real migrations against PostgreSQL 18.4 and
inserted/read back an outbox row. The API health routes were exercised through
a Nest application with mocked dependency checks (HTTP status, body and
`Cache-Control: no-store`). No browser UI verification was performed.

## Not verified / known gaps

Reviewed against the code on 2026-12-18, after merging the parallel gap
branches (ADRs 0014–0017, 0019, 0021); items fixed since M6 were removed.

**Never run for real**

- The Windows MSI path is tested against the real Windows Installer on
  Windows 11 (`crates/shipmap-sdk/tests/windows_msi.rs`, `TEST_WINDOWS_MSI=1`,
  and the `Windows MSI` CI job; see above). Not covered there: an account
  name with spaces and non-ASCII letters, cancellation through a real UI,
  and the new CI job had not run on GitHub when this was written. The macOS
  adapters have not been run on a Mac: the bundle swap
  script ran only under a POSIX shell, and its Unix tests ran only on Linux
  (WSL). The Linux `deb` / `rpm` adapter has not run `pkexec` with apt-get or
  dnf, and no Linux adapter has updated a real application.
- Email was delivered only to Mailpit, never through a real provider over TLS;
  the health-gate pause alert was not exercised end to end (its template and
  fan-out are tested).
- The worker's connection lifecycle (start, Redis and database outages,
  shutdown, SIGTERM) is integration-tested against real PostgreSQL and Redis
  through a TCP proxy; a real server restart or a network partition that
  drops packets (instead of refusing connections) was not exercised.
- The backup drill runs against the local Compose stack, not a production
  backup system.
- The dashboard has no automated UI tests; it is checked by hand in a browser.

**Not implemented**

- Platforms: Windows MSI, macOS (`zip` / `app-tar-gz` bundles, `pkg`) and
  Linux (`appimage`, `tar-gz`, `deb` via apt-get, `rpm` via dnf) adapters
  exist; no `dmg` support, no zypper or pacman, and no platform signature
  check for Linux packages (ADR 0014). The installation credential lives in
  an app-scoped file unless the host enables the SDK feature
  `os-credential-store` (ADR 0017); its macOS Keychain and Linux Secret
  Service paths have not been run.
- Accounts: sessions store no IP address; sessions created before ADR 0018
  have no User-Agent and show as Unknown browser. Membership changes still
  count a disabled owner as an owner.
- Deletion (ADR 0019): no soft delete or undo (restore from backup); no
  preview endpoint that counts what a deletion would remove; storage is
  purged inside the request, not by a worker job.
- Rollouts: the scheduler polls (default 60 s) instead of using delayed jobs,
  which is enough at MVP scale.
- Installations: the registration quota is an instance setting with no
  dashboard view.
- Telemetry: by decision (ADR 0016) the server records offers but not check
  completions (only the throttled `last_seen_at`); the funnel covers only
  offers made after the change. Metrics are computed on demand from indexed
  PostgreSQL tables and were only exercised at test scale.
- Artifacts: verification moved to the worker (ADR 0015); hashing speed for
  multi-gigabyte artifacts was not measured, and the worker must run for
  artifacts to finalize. Metadata freshness is the optional signed, expiring
  channel head (ADR 0021); full TUF is not implemented.
- Audit log: filtering by application or time range exists in the API
  (ADR 0020) but the dashboard does not offer it yet.

- Open from the security review (low): msiexec re-reads the file after
  re-verification (the adapter now starts `msiexec.exe` by absolute path from
  the system directory), and the threat model's claim that Windows enforces
  the MSI's Authenticode signature is unverified; the macOS `pkg` adapter
  does not compare the signer with the installed application's team. (The
  missing rate limits on invitation email, token redemption and webhook
  pings were fixed the same day; see below.)

**Accepted behavior to keep in mind**

- Adding a member by email reveals whether that email already has an account
  on the instance (no activation token is returned for existing accounts).
- A release revoked after an update check can still be downloaded through an
  already issued URL until it expires (`authorize` rechecks before install).
- Behind a reverse proxy the API must see real client IPs for the per-IP
  limits to mean anything.

## Decisions

- Modular monolith with separately deployed API and worker: ADR 0001.
- Organization-scoped tenancy with explicit membership/permission checks:
  ADR 0002.
- S3-compatible, immutable artifact storage and short-lived presigned URLs:
  ADR 0003.
- Publisher-owned Ed25519 signing keys; server stores public keys and verifies
  only: ADR 0004.
- RustFS for local S3-compatible storage: ADR 0008 (supersedes ADR 0005).
- Update-only telemetry; no product analytics, custom events or crash
  reporting: ADR 0006.
- Shipmap never participates in the build pipeline: ADR 0007.
- Optional OS credential store for the installation credential (SDK feature
  `os-credential-store`, off by default): ADR 0017.
- Enrollment tokens for private channels, a per-application registration
  quota and server-recorded offers with an offer → install funnel; no
  check-completion events: ADR 0016.
- Dependency choices: TypeScript 5.9 with ts-jest/Jest 29 (ts-jest does not yet
  support TypeScript 6/7), NestJS 11, ESLint 10, React 19, Vite 7, MUI 7,
  TanStack Query 5, Zod 4, TypeORM 0.3, clap 4. Version ranges are pinned in
  `package-lock.json` and `Cargo.lock`.

- M1 authentication: Argon2id via `@node-rs/argon2` (prebuilt N-API, no
  node-gyp) and HS256 JWTs via `@nestjs/jwt`/`jsonwebtoken`; `jose` 6 was not
  used because it is ESM-only and incompatible with the CommonJS Jest setup.
  Refresh, activation and API-key secrets are 256-bit random values hashed with
  SHA-256 (they are not passwords).
- Non-members get `404`, members without permission get `403`.
- Instance administrator (ADR 0018, accepted 2026-12-18): a user flag separate
  from organization roles; the first one comes from `bootstrap:owner` or the
  `admin:grant` CLI; disabling refuses (never transfers) for the only active
  owner of an organization; administrator-issued reset tokens follow ADR 0012.
- Email (ADR 0012, accepted 2026-12-17): optional SMTP via `nodemailer`
  (`SMTP_URL`, `MAIL_FROM`, `PUBLIC_URL`), a mail queue in PostgreSQL sent by
  the worker, invitation, added-to-organization, password-reset and
  password-changed emails with tokens in the URL fragment, and alerts as a
  fan-out of existing events to subscribed members. With email off nothing
  changes.
- Editing a staged rollout's plan (current and later stages and gates,
  versioned) and audit entries by application: ADR 0020.
- Signed manifest v1 format: ADR 0009. Rust verification uses `ed25519-dalek`
  2.x rather than the just-released 3.0 to stay on the widely reviewed API.
- Artifact objects are written once to random, never-reused keys; finalize
  hashes the copy rather than the writable staging object.
- Artifact verification runs in the worker with PostgreSQL claims; finalize
  answers `202 verifying` and clients poll the release: ADR 0015.
- Deleting organizations, applications and channels (ADR 0019, accepted
  2026-12-18): immediate hard delete confirmed by the slug, no grace period;
  objects purged after the commit with `storage:gc` as the safety net; audit
  history kept.

## Blockers

None. In this development environment, builds that spawn native tools need
`TMP`/`TEMP` pointing inside the repository (see M4 verification).

## Next tasks

1. Dashboard: design the offer funnel on Overview, the artifact
   verification states on Releases, the instance audit log
   (`GET /v1/admin/audit`) and the audit filters by application and time.
2. Post-MVP candidates: running the macOS adapters on a Mac against real
   signed bundles, the Linux adapters against real AppImages and packages,
   and the SDK's OS credential store on macOS and Linux.
