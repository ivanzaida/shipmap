//! Platform installer adapters.
//!
//! Adapters receive only [`VerifiedArtifact`]s and re-verify the bytes right
//! before handing them to the operating system installer. Platform code
//! signing (Authenticode, notarization) is still enforced by the OS, and the
//! macOS bundle adapter also checks it itself; the manifest signature is an
//! additional layer, not a replacement.

use crate::download::VerifiedArtifact;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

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
/// `msiexec /i <artifact> /passive|/quiet /norestart /l*v <log>` detached,
/// so the application can exit and release its files.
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
            OsString::from("msiexec.exe"),
            vec![
                OsString::from("/i"),
                msi.as_os_str().to_owned(),
                OsString::from(ui),
                OsString::from("/norestart"),
                OsString::from("/l*v"),
                self.log_path.as_os_str().to_owned(),
            ],
        )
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
