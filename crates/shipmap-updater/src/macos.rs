//! macOS installer adapters (ADR 0013).
//!
//! [`MacAppBundleAdapter`] replaces an installed `.app` bundle with the one in
//! a verified `zip` or `app-tar-gz` archive: it extracts the archive next to
//! the installed bundle, requires the new bundle's code signature to satisfy
//! the installed bundle's designated requirement, and starts a small helper
//! that waits for the application to exit before swapping the bundles.
//! [`MacPkgAdapter`] checks a verified `pkg`'s signature and opens it in
//! Installer. Both run only the system tools named here, by absolute path and
//! with separate arguments.

use crate::adapter::{InstallError, PlatformAdapter};
use crate::download::VerifiedArtifact;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const CODESIGN: &str = "/usr/bin/codesign";
const DITTO: &str = "/usr/bin/ditto";
const TAR: &str = "/usr/bin/tar";
const SH: &str = "/bin/sh";
const OPEN: &str = "/usr/bin/open";
const PKGUTIL: &str = "/usr/sbin/pkgutil";
const INSTALLER_BUNDLE_ID: &str = "com.apple.installer";

/// How long the helper waits for the application to exit, in seconds.
pub const SWAP_WAIT_SECONDS: u32 = 600;

/// The helper that swaps the bundles. It is a fixed script: every path and
/// number reaches it as a positional parameter and is only ever expanded in
/// double quotes, so no value is parsed as shell code.
///
/// `$1` process id, `$2` seconds to wait, `$3` staged bundle, `$4` installed
/// bundle, `$5` backup path, `$6` staging directory, `$7` `1` to relaunch.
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
if [ "$relaunch" = 1 ]; then "/usr/bin/open" "$target"; fi
exit 0
"#;

/// A program and its arguments, run without a shell unless the program is
/// the fixed [`SWAP_SCRIPT`].
pub type Invocation = (OsString, Vec<OsString>);

/// Replaces an installed `.app` bundle with the bundle in a verified `zip`
/// (as made by `ditto -c -k --keepParent`) or `app-tar-gz` archive.
#[derive(Debug, Clone)]
pub struct MacAppBundleAdapter {
    /// The installed bundle to replace, e.g. `/Applications/Desk.app`. Its
    /// parent directory must be writable: the new bundle is staged there so
    /// the swap is a rename on one volume.
    pub app_path: PathBuf,
    /// The process the helper waits for before swapping, normally this one.
    pub wait_for_pid: u32,
    /// Open the new bundle after the swap.
    pub relaunch: bool,
}

impl MacAppBundleAdapter {
    /// For the running application: the bundle that contains the current
    /// executable, this process, and relaunch after the swap.
    pub fn for_current_app() -> Result<Self, InstallError> {
        let executable = std::env::current_exe()?;
        let app_path = enclosing_bundle(&executable).ok_or(InstallError::NotInAppBundle)?;
        Ok(Self {
            app_path,
            wait_for_pid: std::process::id(),
            relaunch: true,
        })
    }

    /// The extraction command for a package type, or `None` if this adapter
    /// does not install that type.
    pub fn extract_command(
        package_type: &str,
        archive: &Path,
        directory: &Path,
    ) -> Option<Invocation> {
        match package_type {
            // ditto restores the extended attributes and resource forks a
            // signed bundle may carry.
            "zip" => Some((
                OsString::from(DITTO),
                vec![
                    OsString::from("-x"),
                    OsString::from("-k"),
                    archive.as_os_str().to_owned(),
                    directory.as_os_str().to_owned(),
                ],
            )),
            // bsdtar refuses absolute paths and `..` members by default.
            "app-tar-gz" => Some((
                OsString::from(TAR),
                vec![
                    OsString::from("-x"),
                    OsString::from("-z"),
                    OsString::from("-f"),
                    archive.as_os_str().to_owned(),
                    OsString::from("-C"),
                    directory.as_os_str().to_owned(),
                ],
            )),
            _ => None,
        }
    }

