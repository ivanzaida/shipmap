//! App-scoped durable SDK state: installation credential, highest installed
//! version and update attempts awaiting next-launch confirmation.

use crate::error::SdkError;
use serde::{Deserialize, Serialize};
use shipmap_updater::HeadFloor;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

const STATE_FILE: &str = "shipmap-state.json";
const MAX_COMPLETED_ATTEMPTS: usize = 32;
/// Bound on unsent reports; the oldest are dropped first.
pub const MAX_QUEUED_REPORTS: usize = 200;

/// The attempt in progress, created when a download starts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveAttempt {
    pub attempt_id: String,
    pub release_id: String,
    pub rollout_id: Option<String>,
    pub target_version: String,
}

/// An update lifecycle report waiting to be sent (built-in states only).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueuedReport {
    pub attempt_id: String,
    pub state: String,
    pub occurred_at: String,
    pub app_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollout_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingAttempt {
    pub attempt_id: String,
    pub release_id: String,
    #[serde(default)]
    pub rollout_id: Option<String>,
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
    /// Rollout that offered the release; absent in state written before it
    /// was recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SdkState {
    pub installation_id: Option<String>,
    /// Installation credential (`smi_…`). The file is app-scoped and, on Unix,
    /// readable only by the owner. With the `os-credential-store` feature it
    /// is held here only in memory once the OS store has it (ADR 0017).
    pub credential: Option<String>,
    /// Highest version this installation ever confirmed running.
    pub highest_installed_version: Option<String>,
    pub pending_attempt: Option<PendingAttempt>,
    #[serde(default)]
    pub completed_attempts: Vec<CompletedAttempt>,
    #[serde(default)]
    pub active_attempt: Option<ActiveAttempt>,
    #[serde(default)]
    pub report_queue: Vec<QueuedReport>,
    /// The OS credential store holds `credential`, so `save` leaves it out of
    /// the file. Never serialized: a loaded file starts with `false`.
    #[serde(skip)]
    pub credential_in_os_store: bool,
    /// Earliest time (Unix seconds) to try registering again after the
    /// server refused with 429 (ADR 0016).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registration_retry_at_unix: Option<u64>,
    /// Consecutive refused registrations, for backoff without `Retry-After`.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub registration_refusals: u32,
    /// Newest channel head accepted, for the pinned freshness key set and
    /// channel it records (ADR 0021). Only ever advanced from signed data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_floor: Option<HeadFloor>,
    /// The channel for which a valid head was accepted at least once; a later
    /// answer without a head is then `head_missing`, even when monitoring.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_seen_channel: Option<String>,
    /// When a valid head was last accepted (Unix seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_valid_head_at_unix: Option<u64>,
    /// The highest version listed in the last valid head.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub newest_version_in_head: Option<String>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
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

    pub fn queue_report(&mut self, report: QueuedReport) {
        self.report_queue.push(report);
        let excess = self.report_queue.len().saturating_sub(MAX_QUEUED_REPORTS);
        self.report_queue.drain(..excess);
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

/// Writes the state atomically (temporary file, fsync, rename). A credential
/// the OS store holds is left out of the file.
pub fn save(data_dir: &Path, state: &SdkState) -> Result<(), SdkError> {
    let bytes = if state.credential_in_os_store && state.credential.is_some() {
        let mut without_credential = state.clone();
        without_credential.credential = None;
        serde_json::to_vec_pretty(&without_credential)
    } else {
        serde_json::to_vec_pretty(state)
    }
    .map_err(|e| SdkError::State(e.to_string()))?;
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
