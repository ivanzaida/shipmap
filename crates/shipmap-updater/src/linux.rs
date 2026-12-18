//! Linux installer adapters (ADR 0014).
//!
//! [`LinuxAppImageAdapter`] replaces the running AppImage file and
//! [`LinuxTarballAdapter`] replaces an installation directory with the single
//! directory in a `tar-gz`. Both stage the new files next to the installed
//! ones and start a small helper that waits for the application to exit
//! before swapping them. [`LinuxPackageAdapter`] installs a `deb` or `rpm`
//! with the system package manager through `pkexec`, which asks the user to
//! authenticate. All of them run only the system tools named here, by
//! absolute path and with separate arguments.

use crate::adapter::{InstallError, PlatformAdapter};
use crate::download::VerifiedArtifact;
use crate::error::UpdateError;
pub use crate::process::Invocation;
use crate::process::{run, spawn_detached, StagingDirectory};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

const SH: &str = "/bin/sh";
const PKEXEC: &str = "/usr/bin/pkexec";
const APT_GET: &str = "/usr/bin/apt-get";
const DNF: &str = "/usr/bin/dnf";
/// GNU tar, at `/bin/tar` on distributions without a merged `/usr`.
const TAR: [&str; 2] = ["/usr/bin/tar", "/bin/tar"];

/// How long the helper waits for the application to exit, in seconds.
pub const SWAP_WAIT_SECONDS: u32 = 600;

/// The helper that swaps the installed file or directory. It is a fixed
/// script: every path and number reaches it as a positional parameter and is
/// only ever expanded in double quotes, so no value is parsed as shell code.
///
/// `$1` process id, `$2` seconds to wait, `$3` staged file or directory,
/// `$4` installed one, `$5` backup path, `$6` staging directory, `$7` the
/// absolute path of the program to start afterwards, or empty.
pub const SWAP_SCRIPT: &str = r#"pid=$1; wait=$2; staged=$3; target=$4; backup=$5; staging=$6; relaunch=$7
waited=0
while kill -0 "$pid" 2>/dev/null; do
  if [ "$waited" -ge "$wait" ]; then rm -rf -- "$staging"; exit 1; fi
  sleep 1
  waited=$((waited + 1))
done
if ! mv -- "$target" "$backup"; then rm -rf -- "$staging"; exit 1; fi
if ! mv -- "$staged" "$target"; then
  mv -- "$backup" "$target"
  rm -rf -- "$staging"
  exit 1
fi
rm -rf -- "$backup" "$staging"
if [ -n "$relaunch" ]; then "$relaunch" </dev/null >/dev/null 2>&1 & fi
exit 0
"#;

/// The root helper the package adapter runs through `pkexec`. Like the swap
/// script it is fixed: every value is a positional parameter, only expanded in
/// double quotes. It copies the package into a fresh directory only root can
/// write, checks the copy against the signed SHA-256 and installs that copy,
/// so replacing the user's download while the authentication dialog is open
/// installs nothing.
///
/// `$1` the downloaded package, `$2` its signed SHA-256 (lowercase hex),
/// `$3` the file suffix the package manager expects (`.deb` or `.rpm`), then
/// the package manager and its options; the copy's path is appended to them.
pub const PACKAGE_INSTALL_SCRIPT: &str = r#"src=$1; sum=$2; suffix=$3
shift 3
umask 077
dir=$(/usr/bin/mktemp -d /var/tmp/shipmap-install.XXXXXXXXXX) || exit 70
trap '/bin/rm -rf -- "$dir"' EXIT
copy="$dir/package$suffix"
/bin/cp -- "$src" "$copy" || exit 71
actual=$(/usr/bin/sha256sum -- "$copy") || exit 72
actual=${actual%% *}
if [ "$actual" != "$sum" ]; then exit 73; fi
"$@" "$copy"
"#;

/// Exit code of the root helper when the copy does not match the signed digest.
pub const PACKAGE_DIGEST_MISMATCH: i32 = 73;

/// Replaces the installed AppImage file with a verified `appimage` artifact.
#[derive(Debug, Clone)]
pub struct LinuxAppImageAdapter {
    /// The installed AppImage, e.g. `/home/ada/Applications/Desk.AppImage`.
    /// Its directory must be writable: the new file is staged there so the
    /// swap is a rename on one file system.
    pub appimage_path: PathBuf,
    /// The process the helper waits for before swapping, normally this one.
    pub wait_for_pid: u32,
    /// Start the new AppImage after the swap.
    pub relaunch: bool,
}

