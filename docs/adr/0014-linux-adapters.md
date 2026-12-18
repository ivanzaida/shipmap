# ADR 0014: Linux installer adapters

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0010 (client trust and the MSI adapter), ADR 0013 (macOS
  adapters), ADR 0007 (outside the build pipeline)

## Context

HANDOVER §10 asks for Linux adapters once the first platform path works end
to end. Shipmap accepts four Linux package types: `appimage`, `deb`, `rpm`
and `tar-gz`. Unlike Windows Installer and macOS code signing, Linux has no
platform code-signing check that applies to every desktop application:

- **AppImage:** a type 2 AppImage can carry an embedded GPG signature, but
  no tool that checks it is part of a typical desktop installation.
- **deb:** apt verifies signed repository metadata, not a local `.deb` file;
  per-package signatures (`debsig-verify`) are rarely used and not checked
  by apt or dpkg.
- **rpm:** a package may carry an embedded signature. Whether dnf checks it
  for a local file depends on the system's dnf configuration, and the check
  needs the publisher's key in the rpm keyring.
- **tar-gz:** no signature at all.

The application must still exit for its files to be replaced cleanly, and
nothing may be installed silently as root.

## Decision

Three adapters in `shipmap-updater` (`linux.rs`), exported by the SDK. Like
the MSI and macOS adapters they accept only a `VerifiedArtifact`, refuse
other package types before touching anything, re-hash the file immediately
before use and refuse to run on other operating systems. They run only
system tools, by absolute path and with separate arguments. Shipmap's
manifest signature and SHA-256 (ADR 0009/0010) are the only integrity check
these adapters enforce: no platform signature check is claimed for any
Linux format.

### `LinuxAppImageAdapter` (`appimage`)

1. The installed AppImage (`appimage_path`, by default the absolute path in
   `APPIMAGE`, which the AppImage runtime sets) must be an absolute path to
   a regular file, not a symbolic link.
2. The artifact is streamed through the SHA-256 check into a new file in a
   hidden staging directory next to the installed one, so the staged copy
   holds exactly the bytes that matched the signed manifest, and the swap is
   a rename on one file system. A directory the user cannot write to fails
   here, before anything changes.
3. The staged file must start like an AppImage (ELF magic, then `AI` and
   type 1 or 2 at offset 8). This is a format check against publishing the
   wrong file, not a signature.
4. The staged file gets the installed file's permissions.
5. A detached helper (`/bin/sh -c` with the fixed `SWAP_SCRIPT`) waits up to
   10 minutes for the application's process to exit, moves the installed
   file to a hidden backup, moves the new one into place, removes the backup
   and the staging directory, and starts the new AppImage if asked. If the
   new file cannot be moved in, the backup is moved back. If the application
   does not exit in time, the staging directory is removed and nothing
   changes.

### `LinuxTarballAdapter` (`tar-gz`)

For applications installed as a directory tree, for example under
`~/.local/share/<app>` or a user-writable `/opt/<app>`.

1. The installation directory (`install_dir`) must be an absolute path to a
   real directory, not a symbolic link. `for_current_app(install_dir)` also
   requires the running executable to lie inside it.
2. The artifact is streamed through the SHA-256 check into GNU tar's
   standard input (`tar -x -z -f - -C <staging> --no-same-owner`), so the
   extracted tree comes from exactly the verified bytes. GNU tar strips
   leading `/` and refuses members with `..`. If the digest does not match
   after the last byte, the staging directory is removed.
3. The archive must contain exactly one top-level entry, a real directory;
   it replaces the installation directory whatever it is called.
4. If a program is to be relaunched, it must lie inside the installation
   directory and the new tree must contain a file at the same relative path.
   Otherwise the update is refused before anything changes.
5. The same helper script swaps the directories as for AppImage.

### `LinuxPackageAdapter` (`deb`, `rpm`)

The package is installed by the system package manager as root through
`pkexec`, which shows the command to the user and asks for authentication
through the desktop's polkit agent:

