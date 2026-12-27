//! Platform installer adapters.
//!
//! Adapters receive only [`VerifiedArtifact`]s and re-verify the bytes right
//! before handing them to the operating system installer. Platform code
//! signing (Authenticode, notarization) is still enforced by the OS, and the
//! macOS bundle adapter also checks it itself; the manifest signature is an
//! additional layer, not a replacement.

use crate::download::VerifiedArtifact;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How long [`WindowsMsiAdapter::install_waiting_for`] waits for the listed
/// processes, like the ten minutes the macOS and Linux helpers wait.
pub const PROCESS_WAIT_SECONDS: u64 = 600;

#[derive(Debug, thiserror::Error)]
pub enum InstallError {
    #[error("artifact failed re-verification before install: {0}")]
    Verification(#[from] crate::error::UpdateError),
    #[error("this adapter installs {expected} packages, not {actual}")]
    WrongPackageType {
        expected: &'static str,
        actual: String,
    },
    #[error("this adapter is not supported on the current operating system")]
    UnsupportedPlatform,
    #[error("failed to start the installer: {0}")]
    Spawn(#[from] std::io::Error),
    #[error("the running executable is not inside an .app bundle")]
    NotInAppBundle,
    #[error("{0}")]
    InvalidBundle(&'static str),
    #[error("the update's code signature is missing, invalid or from another publisher")]
    CodeSignature,
    #[error("the application is not running from an AppImage (APPIMAGE is not set)")]
    NotAnAppImage,
    #[error("the required system tool {0} is not installed")]
    MissingTool(&'static str),
    #[error("{tool} failed with exit code {code:?}")]
    Tool {
        tool: &'static str,
        code: Option<i32>,
    },
    #[error("the adapter cannot wait for its own process ({0}); exit after install() returns")]
    WaitForOwnProcess(u32),
    #[error(
        "processes {pids:?} were still running after {timeout:?}; the installer was not started"
    )]
    ProcessesRunning { pids: Vec<u32>, timeout: Duration },
}

/// A tool of the Windows system directory (`%SystemRoot%\System32`), by
/// absolute path. Adapters never start system tools by name. The system root
/// is taken from the environment the process was started with; a value that
/// is not an absolute local path with plain components is ignored in favour
/// of `C:\Windows`.
pub(crate) fn system_tool(name: &str) -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .and_then(|root| valid_system_root(&root))
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("System32").join(name)
}

/// `root` if it is a drive letter, a root directory and one or more plain
/// path components, like `C:\Windows`; `None` for anything else.
fn valid_system_root(root: &OsStr) -> Option<PathBuf> {
    use std::path::{Component, Prefix};
    let path = Path::new(root);
    let mut components = path.components();
    match components.next()? {
        Component::Prefix(prefix) if matches!(prefix.kind(), Prefix::Disk(_)) => {}
        _ => return None,
    }
    if components.next()? != Component::RootDir {
        return None;
    }
    let mut plain = 0;
    for component in components {
        match component {
            Component::Normal(_) => plain += 1,
            _ => return None,
        }
    }
    (plain > 0).then(|| path.to_path_buf())
}

/// Starts installation of a verified artifact. Installers that replace the
/// running application's files usually need the application to exit next.
pub trait PlatformAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError>;
}

/// msiexec user interface level.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MsiUi {
    /// `/passive`: progress bar only, no prompts.
    Passive,
    /// `/quiet`: no UI at all.
    Quiet,
}

/// Windows Installer (MSI) adapter: runs
/// `%SystemRoot%\System32\msiexec.exe /i <artifact> /passive|/quiet /norestart REBOOT=ReallySuppress /l*v <log>`
/// detached, so the application can exit and release its files.
#[derive(Debug, Clone)]
pub struct WindowsMsiAdapter {
    pub ui: MsiUi,
    pub log_path: PathBuf,
}