    /// Prints the installed bundle's designated requirement.
    pub fn requirement_command(app: &Path) -> Invocation {
        (
            OsString::from(CODESIGN),
            vec![
                OsString::from("--display"),
                OsString::from("--requirements"),
                OsString::from("-"),
                app.as_os_str().to_owned(),
            ],
        )
    }

    /// Verifies a bundle's signature, nested code included, against a
    /// requirement.
    pub fn verify_command(app: &Path, requirement: &str) -> Invocation {
        (
            OsString::from(CODESIGN),
            vec![
                OsString::from("--verify"),
                OsString::from("--deep"),
                OsString::from("--strict"),
                // `=` marks requirement text rather than a file path.
                OsString::from(format!("-R={requirement}")),
                app.as_os_str().to_owned(),
            ],
        )
    }

    /// The helper invocation that swaps `staged` into [`Self::app_path`].
    pub fn swap_command(&self, staged: &Path, staging: &Path, backup: &Path) -> Invocation {
        (
            OsString::from(SH),
            vec![
                OsString::from("-c"),
                OsString::from(SWAP_SCRIPT),
                OsString::from("shipmap-swap"),
                OsString::from(self.wait_for_pid.to_string()),
                OsString::from(SWAP_WAIT_SECONDS.to_string()),
                staged.as_os_str().to_owned(),
                self.app_path.as_os_str().to_owned(),
                backup.as_os_str().to_owned(),
                staging.as_os_str().to_owned(),
                OsString::from(if self.relaunch { "1" } else { "0" }),
            ],
        )
    }

    fn installed_bundle(&self) -> Result<(&Path, &OsStr), InstallError> {
        let invalid =
            || InstallError::InvalidBundle("the installed application is not an .app bundle");
        if !is_bundle_name(self.app_path.file_name()) {
            return Err(invalid());
        }
        let metadata = fs::symlink_metadata(&self.app_path).map_err(|_| invalid())?;
        if !metadata.is_dir() {
            return Err(invalid());
        }
        match (self.app_path.parent(), self.app_path.file_name()) {
            (Some(parent), Some(name)) if !parent.as_os_str().is_empty() => Ok((parent, name)),
            _ => Err(invalid()),
        }
    }
}

impl PlatformAdapter for MacAppBundleAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        let extract = |directory: &Path| {
            Self::extract_command(artifact.package_type(), artifact.path(), directory).ok_or_else(
                || InstallError::WrongPackageType {
                    expected: "zip or app-tar-gz",
                    actual: artifact.package_type().to_owned(),
                },
            )
        };
        // Refuse other package types before touching anything.
        extract(artifact.path())?;
        artifact.reverify()?;
        if !cfg!(target_os = "macos") {
            return Err(InstallError::UnsupportedPlatform);
        }
        let (parent, name) = self.installed_bundle()?;
        let requirement =
            designated_requirement(&run("codesign", Self::requirement_command(&self.app_path))?)
                .ok_or(InstallError::CodeSignature)?;

        let id = uuid::Uuid::new_v4();
        let staging = parent.join(format!(".shipmap-staging-{id}"));
        let mut backup_name = OsString::from(".");
        backup_name.push(name);
        backup_name.push(format!(".shipmap-old-{id}"));
        let backup = parent.join(backup_name);

        // create_dir fails if anything already exists at the path.
        fs::create_dir(&staging)?;
        let mut guard = StagingDirectory {
            path: staging.clone(),
            keep: false,
        };
        run("extract", extract(&staging)?)?;
        let staged = staged_bundle(&staging)?;
        run_checked(Self::verify_command(&staged, &requirement))
            .map_err(|_| InstallError::CodeSignature)?;

        let (program, arguments) = self.swap_command(&staged, &staging, &backup);
        let mut helper = Command::new(program);
        helper
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        detach(&mut helper);
        helper.spawn()?;
        guard.keep = true;
        Ok(())
    }
}

