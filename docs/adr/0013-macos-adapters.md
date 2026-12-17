# ADR 0013: macOS installer adapters

- **Status:** Accepted
- **Date:** 2026-12-17
- **Refines:** ADR 0010 (client trust and the MSI adapter), ADR 0007 (outside
  the build pipeline)

## Context

HANDOVER §10 asks for macOS adapters once the Windows MSI path works end to
end, using OS-native code signing and notarization, handling locked binaries
and preserving user data. macOS has no system installer that replaces a
running per-user application the way Windows Installer does. Most macOS
applications ship a signed and notarized `.app` bundle in a `zip`
(`ditto -c -k --keepParent`) or a tarball, and some ship a signed `pkg`.
Shipmap already accepts `zip`, `app-tar-gz`, `pkg` and `dmg` package types; it
never builds, modifies or signs any of them.

## Decision

Two adapters in `shipmap-updater`, exported by the SDK. Like the MSI adapter
they accept only a `VerifiedArtifact`, refuse other package types, re-hash the
file immediately before use and refuse to run on other operating systems.
They run only system tools, by absolute path and with separate arguments.

### `MacAppBundleAdapter` (`zip`, `app-tar-gz`)

1. The installed bundle (`app_path`, by default the outermost `.app` that
   contains the running executable) must be an `.app` directory, not a
   symbolic link.
2. Its designated requirement is read with
   `codesign --display --requirements -`. An unsigned installed application
   cannot be updated by this adapter.
3. The archive is extracted with `ditto -x -k` (zip, restores extended
   attributes) or `tar -x -z` (bsdtar, refuses absolute and `..` members) into
   a new hidden staging directory next to the installed bundle, so the swap
   is a rename on one volume. A parent directory the user cannot write to
   fails here, before anything changes.
4. The staging directory must contain exactly one entry: a real `.app`
   directory.
5. `codesign --verify --deep --strict -R=<installed requirement>` must pass
   for the new bundle. A new bundle from another team or with another
   identifier is refused even when the manifest signature is valid, so a
   leaked Shipmap signing key alone cannot replace the application.
6. A detached helper (`/bin/sh -c` with a fixed script, `SWAP_SCRIPT`) waits
   up to 10 minutes for the application's process to exit, moves the
   installed bundle to a hidden backup, moves the new one into place, removes
   the backup and the staging directory, and opens the new bundle if asked.
   If the new bundle cannot be moved in, the backup is moved back. If the
   application does not exit in time, the staging directory is removed and
   nothing changes.

Success is still detected on the next launch (ADR 0010): if the swap did not
happen, the old version starts and the attempt is recorded as failed.

### `MacPkgAdapter` (`pkg`)

`pkgutil --check-signature` must pass; the package is then opened in Installer
(`open -b com.apple.installer`), which shows the signer and asks the user to
confirm and authenticate. The application should exit afterwards. Installing
system-wide packages silently would need a privileged helper, which Shipmap
does not ship.

### Not supported

`dmg` (mounting and copying out of a disk image) is not supported; publishers
can ship the same bundle as a `zip`. No Linux adapter exists yet.

## Consequences

- The fixed helper script is a shell process, unlike `msiexec`. Every value
  reaches it as a positional parameter that is only expanded in double quotes,
  so paths are never parsed as shell code; the script is a constant in the
  updater and not something a publisher or server can supply (HANDOVER's
  "arbitrary shell scripts" stay out of scope).
- Gatekeeper is not asked to assess the new bundle (`spctl`): the downloaded
  file carries no quarantine attribute, so the bundle's code signature,
  checked against the installed bundle's designated requirement, is the
  platform check. Notarization remains the external pipeline's job (ADR 0007).
- If the process ID is reused before the helper checks it, the helper waits
  until the timeout and changes nothing.
- A local attacker who can write the application's parent directory can
  already replace the bundle; that is outside the update channel's threat
  model.
- Verified on Windows only: unit tests of every command, the requirement
  parser, the staging checks, re-verification and refusal paths, a mutation
  that removes re-verification, and the helper script run by hand under a
  POSIX shell (swap, roll-back and timeout). The swap tests run on Unix CI.
  The adapters have not been run on a Mac against real signed bundles or
  Installer.

## Alternatives considered

- **Swapping the bundle while the application runs:** rejected; a running
  application may still load frameworks and resources from its bundle.
- **A separate helper executable shipped with the SDK:** rejected for now; it
  would have to be bundled and signed by every host application. The fixed
  script needs only `/bin/sh`.
- **Extracting in Rust (`zip`, `tar` crates):** rejected; they do not restore
  the extended attributes a signed bundle can depend on, and `ditto` is what
  Apple's own tools use.
- **Silent `installer -pkg`:** needs root; rejected without a privileged
  helper.