impl WindowsMsiAdapter {
    /// The exact program and arguments that would be executed.
    pub fn command(&self, msi: &Path) -> (OsString, Vec<OsString>) {
        let ui = match self.ui {
            MsiUi::Passive => "/passive",
            MsiUi::Quiet => "/quiet",
        };
        (
            system_tool("msiexec.exe").into_os_string(),
            vec![
                OsString::from("/i"),
                msi.as_os_str().to_owned(),
                OsString::from(ui),
                OsString::from("/norestart"),
                OsString::from("REBOOT=ReallySuppress"),
                OsString::from("/l*v"),
                self.log_path.as_os_str().to_owned(),
            ],
        )
    }

    /// Like [`PlatformAdapter::install`], but starts `msiexec` only after
    /// every process in `wait_for` has exited, waiting at most `timeout`.
    ///
    /// The list is for the application's own helpers that may still hold
    /// files: the host stops them (or asks them to stop), passes their ids,
    /// and exits after this call returns. It must not contain the calling
    /// process itself. Processes that are still running after `timeout` make
    /// this fail with [`InstallError::ProcessesRunning`]; the installer is
    /// not started then and nothing changes. `timeout` is the deadline for
    /// accepting that the processes are gone: the waiting, the process
    /// lookups (a lookup that runs too long is ended) and filtering the
    /// result count against it, and ending a slow lookup can run slightly
    /// past it. Artifact re-verification and starting the installer follow.
    /// A zero timeout looks nothing up and reports every listed process as
    /// running.
    ///
    /// In testing, ordinary programs that held a file of the application and
    /// were not in the list were closed by Windows Installer's Restart
    /// Manager once `msiexec` ran, also with `/quiet` or `/passive`, even a
    /// windowed program that refused to shut down. The installer never
    /// restarts Windows (`/norestart` and `REBOOT=ReallySuppress`). A process
    /// Restart Manager cannot close (a service, or one in another session)
    /// leaves Windows Installer to its own handling, which can mean files
    /// replaced at the next restart; keeping such holders out of the files a
    /// package replaces is the application's and package's job.
    pub fn install_waiting_for(
        &self,
        artifact: &VerifiedArtifact,
        wait_for: &[u32],
        timeout: Duration,
    ) -> Result<(), InstallError> {
        if artifact.package_type() != "msi" {
            return Err(InstallError::WrongPackageType {
                expected: "msi",
                actual: artifact.package_type().to_owned(),
            });
        }
        if !cfg!(windows) {
            return self.start(artifact);
        }
        if wait_for.contains(&std::process::id()) {
            return Err(InstallError::WaitForOwnProcess(std::process::id()));
        }
        crate::wait::wait_for_exit(wait_for, timeout)?;
        self.start(artifact)
    }

    /// Re-verifies the artifact and starts `msiexec` detached.
    fn start(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        artifact.reverify()?;
        if !cfg!(windows) {
            return Err(InstallError::UnsupportedPlatform);
        }
        let (program, arguments) = self.command(artifact.path());
        // Arguments are passed as separate values, never through a shell.
        std::process::Command::new(program)
            .args(arguments)
            .spawn()?;
        Ok(())
    }
}

impl PlatformAdapter for WindowsMsiAdapter {
    fn install(&self, artifact: &VerifiedArtifact) -> Result<(), InstallError> {
        if artifact.package_type() != "msi" {
            return Err(InstallError::WrongPackageType {
                expected: "msi",
                actual: artifact.package_type().to_owned(),
            });
        }
        self.start(artifact)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn only_absolute_plain_system_roots_are_used() {
        let windows = Some(PathBuf::from(r"C:\Windows"));
        assert_eq!(valid_system_root(OsStr::new(r"C:\Windows")), windows);
        assert_eq!(valid_system_root(OsStr::new(r"C:\Windows\")), windows);
        for bad in [
            "",
            r"C:\",
            r"C:",
            "Windows",
            r".\Windows",
            r"\Windows",
            r"C:\Windows\..\..\evil",
            r"C:\Windows\System32\..",
            r"\\server\share\Windows",
            r"\\?\C:\Windows",
        ] {
            assert_eq!(valid_system_root(OsStr::new(bad)), None, "{bad:?}");
        }
        assert!(system_tool("msiexec.exe").is_absolute());
        assert_eq!(
            system_tool("msiexec.exe").file_name(),
            Some(OsStr::new("msiexec.exe"))
        );
    }
}