/// Checks a verified `pkg`'s signature with `pkgutil` and opens it in
/// Installer, which asks the user to confirm and authenticate. The
/// application should exit once Installer is open.
#[derive(Debug, Clone, Copy, Default)]
pub struct MacPkgAdapter;

impl MacPkgAdapter {
    /// Fails unless the package carries a valid signature.
    pub fn check_command(pkg: &Path) -> Invocation {
        (
            OsString::from(PKGUTIL),
            vec![
                OsString::from("--check-signature"),
                pkg.as_os_str().to_owned(),
            ],
        )
    }

    /// Opens the package in Installer, whatever app handles `.pkg` files.
    pub fn open_command(pkg: &Path) -> Invocation {
        (
            OsString::from(OPEN),
            vec![
                OsString::from("-b"),
                OsString::from(INSTALLER_BUNDLE_ID),
                pkg.as_os_str().to_owned(),
            ],
        )
    }
}

impl PlatformAdapter for MacPkgAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        if artifact.package_type() != "pkg" {
            return Err(InstallError::WrongPackageType {
                expected: "pkg",
                actual: artifact.package_type().to_owned(),
            });
        }
        artifact.reverify()?;
        if !cfg!(target_os = "macos") {
            return Err(InstallError::UnsupportedPlatform);
        }
        run_checked(Self::check_command(artifact.path()))
            .map_err(|_| InstallError::CodeSignature)?;
        run("open", Self::open_command(artifact.path()))?;
        Ok(())
    }
}

/// The outermost `.app` directory that contains `executable`, so a helper
/// app nested inside the main bundle resolves to the main bundle.
pub fn enclosing_bundle(executable: &Path) -> Option<PathBuf> {
    executable
        .ancestors()
        .skip(1)
        .filter(|path| is_bundle_name(path.file_name()))
        .last()
        .map(Path::to_path_buf)
}

/// The requirement text from `codesign --display --requirements -` output,
/// e.g. `designated => identifier "com.example.desk" and anchor apple generic …`.
pub fn designated_requirement(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let (_, requirement) = line.split_once("designated => ")?;
        let requirement = requirement.trim();
        (!requirement.is_empty()).then(|| requirement.to_owned())
    })
}

/// The single `.app` directory an archive extracted into `staging`. Anything
/// else (no bundle, several entries, a file or a symbolic link) is refused.
pub fn staged_bundle(staging: &Path) -> Result<PathBuf, InstallError> {
    let invalid =
        || InstallError::InvalidBundle("the archive must contain exactly one .app bundle");
    let mut entries = fs::read_dir(staging)?;
    let entry = entries.next().ok_or_else(invalid)??;
    if entries.next().is_some() || !is_bundle_name(Some(&entry.file_name())) {
        return Err(invalid());
    }
    let path = entry.path();
    if !fs::symlink_metadata(&path)?.is_dir() {
        return Err(invalid());
    }
    Ok(path)
}

fn is_bundle_name(name: Option<&OsStr>) -> bool {
    name.and_then(OsStr::to_str)
        .and_then(|name| name.strip_suffix(".app"))
        .is_some_and(|stem| !stem.is_empty())
}

/// Removes the staging directory unless the helper took it over.
struct StagingDirectory {
    path: PathBuf,
    keep: bool,
}