impl LinuxAppImageAdapter {
    /// For the running application: the AppImage the runtime names in
    /// `APPIMAGE`, this process, and relaunch after the swap.
    pub fn for_current_app() -> Result<Self, InstallError> {
        Ok(Self {
            appimage_path: appimage_from_env(std::env::var_os("APPIMAGE"))?,
            wait_for_pid: std::process::id(),
            relaunch: true,
        })
    }

    /// The helper invocation that swaps `staged` into [`Self::appimage_path`].
    pub fn swap_command(&self, staged: &Path, staging: &Path, backup: &Path) -> Invocation {
        swap_command(
            self.wait_for_pid,
            staged,
            &self.appimage_path,
            backup,
            staging,
            self.relaunch.then_some(self.appimage_path.as_path()),
        )
    }
}

impl PlatformAdapter for LinuxAppImageAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        if artifact.package_type() != "appimage" {
            return Err(InstallError::WrongPackageType {
                expected: "appimage",
                actual: artifact.package_type().to_owned(),
            });
        }
        artifact.reverify()?;
        if !cfg!(target_os = "linux") {
            return Err(InstallError::UnsupportedPlatform);
        }
        let (parent, name) = installed_entry(
            &self.appimage_path,
            EntryKind::File,
            "the installed AppImage is missing, not a file or a symbolic link",
        )?;
        let permissions = fs::metadata(&self.appimage_path)?.permissions();
        let id = uuid::Uuid::new_v4();
        let staging = parent.join(format!(".shipmap-staging-{id}"));
        let backup = backup_path(parent, name, id);

        // create_dir fails if anything already exists at the path.
        fs::create_dir(&staging)?;
        let mut guard = StagingDirectory {
            path: staging.clone(),
            keep: false,
        };
        let staged = staging.join(name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staged)?;
        // The staged copy holds exactly the bytes that were hashed, so the
        // file cannot change between verification and use.
        artifact.stream_verified(&mut file)?;
        file.sync_all()?;
        drop(file);
        if !is_appimage(&read_header(&staged)?) {
            return Err(InstallError::InvalidBundle("the update is not an AppImage"));
        }
        fs::set_permissions(&staged, permissions)?;

        spawn_detached(self.swap_command(&staged, &staging, &backup))?;
        guard.keep = true;
        Ok(())
    }
}

/// Replaces an installation directory with the single top-level directory
/// of a verified `tar-gz` archive.
#[derive(Debug, Clone)]
pub struct LinuxTarballAdapter {
    /// The installed directory, e.g. `/home/ada/.local/share/desk`. Its
    /// parent must be writable: the new tree is staged there so the swap is
    /// a rename on one file system.
    pub install_dir: PathBuf,
    /// The process the helper waits for before swapping, normally this one.
    pub wait_for_pid: u32,
    /// The program to start after the swap. It must lie inside
    /// [`Self::install_dir`], and the archive must contain a file at the same
    /// relative path, or the update is refused before anything changes.
    pub relaunch: Option<PathBuf>,
}

impl LinuxTarballAdapter {
    /// For the running application installed in `install_dir`: this process,
    /// and relaunch of the current executable after the swap. The executable
    /// must lie inside `install_dir`.
    pub fn for_current_app(install_dir: impl AsRef<Path>) -> Result<Self, InstallError> {
        let install_dir = fs::canonicalize(install_dir)?;
        let executable = std::env::current_exe()?;
        relaunch_relative(&install_dir, &executable)?;
        Ok(Self {
            install_dir,
            wait_for_pid: std::process::id(),
            relaunch: Some(executable),
        })
    }

    /// Extracts a gzip tarball read from standard input into `directory`.
    /// GNU tar strips leading `/` and refuses members with `..`.
    pub fn extract_command(tar: &str, directory: &Path) -> Invocation {
        (
            OsString::from(tar),
            vec![
                OsString::from("-x"),
                OsString::from("-z"),
                OsString::from("-f"),
                OsString::from("-"),
                OsString::from("-C"),
                directory.as_os_str().to_owned(),
                OsString::from("--no-same-owner"),
            ],
        )
    }