- `deb`:

  ```text
  pkexec /usr/bin/apt-get install --yes --no-remove
    -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold
    <absolute path>
  ```

  `--no-remove` aborts instead of removing other packages;
  the dpkg options keep locally changed configuration files without a
  prompt. apt resolves dependencies from the configured repositories.

- `rpm`: `pkexec /usr/bin/dnf install --assumeyes <absolute path>`. dnf does
  not remove packages unless `--allowerasing` is given.

**Verified as root (amended 2026-12-18, after a security review).** The
download directory is writable by anything running as the user, and the
package manager reads the file only after the user has authenticated, so a
process of the same user could swap the file between `reverify()` and the
root install. `pkexec` therefore runs a fixed `/bin/sh` root helper
(`PACKAGE_INSTALL_SCRIPT`) with the package path, its signed SHA-256, the
suffix and the package-manager command above as positional parameters. It
copies the package into a fresh directory under `/var/tmp` that only root can
write (`mktemp -d`, umask 077), checks the copy with `sha256sum`, installs
that copy, and removes the directory. A copy that does not match exits 73,
reported as `DigestMismatch`, and nothing reaches the package manager. The
authentication dialog therefore names `/bin/sh` rather than the package
manager.

The path is made absolute (`canonicalize`), so it is read as a file and never
as an option. If `pkexec`, `apt-get` or `dnf` is missing the adapter fails
with `MissingTool`; other package managers (zypper, pacman) are not
supported. `install` blocks until the package manager finishes, because
polkit authorizes `pkexec` for its parent process: the application must not
exit while the dialog is open, and restarts itself afterwards. A dismissed
dialog (exit 126) or refused authorization (127) is reported as a failed
`pkexec` run.

Success is still detected on the next launch (ADR 0010): if the swap or the
package installation did not happen, the old version starts and the attempt
is recorded as failed.

## Consequences

- With no platform signature, a leaked Shipmap signing key is enough to
  replace a Linux application through the update channel (on macOS the
  code-signing requirement still stands in the way). Publishers who need a
  second factor on Linux can ship rpm packages and enable signature checks
  for local packages on their systems; Shipmap does not configure that.
- `deb`/`rpm` installation re-verifies the file and then lets the package
  manager read it; the window between those steps is the same as for MSI and
  `pkg` (ADR 0010/0013). AppImage and tar-gz have no such window.
- The swap helper is a shell process. Every value reaches it as a positional
  parameter that is only expanded in double quotes, so paths are never
  parsed as shell code; the script is a constant in the updater, not
  something a publisher or server can supply.
- If the process ID is reused before the helper checks it, the helper waits
  until the timeout and changes nothing.
- A local attacker who can write the installed file's directory can already
  replace the application; that is outside the update channel's threat
  model.
- A system-wide AppImage or tree in a directory the user cannot write to is
  not updated; the adapter fails before changing anything. There is no
  privileged swap.

## Alternatives considered

- **Swapping while the application runs:** Linux allows renaming over a
  running executable, but the application may still load libraries and
  resources from its tree, and relaunching must follow the exit anyway.
- **AppImageUpdate / zsync delta updates:** would bypass Shipmap's signed
  manifest and need an extra tool.
- **Checking the AppImage's embedded signature:** needs a verifier that is
  not installed on typical desktops and a key distribution scheme; rejected
  for now rather than half implemented.
- **Handing `deb`/`rpm` files to the desktop's software centre (`xdg-open`,
  PackageKit `pkcon install-local`):** behaviour differs widely between
  desktops (some no longer open local `.deb` files) and success cannot be
  observed; `pkexec` with the distribution's own package manager is
  predictable and still asks the user.
- **`dpkg -i` / `rpm -U`:** do not resolve dependencies.
- **Extracting tar-gz in Rust (`tar` crate):** GNU tar is present on every
  supported distribution and already refuses unsafe member names; streaming
  the verified bytes into it keeps the trust boundary in one place.