impl Drop for StagingDirectory {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

/// Runs a tool to completion and returns its standard output and error.
fn run(tool: &'static str, (program, arguments): Invocation) -> Result<String, InstallError> {
    let output = Command::new(program)
        .args(arguments)
        .stdin(Stdio::null())
        .output()?;
    if !output.status.success() {
        return Err(InstallError::Tool {
            tool,
            code: output.status.code(),
        });
    }
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    Ok(text)
}

fn run_checked(invocation: Invocation) -> Result<(), InstallError> {
    run("check", invocation).map(|_| ())
}

/// Puts the helper in its own process group so it outlives the application.
fn detach(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = command;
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
    fn finds_the_outermost_enclosing_bundle() {
        assert_eq!(
            enclosing_bundle(Path::new("/Applications/Desk.app/Contents/MacOS/desk")),
            Some(PathBuf::from("/Applications/Desk.app"))
        );
        assert_eq!(
            enclosing_bundle(Path::new(
                "/Applications/Desk.app/Contents/Helpers/Agent.app/Contents/MacOS/agent"
            )),
            Some(PathBuf::from("/Applications/Desk.app"))
        );
        assert_eq!(enclosing_bundle(Path::new("/usr/local/bin/desk")), None);
        assert_eq!(enclosing_bundle(Path::new("/opt/.app/desk")), None);
        assert_eq!(enclosing_bundle(Path::new("/opt/Desk.app")), None);
    }

    #[test]
    fn reads_the_designated_requirement() {
        let output = "Executable=/Applications/Desk.app/Contents/MacOS/desk\n\
            designated => identifier \"com.example.desk\" and anchor apple generic and certificate leaf[subject.OU] = ABCDE12345\n";
        assert_eq!(
            designated_requirement(output).as_deref(),
            Some("identifier \"com.example.desk\" and anchor apple generic and certificate leaf[subject.OU] = ABCDE12345")
        );
        assert_eq!(
            designated_requirement("# designated => identifier \"x\"\n").as_deref(),
            Some("identifier \"x\"")
        );
        assert_eq!(designated_requirement("Executable=/x\n"), None);
        assert_eq!(designated_requirement("designated => \n"), None);
    }

    #[test]
    fn builds_extraction_commands_only_for_bundle_archives() {
        let archive = Path::new("/data/shipmap-x.zip");
        let dir = Path::new("/Applications/.shipmap-staging-1");
        assert_eq!(
            strings(&MacAppBundleAdapter::extract_command("zip", archive, dir).expect("zip")),
            (
                "/usr/bin/ditto".into(),
                vec![
                    "-x".into(),
                    "-k".into(),
                    "/data/shipmap-x.zip".into(),
                    "/Applications/.shipmap-staging-1".into()
                ]
            )
        );
        let tar = MacAppBundleAdapter::extract_command("app-tar-gz", archive, dir).expect("tar");
        assert_eq!(strings(&tar).0, "/usr/bin/tar");
        assert_eq!(
            strings(&tar).1[..4],
            ["-x", "-z", "-f", "/data/shipmap-x.zip"]
        );
        for other in ["pkg", "dmg", "tar-gz", "msi"] {
            assert!(MacAppBundleAdapter::extract_command(other, archive, dir).is_none());
        }
    }

    #[test]
    fn verifies_the_new_bundle_against_the_installed_requirement() {
        let (program, args) = strings(&MacAppBundleAdapter::verify_command(
            Path::new("/Applications/.s/Desk.app"),
            "identifier \"com.example.desk\" and anchor apple generic",
        ));
        assert_eq!(program, "/usr/bin/codesign");
        assert_eq!(
            args,
            [
                "--verify",
                "--deep",
                "--strict",
                "-R=identifier \"com.example.desk\" and anchor apple generic",
                "/Applications/.s/Desk.app"
            ]
        );
    }

    #[test]
    fn passes_every_value_to_the_swap_script_as_a_parameter() {
        let adapter = MacAppBundleAdapter {
            app_path: "/Applications/Desk $(rm -rf ~).app".into(),
            wait_for_pid: 4242,
            relaunch: true,
        };
        let (program, args) = strings(&adapter.swap_command(
            Path::new("/Applications/.s/Desk.app"),
            Path::new("/Applications/.s"),
            Path::new("/Applications/.Desk.app.old"),
        ));
        assert_eq!(program, "/bin/sh");
        assert_eq!(args[..2], ["-c".to_owned(), SWAP_SCRIPT.to_owned()]);
        assert_eq!(
            args[2..],
            [
                "shipmap-swap",
                "4242",
                "600",
                "/Applications/.s/Desk.app",
                "/Applications/Desk $(rm -rf ~).app",
                "/Applications/.Desk.app.old",
                "/Applications/.s",
                "1"
            ]
        );
        // The script reads each parameter once, into a variable it only
        // expands in double quotes.
        for parameter in ["$1", "$2", "$3", "$4", "$5", "$6", "$7"] {
            assert_eq!(SWAP_SCRIPT.matches(parameter).count(), 1);
        }
    }

    #[test]
    fn accepts_exactly_one_bundle_directory() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert!(matches!(
            staged_bundle(dir.path()),
            Err(InstallError::InvalidBundle(_))
        ));
        fs::create_dir(dir.path().join("Desk.app")).expect("bundle");
        assert_eq!(
            staged_bundle(dir.path()).expect("one bundle"),
            dir.path().join("Desk.app")
        );
        fs::create_dir(dir.path().join("Other.app")).expect("second");
        assert!(staged_bundle(dir.path()).is_err());

        let file = tempfile::tempdir().expect("tempdir");
        fs::write(file.path().join("Desk.app"), b"not a bundle").expect("file");
        assert!(staged_bundle(file.path()).is_err());

        let named = tempfile::tempdir().expect("tempdir");
        fs::create_dir(named.path().join("Desk")).expect("dir");
        assert!(staged_bundle(named.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symbolic_link_posing_as_the_bundle() {
        let outside = tempfile::tempdir().expect("tempdir");
        let staging = tempfile::tempdir().expect("tempdir");
        std::os::unix::fs::symlink(outside.path(), staging.path().join("Desk.app"))
            .expect("symlink");
        assert!(staged_bundle(staging.path()).is_err());
    }

    #[cfg(unix)]
    mod swap {
        use super::*;

        fn exited_pid() -> u32 {
            let mut child = Command::new("true").spawn().expect("spawn true");
            let pid = child.id();
            child.wait().expect("wait");
            pid
        }

        struct Layout {
            _root: tempfile::TempDir,
            adapter: MacAppBundleAdapter,
            staging: PathBuf,
            staged: PathBuf,
            backup: PathBuf,
        }

        fn layout() -> Layout {
            let root = tempfile::tempdir().expect("tempdir");
            let app_path = root.path().join("Desk.app");
            fs::create_dir(&app_path).expect("installed");
            fs::write(app_path.join("version"), "1").expect("old");
            let staging = root.path().join(".shipmap-staging-t");
            let staged = staging.join("Desk.app");
            fs::create_dir_all(&staged).expect("staged");
            fs::write(staged.join("version"), "2").expect("new");
            let backup = root.path().join(".Desk.app.shipmap-old-t");
            Layout {
                adapter: MacAppBundleAdapter {
                    app_path,
                    wait_for_pid: exited_pid(),
                    relaunch: false,
                },
                _root: root,
                staging,
                staged,
                backup,
            }
        }

        fn run_swap(layout: &Layout) -> bool {
            let (program, args) =
                layout
                    .adapter
                    .swap_command(&layout.staged, &layout.staging, &layout.backup);
            // /bin/sh exists on every Unix this test runs on.
            Command::new(program)
                .args(args)
                .status()
                .expect("run helper")
                .success()
        }

        #[test]
        fn swaps_the_bundle_and_cleans_up() {
            let layout = layout();
            assert!(run_swap(&layout));
            let version = fs::read_to_string(layout.adapter.app_path.join("version"));
            assert_eq!(version.expect("new bundle"), "2");
            assert!(!layout.backup.exists());
            assert!(!layout.staging.exists());
        }

        #[test]
        fn keeps_the_installed_bundle_when_the_new_one_cannot_move() {
            let layout = layout();
            fs::remove_dir_all(&layout.staged).expect("drop staged");
            assert!(!run_swap(&layout));
            let version = fs::read_to_string(layout.adapter.app_path.join("version"));
            assert_eq!(version.expect("old bundle restored"), "1");
            assert!(!layout.backup.exists());
            assert!(!layout.staging.exists());
        }
    }
}