    /// The helper invocation that swaps `staged` into [`Self::install_dir`].
    pub fn swap_command(&self, staged: &Path, staging: &Path, backup: &Path) -> Invocation {
        swap_command(
            self.wait_for_pid,
            staged,
            &self.install_dir,
            backup,
            staging,
            self.relaunch.as_deref(),
        )
    }
}

impl PlatformAdapter for LinuxTarballAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        if artifact.package_type() != "tar-gz" {
            return Err(InstallError::WrongPackageType {
                expected: "tar-gz",
                actual: artifact.package_type().to_owned(),
            });
        }
        artifact.reverify()?;
        if !cfg!(target_os = "linux") {
            return Err(InstallError::UnsupportedPlatform);
        }
        let (parent, name) = installed_entry(
            &self.install_dir,
            EntryKind::Directory,
            "the installation directory is missing, not a directory or a symbolic link",
        )?;
        let relaunch = self
            .relaunch
            .as_deref()
            .map(|program| relaunch_relative(&self.install_dir, program))
            .transpose()?;
        let tar = find_tool(&TAR).ok_or(InstallError::MissingTool("tar"))?;
        let id = uuid::Uuid::new_v4();
        let staging = parent.join(format!(".shipmap-staging-{id}"));
        let backup = backup_path(parent, name, id);

        fs::create_dir(&staging)?;
        let mut guard = StagingDirectory {
            path: staging.clone(),
            keep: false,
        };
        extract_verified(artifact, Self::extract_command(tar, &staging))?;
        let staged = staged_directory(&staging)?;
        if let Some(relative) = relaunch {
            if !fs::metadata(staged.join(relative)).is_ok_and(|metadata| metadata.is_file()) {
                return Err(InstallError::InvalidBundle(
                    "the archive has no program at the path the application relaunches",
                ));
            }
        }

        spawn_detached(self.swap_command(&staged, &staging, &backup))?;
        guard.keep = true;
        Ok(())
    }
}

/// Installs a verified `deb` with `apt-get` or `rpm` with `dnf`, run as root
/// through `pkexec`, which asks the user to authenticate. `install` blocks
/// until the package manager finishes, so call it off the UI thread and do
/// not exit before it returns: polkit authorizes `pkexec` for its parent
/// process. Restart the application afterwards.
#[derive(Debug, Clone, Copy, Default)]
pub struct LinuxPackageAdapter;

impl LinuxPackageAdapter {
    /// The exact program and arguments for a package type, or `None` if this
    /// adapter does not install that type: `pkexec` runs the fixed root
    /// helper with the package, its signed SHA-256 and the package manager.
    /// `package` must be absolute.
    pub fn command(package_type: &str, package: &Path, sha256: &str) -> Option<Invocation> {
        let (suffix, manager) = Self::manager(package_type)?;
        let mut arguments: Vec<OsString> = [SH, "-c", PACKAGE_INSTALL_SCRIPT, "shipmap-install"]
            .iter()
            .map(OsString::from)
            .collect();
        arguments.push(package.as_os_str().to_owned());
        arguments.push(OsString::from(sha256));
        arguments.push(OsString::from(suffix));
        arguments.extend(manager.iter().map(OsString::from));
        Some((OsString::from(PKEXEC), arguments))
    }

    /// The suffix and package-manager command for a package type.
    fn manager(package_type: &str) -> Option<(&'static str, &'static [&'static str])> {
        let manager: &'static [&'static str] = match package_type {
            // --no-remove aborts rather than remove other packages; the
            // dpkg options keep locally changed configuration files without
            // prompting.
            "deb" => &[
                APT_GET,
                "install",
                "--yes",
                "--no-remove",
                "-o",
                "Dpkg::Options::=--force-confdef",
                "-o",
                "Dpkg::Options::=--force-confold",
            ],
            // dnf install never removes packages without --allowerasing.
            "rpm" => &[DNF, "install", "--assumeyes"],
            _ => return None,
        };
        Some((
            if package_type == "deb" {
                ".deb"
            } else {
                ".rpm"
            },
            manager,
        ))
    }
}

