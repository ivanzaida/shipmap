//! App-scoped durable SDK state: installation credential, highest installed
//! version and update attempts awaiting next-launch confirmation.

use crate::error::SdkError;
use serde::{Deserialize, Serialize};
use shipmap_updater::{HeadFloor, Target};
use std::fs;
use std::io::Write;
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};

const STATE_FILE: &str = "shipmap-state.json";
/// Where a state file that cannot be parsed is moved. One fixed name, so a
/// disk that keeps damaging the file leaves one copy, not a collection.
const DAMAGED_STATE_FILE: &str = "shipmap-state.corrupt.json";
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

/// The target the installation is registered with. The server picks its
/// artifacts by it, whatever target the running build has.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RegisteredTarget {
    platform: String,
    arch: String,
    package_type: String,
}

impl RegisteredTarget {
    pub(crate) fn is(&self, target: &Target) -> bool {
        self.platform == target.platform
            && self.arch == target.arch
            && self.package_type == target.package_type
    }
}

impl From<&Target> for RegisteredTarget {
    fn from(target: &Target) -> Self {
        Self {
            platform: target.platform.clone(),
            arch: target.arch.clone(),
            package_type: target.package_type.clone(),
        }
    }
}

/// Everything in the state file: [`SdkState`] and what was added since 0.1.2.
/// `SdkState` is public and can be built field by field, so another field in
/// it would break its users.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StoredState {
    sdk: SdkState,
    /// `None` when there is no registration, or when an SDK up to 0.1.2 made
    /// it (or saved the file since) and its target is not known.
    pub(crate) registered_target: Option<RegisteredTarget>,
    /// The registration is known to have used an enrollment token, so it is
    /// in a private channel. The token itself is never stored.
    pub(crate) enrolled_with_token: bool,
}

impl Deref for StoredState {
    type Target = SdkState;

    fn deref(&self) -> &SdkState {
        &self.sdk
    }
}

impl DerefMut for StoredState {
    fn deref_mut(&mut self) -> &mut SdkState {
        &mut self.sdk
    }
}

/// The state file as written.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StateFile<'a> {
    #[serde(flatten)]
    sdk: &'a SdkState,
    #[serde(flatten)]
    added: &'a AddedState,
}

/// What the state file holds besides [`SdkState`]. Read on its own, so a form
/// this SDK does not know means an unknown target and not a damaged file.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AddedState {
    #[serde(skip_serializing_if = "Option::is_none")]
    registered_target: Option<RegisteredTarget>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    enrolled_with_token: bool,
}

pub fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(STATE_FILE)
}

/// The bytes of the state file; `None` when there is none.
///
/// The file is replaced atomically, yet Windows under load can report it
/// missing to someone who opens it at that instant. Taken for a new
/// installation, that would register one more, so it is looked for again.
fn read(data_dir: &Path) -> Result<Option<Vec<u8>>, SdkError> {
    let path = state_path(data_dir);
    for _ in 0..3 {
        match fs::read(&path) {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::thread::yield_now();
            }
            Err(error) => return Err(SdkError::State(error.to_string())),
        }
    }
    Ok(None)
}

/// Reads the state. Only reads: a file that cannot be parsed is an error
/// here, while [`ShipmapClient::initialize`](crate::ShipmapClient::initialize)
/// sets it aside and starts from a clean state.
pub fn load(data_dir: &Path) -> Result<SdkState, SdkError> {
    match read(data_dir)? {
        Some(bytes) => serde_json::from_slice(&bytes)
            .map_err(|error| SdkError::State(format!("unreadable state file: {error}"))),
        None => Ok(SdkState::default()),
    }
}

