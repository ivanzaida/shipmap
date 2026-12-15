//! App-scoped durable SDK state: installation credential, highest installed
//! version and update attempts awaiting next-launch confirmation.

use crate::error::SdkError;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

const STATE_FILE: &str = "shipmap-state.json";
const MAX_COMPLETED_ATTEMPTS: usize = 32;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingAttempt {
    pub attempt_id: String,
    pub release_id: String,
    pub target_version: String,
    pub started_at_unix: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AttemptOutcome {
    Succeeded,
    Failed,
}

/// A finished attempt kept for update-attempt reporting (M5).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompletedAttempt {
    pub attempt_id: String,
    pub release_id: String,
    pub target_version: String,
    pub outcome: AttemptOutcome,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SdkState {
    pub installation_id: Option<String>,
    /// Installation credential (`smi_…`). The file is app-scoped and, on Unix,
    /// readable only by the owner.
    pub credential: Option<String>,
    /// Highest version this installation ever confirmed running.
    pub highest_installed_version: Option<String>,
    pub pending_attempt: Option<PendingAttempt>,
    #[serde(default)]
    pub completed_attempts: Vec<CompletedAttempt>,
}

impl SdkState {
    pub fn push_completed(&mut self, attempt: CompletedAttempt) {
        self.completed_attempts.push(attempt);
        let excess = self
            .completed_attempts
            .len()
            .saturating_sub(MAX_COMPLETED_ATTEMPTS);
        self.completed_attempts.drain(..excess);
    }
}

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE)
}

pub fn load(data_dir: &Path) -> Result<SdkState, SdkError> {
    let path = state_path(data_dir);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| SdkError::State(format!("unreadable state file: {error}"))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(SdkState::default()),
        Err(error) => Err(SdkError::State(error.to_string())),
    }
}

/// Writes the state atomically (temporary file, fsync, rename).
pub fn save(data_dir: &Path, state: &SdkState) -> Result<(), SdkError> {
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| SdkError::State(e.to_string()))?;
    let temporary = data_dir.join(format!(".{STATE_FILE}.{}.tmp", uuid::Uuid::new_v4()));
    let result = (|| -> std::io::Result<()> {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        drop(file);
        let target = state_path(data_dir);
        if cfg!(windows) && target.exists() {
            fs::remove_file(&target)?;
        }
        fs::rename(&temporary, &target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|e| SdkError::State(e.to_string()))
}