impl PlatformAdapter for LinuxPackageAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        let (manager, manager_name) = match artifact.package_type() {
            "deb" => (APT_GET, "apt-get"),
            "rpm" => (DNF, "dnf"),
            other => {
                return Err(InstallError::WrongPackageType {
                    expected: "deb or rpm",
                    actual: other.to_owned(),
                })
            }
        };
        artifact.reverify()?;
        if !cfg!(target_os = "linux") {
            return Err(InstallError::UnsupportedPlatform);
        }
        if !Path::new(PKEXEC).is_file() {
            return Err(InstallError::MissingTool("pkexec"));
        }
        if !Path::new(manager).is_file() {
            return Err(InstallError::MissingTool(manager_name));
        }
        let package = fs::canonicalize(artifact.path())?;
        let invocation = Self::command(artifact.package_type(), &package, artifact.sha256())
            .ok_or_else(|| InstallError::WrongPackageType {
                expected: "deb or rpm",
                actual: artifact.package_type().to_owned(),
            })?;
        // pkexec exits with 126 when the user dismisses the authentication
        // dialog and 127 when authorization is refused; the helper exits with
        // PACKAGE_DIGEST_MISMATCH when the file changed after reverify().
        match run("pkexec", invocation) {
            Err(InstallError::Tool {
                code: Some(PACKAGE_DIGEST_MISMATCH),
                ..
            }) => Err(InstallError::Verification(
                crate::error::UpdateError::DigestMismatch,
            )),
            other => other.map(|_| ()),
        }
    }
}

/// The AppImage path from the value of `APPIMAGE`, which the AppImage
/// runtime sets to the absolute path of the running file.
pub fn appimage_from_env(value: Option<OsString>) -> Result<PathBuf, InstallError> {
    let path = PathBuf::from(value.ok_or(InstallError::NotAnAppImage)?);
    if !path.has_root() {
        return Err(InstallError::NotAnAppImage);
    }
    Ok(path)
}

/// Whether a file starts like an AppImage: the ELF magic, then `AI` and the
/// AppImage type (1 or 2) at offset 8. A format check, not a signature.
pub fn is_appimage(header: &[u8]) -> bool {
    header.get(..4) == Some(b"\x7fELF".as_slice())
        && header.get(8..10) == Some(b"AI".as_slice())
        && matches!(header.get(10), Some(1 | 2))
}

/// The relaunched program's path inside the installation directory. It must
/// be a plain relative path below `install_dir`.
pub fn relaunch_relative(install_dir: &Path, program: &Path) -> Result<PathBuf, InstallError> {
    let outside = || {
        InstallError::InvalidBundle(
            "the relaunched program is not inside the installation directory",
        )
    };
    let relative = program.strip_prefix(install_dir).map_err(|_| outside())?;
    let plain = relative
        .components()
        .all(|component| matches!(component, Component::Normal(_)));
    if relative.as_os_str().is_empty() || !plain {
        return Err(outside());
    }
    Ok(relative.to_path_buf())
}

/// The single directory an archive extracted into `staging`. Anything else
/// (nothing, several entries, a file or a symbolic link) is refused.
pub fn staged_directory(staging: &Path) -> Result<PathBuf, InstallError> {
    let invalid = || InstallError::InvalidBundle("the archive must contain exactly one directory");
    let mut entries = fs::read_dir(staging)?;
    let entry = entries.next().ok_or_else(invalid)??;
    if entries.next().is_some() {
        return Err(invalid());
    }
    let path = entry.path();
    if !fs::symlink_metadata(&path)?.is_dir() {
        return Err(invalid());
    }
    Ok(path)
}

fn swap_command(
    pid: u32,
    staged: &Path,
    target: &Path,
    backup: &Path,
    staging: &Path,
    relaunch: Option<&Path>,
) -> Invocation {
    (
        OsString::from(SH),
        vec![
            OsString::from("-c"),
            OsString::from(SWAP_SCRIPT),
            OsString::from("shipmap-swap"),
            OsString::from(pid.to_string()),
            OsString::from(SWAP_WAIT_SECONDS.to_string()),
            staged.as_os_str().to_owned(),
            target.as_os_str().to_owned(),
            backup.as_os_str().to_owned(),
            staging.as_os_str().to_owned(),
            relaunch.map_or_else(OsString::new, |path| path.as_os_str().to_owned()),
        ],
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum EntryKind {
    File,
    Directory,
}

/// The parent directory and name of the installed file or directory, which
/// must be an absolute path to a real entry of the expected kind.
fn installed_entry<'a>(
    path: &'a Path,
    kind: EntryKind,
    problem: &'static str,
) -> Result<(&'a Path, &'a OsStr), InstallError> {
    let invalid = || InstallError::InvalidBundle(problem);
    if !path.has_root() {
        return Err(invalid());
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| invalid())?;
    let expected = match kind {
        EntryKind::File => metadata.is_file(),
        EntryKind::Directory => metadata.is_dir(),
    };
    if !expected {
        return Err(invalid());
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => Ok((parent, name)),
        _ => Err(invalid()),
    }
}

fn backup_path(parent: &Path, name: &OsStr, id: uuid::Uuid) -> PathBuf {
    let mut backup = OsString::from(".");
    backup.push(name);
    backup.push(format!(".shipmap-old-{id}"));
    parent.join(backup)
}

/// The first candidate path that is an existing file.
fn find_tool<'a>(candidates: &[&'a str]) -> Option<&'a str> {
    candidates
        .iter()
        .copied()
        .find(|candidate| Path::new(candidate).is_file())
}

