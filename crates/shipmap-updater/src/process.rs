//! Process helpers shared by the macOS and Linux adapters: running system
//! tools with separate arguments, detaching the swap helper and removing an
//! abandoned staging directory.

use crate::adapter::InstallError;
use std::ffi::OsString;
use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};

/// A program and its arguments, run without a shell unless the program is a
/// fixed swap script.
pub type Invocation = (OsString, Vec<OsString>);

/// Removes the staging directory unless the helper took it over.
pub(crate) struct StagingDirectory {
    pub(crate) path: PathBuf,
    pub(crate) keep: bool,
}

impl Drop for StagingDirectory {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

/// Runs a tool to completion and returns its standard output and error.
pub(crate) fn run(
    tool: &'static str,
    (program, arguments): Invocation,
) -> Result<String, InstallError> {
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

pub(crate) fn run_checked(invocation: Invocation) -> Result<(), InstallError> {
    run("check", invocation).map(|_| ())
}

/// Starts a swap helper with no standard streams, in its own process group
/// so it outlives the application.
pub(crate) fn spawn_detached((program, arguments): Invocation) -> Result<(), InstallError> {
    let mut helper = Command::new(program);
    helper
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        helper.process_group(0);
    }
    helper.spawn()?;
    Ok(())
}