/// Reads the state for a client. A file that cannot be parsed (empty, cut
/// short, zeroed) would stay so and stop updates for good, so it is set aside
/// and the client starts from a clean state (ADR 0010). A file that cannot be
/// read, e.g. without access, stays an error and is not touched.
pub(crate) fn load_or_reset(data_dir: &Path) -> Result<StoredState, SdkError> {
    let Some(bytes) = read(data_dir)? else {
        return Ok(StoredState::default());
    };
    let Ok(sdk) = serde_json::from_slice(&bytes) else {
        // Best effort: the copy is only for finding out what happened. The
        // next save replaces the damaged file either way, or fails as well.
        let _ = fs::rename(state_path(data_dir), data_dir.join(DAMAGED_STATE_FILE));
        return Ok(StoredState::default());
    };
    let added = serde_json::from_slice::<AddedState>(&bytes).unwrap_or_default();
    Ok(StoredState {
        sdk,
        registered_target: added.registered_target,
        enrolled_with_token: added.enrolled_with_token,
    })
}

/// Writes the state atomically (temporary file, fsync, rename). A credential
/// the OS store holds is left out of the file.
pub fn save(data_dir: &Path, state: &SdkState) -> Result<(), SdkError> {
    write(data_dir, state, &AddedState::default())
}

/// [`save`] for everything the client keeps.
pub(crate) fn save_stored(data_dir: &Path, state: &StoredState) -> Result<(), SdkError> {
    let added = AddedState {
        registered_target: state.registered_target.clone(),
        enrolled_with_token: state.enrolled_with_token,
    };
    write(data_dir, state, &added)
}

fn write(data_dir: &Path, state: &SdkState, added: &AddedState) -> Result<(), SdkError> {
    let without_credential;
    let sdk = if state.credential_in_os_store && state.credential.is_some() {
        without_credential = SdkState {
            credential: None,
            ..state.clone()
        };
        &without_credential
    } else {
        state
    };
    let bytes = serde_json::to_vec_pretty(&StateFile { sdk, added })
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
        // Replaces the old file on Windows too. Removing it first would leave
        // a moment, or after a crash a whole launch, without any state.
        fs::rename(&temporary, state_path(data_dir))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result.map_err(|e| SdkError::State(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(arch: &str) -> Target {
        Target {
            platform: "windows".into(),
            arch: arch.into(),
            package_type: "msi".into(),
        }
    }

    #[test]
    fn the_registered_target_is_kept_next_to_the_public_state() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut stored = StoredState {
            registered_target: Some((&target("x86_64")).into()),
            enrolled_with_token: true,
            ..StoredState::default()
        };
        stored.installation_id = Some("i".into());
        stored.registration_retry_at_unix = Some(u64::MAX);
        save_stored(dir.path(), &stored).expect("save");
        assert_eq!(load_or_reset(dir.path()).expect("load"), stored);
        // The same file for who reads the public part, or has an older SDK.
        assert_eq!(load(dir.path()).expect("load"), stored.sdk);
        // Saved without it, the target is unknown, never a wrong one.
        save(dir.path(), &stored.sdk).expect("save");
        let reloaded = load_or_reset(dir.path()).expect("load");
        assert_eq!(reloaded.registered_target, None);
        assert!(!reloaded.enrolled_with_token);
        assert_eq!(reloaded.sdk, stored.sdk);
    }

    #[test]
    fn a_target_in_an_unknown_form_is_unknown_and_not_damage() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::write(
            state_path(dir.path()),
            r#"{"installationId":"i","registeredTarget":"windows-x86_64"}"#,
        )
        .expect("state");
        let stored = load_or_reset(dir.path()).expect("load");
        assert_eq!(stored.installation_id.as_deref(), Some("i"));
        assert_eq!(stored.registered_target, None);
    }

    #[test]
    fn every_part_of_the_target_counts() {
        let registered = RegisteredTarget::from(&target("x86_64"));
        assert!(registered.is(&target("x86_64")));
        assert!(!registered.is(&target("aarch64")));
        for change in [
            |target: &mut Target| target.platform = "linux".into(),
            |target: &mut Target| target.package_type = "nsis".into(),
        ] {
            let mut other = target("x86_64");
            change(&mut other);
            assert!(!registered.is(&other), "{other:?}");
        }
    }
}