fn read_header(path: &Path) -> Result<Vec<u8>, InstallError> {
    let mut header = Vec::with_capacity(16);
    File::open(path)?.take(16).read_to_end(&mut header)?;
    Ok(header)
}

/// Streams the artifact through the hash check into the extractor's
/// standard input, so the extracted tree comes from exactly the bytes that
/// were verified. On a mismatch the caller removes what was extracted.
fn extract_verified(
    artifact: &VerifiedArtifact,
    (program, arguments): Invocation,
) -> Result<(), InstallError> {
    let mut child = Command::new(program)
        .args(arguments)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    // Dropping the pipe at the end of the arm tells tar the input ended.
    let streamed = match child.stdin.take() {
        Some(mut input) => artifact.stream_verified(&mut input),
        None => Err(UpdateError::Io(std::io::Error::other(
            "the extractor has no standard input",
        ))),
    };
    let status = child.wait()?;
    match streamed {
        Err(
            error @ (UpdateError::DigestMismatch
            | UpdateError::SizeMismatch
            | UpdateError::UnsafeDirectory),
        ) => Err(error.into()),
        _ if !status.success() => Err(InstallError::Tool {
            tool: "tar",
            code: status.code(),
        }),
        other => other.map_err(InstallError::from),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(invocation: &Invocation) -> (String, Vec<String>) {
        (
            invocation.0.to_string_lossy().into_owned(),
            invocation
                .1
                .iter()
                .map(|a| a.to_string_lossy().into_owned())
                .collect(),
        )
    }

    #[test]
    fn installs_packages_through_a_verifying_root_helper() {
        let package = Path::new("/data/shipmap-x.deb");
        let sum = "ab".repeat(32);
        let (program, args) =
            strings(&LinuxPackageAdapter::command("deb", package, &sum).expect("deb"));
        assert_eq!(program, "/usr/bin/pkexec");
        assert_eq!(
            args,
            [
                "/bin/sh",
                "-c",
                PACKAGE_INSTALL_SCRIPT,
                "shipmap-install",
                "/data/shipmap-x.deb",
                sum.as_str(),
                ".deb",
                "/usr/bin/apt-get",
                "install",
                "--yes",
                "--no-remove",
                "-o",
                "Dpkg::Options::=--force-confdef",
                "-o",
                "Dpkg::Options::=--force-confold",
            ]
        );
        let (_, rpm) = strings(
            &LinuxPackageAdapter::command("rpm", Path::new("/data/shipmap-x.rpm"), &sum)
                .expect("rpm"),
        );
        assert_eq!(
            rpm[4..],
            [
                "/data/shipmap-x.rpm",
                sum.as_str(),
                ".rpm",
                "/usr/bin/dnf",
                "install",
                "--assumeyes"
            ]
        );
        for other in ["appimage", "tar-gz", "msi", "pkg", "zip"] {
            assert!(LinuxPackageAdapter::command(other, package, &sum).is_none());
        }
        // The script reads each value once, into a variable, and installs
        // only the checked copy.
        assert!(PACKAGE_INSTALL_SCRIPT.contains(r#"if [ "$actual" != "$sum" ]; then exit 73; fi"#));
        assert!(PACKAGE_INSTALL_SCRIPT.ends_with("\"$@\" \"$copy\"\n"));
    }

    #[test]
    fn extracts_tarballs_from_standard_input() {
        let (program, args) = strings(&LinuxTarballAdapter::extract_command(
            "/usr/bin/tar",
            Path::new("/opt/.shipmap-staging-1"),
        ));
        assert_eq!(program, "/usr/bin/tar");
        assert_eq!(
            args,
            [
                "-x",
                "-z",
                "-f",
                "-",
                "-C",
                "/opt/.shipmap-staging-1",
                "--no-same-owner"
            ]
        );
    }

    #[test]
    fn passes_every_value_to_the_swap_script_as_a_parameter() {
        let adapter = LinuxAppImageAdapter {
            appimage_path: "/home/ada/Desk $(rm -rf ~).AppImage".into(),
            wait_for_pid: 4242,
            relaunch: true,
        };
        let (program, args) = strings(&adapter.swap_command(
            Path::new("/home/ada/.s/Desk.AppImage"),
            Path::new("/home/ada/.s"),
            Path::new("/home/ada/.Desk.AppImage.old"),
        ));
        assert_eq!(program, "/bin/sh");
        assert_eq!(args[..2], ["-c".to_owned(), SWAP_SCRIPT.to_owned()]);
        assert_eq!(
            args[2..],
            [
                "shipmap-swap",
                "4242",
                "600",
                "/home/ada/.s/Desk.AppImage",
                "/home/ada/Desk $(rm -rf ~).AppImage",
                "/home/ada/.Desk.AppImage.old",
                "/home/ada/.s",
                "/home/ada/Desk $(rm -rf ~).AppImage"
            ]
        );
        let quiet = LinuxAppImageAdapter {
            relaunch: false,
            ..adapter
        };
        let (_, args) =
            strings(&quiet.swap_command(Path::new("/s/x"), Path::new("/s"), Path::new("/b")));
        assert_eq!(args.last().map(String::as_str), Some(""));

        let tarball = LinuxTarballAdapter {
            install_dir: "/opt/desk".into(),
            wait_for_pid: 7,
            relaunch: Some("/opt/desk/bin/desk".into()),
        };
        let (_, args) = strings(&tarball.swap_command(
            Path::new("/opt/.s/desk-2"),
            Path::new("/opt/.s"),
            Path::new("/opt/.desk.old"),
        ));
        assert_eq!(
            args[3..],
            [
                "7",
                "600",
                "/opt/.s/desk-2",
                "/opt/desk",
                "/opt/.desk.old",
                "/opt/.s",
                "/opt/desk/bin/desk"
            ]
        );
        // The script reads each parameter once, into a variable it only
        // expands in double quotes.
        for parameter in ["$1", "$2", "$3", "$4", "$5", "$6", "$7"] {
            assert_eq!(SWAP_SCRIPT.matches(parameter).count(), 1);
        }
    }

    #[test]
    fn takes_the_appimage_path_only_from_an_absolute_appimage_value() {
        assert!(matches!(
            appimage_from_env(None),
            Err(InstallError::NotAnAppImage)
        ));
        assert!(matches!(
            appimage_from_env(Some("Desk.AppImage".into())),
            Err(InstallError::NotAnAppImage)
        ));
        assert!(matches!(
            appimage_from_env(Some("".into())),
            Err(InstallError::NotAnAppImage)
        ));
        assert_eq!(
            appimage_from_env(Some("/home/ada/Desk.AppImage".into())).expect("absolute"),
            PathBuf::from("/home/ada/Desk.AppImage")
        );
    }

    #[test]
    fn recognizes_appimage_headers() {
        let mut type2 = b"\x7fELF\x02\x01\x01\x00AI\x02\x00\x00\x00\x00\x00".to_vec();
        assert!(is_appimage(&type2));
        type2[10] = 1;
        assert!(is_appimage(&type2));
        type2[10] = 3;
        assert!(!is_appimage(&type2));
        assert!(!is_appimage(b"\x7fELF\x02\x01\x01\x00\x00\x00\x00\x00"));
        assert!(!is_appimage(b"#!/bin/sh\nAI\x02"));
        assert!(!is_appimage(b"\x7fELF"));
        assert!(!is_appimage(b""));
    }

    #[test]
    fn relaunches_only_programs_inside_the_installation() {
        let dir = Path::new("/opt/desk");
        assert_eq!(
            relaunch_relative(dir, Path::new("/opt/desk/bin/desk")).expect("inside"),
            PathBuf::from("bin/desk")
        );
        for outside in [
            "/opt/desk",
            "/opt/desktop/desk",
            "/usr/bin/desk",
            "/opt/desk/../evil",
            "/opt/desk/bin/../../evil",
        ] {
            assert!(
                relaunch_relative(dir, Path::new(outside)).is_err(),
                "{outside}"
            );
        }
    }

    #[test]
    fn accepts_exactly_one_staged_directory() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(matches!(
            staged_directory(dir.path()),
            Err(InstallError::InvalidBundle(_))
        ));
        fs::create_dir(dir.path().join("desk-2")).expect("tree");
        assert_eq!(
            staged_directory(dir.path()).expect("one directory"),
            dir.path().join("desk-2")
        );
        fs::create_dir(dir.path().join("other")).expect("second");
        assert!(staged_directory(dir.path()).is_err());

        let file = tempfile::tempdir().expect("tempdir");
        fs::write(file.path().join("desk"), b"not a directory").expect("file");
        assert!(staged_directory(file.path()).is_err());
    }

    #[test]
    fn checks_the_installed_entry_kind_and_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let file = dir.path().join("Desk.AppImage");
        fs::write(&file, b"old").expect("file");
        let (parent, name) =
            installed_entry(&file, EntryKind::File, "problem").expect("installed file");
        assert_eq!((parent, name), (dir.path(), OsStr::new("Desk.AppImage")));
        assert!(installed_entry(&file, EntryKind::Directory, "problem").is_err());
        assert!(installed_entry(dir.path(), EntryKind::File, "problem").is_err());
        assert!(installed_entry(dir.path(), EntryKind::Directory, "problem").is_ok());
        assert!(installed_entry(&dir.path().join("missing"), EntryKind::File, "p").is_err());
        assert!(installed_entry(Path::new("Desk.AppImage"), EntryKind::File, "p").is_err());
    }

    #[test]
    fn picks_the_first_installed_tool() {
        let dir = tempfile::tempdir().expect("tempdir");
        let tool = dir.path().join("tar");
        fs::write(&tool, b"").expect("tool");
        let missing = dir.path().join("missing");
        let missing = missing.to_string_lossy().into_owned();
        let tool = tool.to_string_lossy().into_owned();
        assert_eq!(
            find_tool(&[missing.as_str(), tool.as_str()]),
            Some(tool.as_str())
        );
        assert_eq!(find_tool(&[missing.as_str()]), None);
    }

    #[test]
    fn names_backups_next_to_the_installed_entry() {
        let id = uuid::Uuid::nil();
        assert_eq!(
            backup_path(Path::new("/opt"), OsStr::new("desk"), id),
            Path::new("/opt").join(format!(".desk.shipmap-old-{id}"))
        );
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symbolic_link_posing_as_the_staged_directory() {
        let outside = tempfile::tempdir().expect("tempdir");
        let staging = tempfile::tempdir().expect("tempdir");
        std::os::unix::fs::symlink(outside.path(), staging.path().join("desk")).expect("symlink");
        assert!(staged_directory(staging.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symbolic_link_as_the_installed_entry() {
        let dir = tempfile::tempdir().expect("tempdir");
        let real = dir.path().join("Desk.AppImage");
        fs::write(&real, b"old").expect("file");
        let link = dir.path().join("Link.AppImage");
        std::os::unix::fs::symlink(&real, &link).expect("symlink");
        assert!(installed_entry(&link, EntryKind::File, "problem").is_err());
    }

    #[cfg(target_os = "linux")]
    mod swap {
        use super::*;
        use std::time::{Duration, Instant};

        fn exited_pid() -> u32 {
            let mut child = Command::new("true").spawn().expect("spawn true");
            let pid = child.id();
            child.wait().expect("wait");
            pid
        }

        fn run_swap((program, args): Invocation) -> bool {
            Command::new(program)
                .args(args)
                .status()
                .expect("run helper")
                .success()
        }

        #[test]
        fn swaps_an_appimage_and_cleans_up() {
            let root = tempfile::tempdir().expect("tempdir");
            let adapter = LinuxAppImageAdapter {
                appimage_path: root.path().join("Desk.AppImage"),
                wait_for_pid: exited_pid(),
                relaunch: false,
            };
            fs::write(&adapter.appimage_path, "1").expect("old");
            let staging = root.path().join(".shipmap-staging-t");
            let staged = staging.join("Desk.AppImage");
            fs::create_dir(&staging).expect("staging");
            fs::write(&staged, "2").expect("new");
            let backup = root.path().join(".Desk.AppImage.shipmap-old-t");
            assert!(run_swap(adapter.swap_command(&staged, &staging, &backup)));
            assert_eq!(
                fs::read_to_string(&adapter.appimage_path).expect("new file"),
                "2"
            );
            assert!(!backup.exists());
            assert!(!staging.exists());
        }

        #[test]
        fn swaps_a_directory_and_relaunches_the_program() {
            let root = tempfile::tempdir().expect("tempdir");
            let install_dir = root.path().join("desk");
            fs::create_dir_all(install_dir.join("bin")).expect("installed");
            fs::write(install_dir.join("version"), "1").expect("old");
            let staging = root.path().join(".shipmap-staging-t");
            let staged = staging.join("desk-2");
            fs::create_dir_all(staged.join("bin")).expect("staged");
            fs::write(staged.join("version"), "2").expect("new");
            let marker = root.path().join("relaunched");
            let program = staged.join("bin/desk");
            fs::write(
                &program,
                format!("#!/bin/sh\necho started > '{}'\n", marker.display()),
            )
            .expect("program");
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&program, fs::Permissions::from_mode(0o755))
                    .expect("executable");
            }
            let adapter = LinuxTarballAdapter {
                relaunch: Some(install_dir.join("bin/desk")),
                install_dir,
                wait_for_pid: exited_pid(),
            };
            let backup = root.path().join(".desk.shipmap-old-t");
            assert!(run_swap(adapter.swap_command(&staged, &staging, &backup)));
            assert_eq!(
                fs::read_to_string(adapter.install_dir.join("version")).expect("new tree"),
                "2"
            );
            assert!(!backup.exists());
            assert!(!staging.exists());
            let started = Instant::now();
            while !marker.exists() && started.elapsed() < Duration::from_secs(10) {
                std::thread::sleep(Duration::from_millis(50));
            }
            assert!(marker.exists(), "the new program was started");
        }

        #[test]
        fn keeps_the_installed_appimage_when_the_new_one_cannot_move() {
            let root = tempfile::tempdir().expect("tempdir");
            let adapter = LinuxAppImageAdapter {
                appimage_path: root.path().join("Desk.AppImage"),
                wait_for_pid: exited_pid(),
                relaunch: false,
            };
            fs::write(&adapter.appimage_path, "1").expect("old");
            let staging = root.path().join(".shipmap-staging-t");
            fs::create_dir(&staging).expect("staging");
            let backup = root.path().join(".Desk.AppImage.shipmap-old-t");
            assert!(!run_swap(adapter.swap_command(
                &staging.join("Desk.AppImage"),
                &staging,
                &backup
            )));
            assert_eq!(
                fs::read_to_string(&adapter.appimage_path).expect("old file restored"),
                "1"
            );
            assert!(!backup.exists());
            assert!(!staging.exists());
        }
    }

    #[cfg(target_os = "linux")]
    mod package_helper {
        use super::*;
        use sha2::{Digest, Sha256};
        use std::process::Command;

        fn hex(bytes: &[u8]) -> String {
            Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        }

        /// Runs the root helper as the current user, with `/bin/cp` standing
        /// in for the package manager so the "installed" copy can be checked.
        fn helper(package: &Path, sum: &str, installed: &Path) -> std::process::ExitStatus {
            Command::new(SH)
                .args(["-c", PACKAGE_INSTALL_SCRIPT, "shipmap-install"])
                .arg(package)
                .arg(sum)
                .arg(".deb")
                .args(["/bin/sh", "-c", r#"/bin/cp -- "$1" "$0""#])
                .arg(installed)
                .status()
                .expect("run helper")
        }

        #[test]
        fn installs_the_checked_copy() {
            let dir = tempfile::tempdir().expect("tempdir");
            let package = dir.path().join("shipmap-x.deb");
            std::fs::write(&package, b"genuine package").expect("write");
            let installed = dir.path().join("installed");
            assert!(helper(&package, &hex(b"genuine package"), &installed).success());
            assert_eq!(
                std::fs::read(&installed).expect("installed"),
                b"genuine package"
            );
        }

        #[test]
        fn refuses_a_package_replaced_after_verification() {
            let dir = tempfile::tempdir().expect("tempdir");
            let package = dir.path().join("shipmap-x.deb");
            std::fs::write(&package, b"swapped by an attacker").expect("write");
            let installed = dir.path().join("installed");
            let status = helper(&package, &hex(b"genuine package"), &installed);
            assert_eq!(status.code(), Some(PACKAGE_DIGEST_MISMATCH));
            assert!(!installed.exists(), "nothing reaches the package manager");
        }
    }
}
