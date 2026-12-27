//! Runs the Shipmap client away from the UI thread and tells the window what
//! it does: one step at a time, each written to the log.

use crate::build_info;
use crate::log::Log;
use crate::options::Options;
use lurq::app::window::WindowHandle;
use lurq::core::Signal;
use shipmap_sdk::backoff::next_poll_delay;
use shipmap_sdk::{
    CredentialStorage, EnrollmentToken, FreshnessResult, InstallError, LaunchReport,
    MacAppBundleAdapter, MsiUi, PlatformAdapter, SdkError, ShipmapClient, UpdateCheck, UpdateOffer,
    VerifiedArtifact, WindowsMsiAdapter,
};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// Background checks start a minute apart, so that a test need not wait. A
/// real app checks every few hours.
const CHECK_EVERY: Duration = Duration::from_secs(60);
const CHECK_AT_MOST: Duration = Duration::from_secs(30 * 60);

/// The update Shipmap offers, as the window shows it.
#[derive(Debug, Clone, PartialEq)]
pub struct Offer {
    pub version: String,
    pub release_id: String,
    pub rollout_id: Option<String>,
    /// The running release was revoked, and this one replaces it.
    pub recovery: bool,
    pub changes: Vec<(String, String)>,
    pub truncated: bool,
}

impl From<&UpdateOffer> for Offer {
    fn from(offer: &UpdateOffer) -> Self {
        Self {
            version: offer.version().to_string(),
            release_id: offer.release_id().to_owned(),
            rollout_id: offer.rollout_id().map(str::to_owned),
            recovery: offer.current_release_revoked(),
            changes: if offer.history().is_empty() {
                vec![(
                    offer.published_at().unwrap_or("Notes").to_owned(),
                    offer.notes().unwrap_or_default().to_owned(),
                )]
            } else {
                offer
                    .history()
                    .iter()
                    .map(|r| {
                        (
                            format!("{} · {}", r.version, r.published_at),
                            r.notes.clone(),
                        )
                    })
                    .collect()
            },
            truncated: offer.history_truncated(),
        }
    }
}

/// Where the update is.
#[derive(Debug, Clone, PartialEq)]
pub enum Phase {
    /// Nothing asked yet.
    Idle,
    /// The previous launch installed the version that runs now.
    Updated,
    /// The previous launch started an install that did not happen.
    DidNotFinish {
        version: String,
    },
    Checking,
    UpToDate,
    /// A rollout is under way and has not reached this installation yet.
    NothingOffered,
    /// The newest release has no package for this system.
    UnsupportedTarget,
    /// The running release was revoked and nothing replaces it yet.
    Revoked,
    /// The channel's signed head was refused (ADR 0021).
    Stale {
        reason: &'static str,
    },
    Available(Offer),
    Downloading(Offer),
    /// Downloaded and verified: `file` may be installed.
    Ready {
        offer: Offer,
        file: String,
    },
    Installing(Offer),
    Failed {
        step: &'static str,
        message: String,
    },
    /// This build or its options do not make a client.
    NotConfigured {
        message: String,
    },
}

impl Phase {
    /// Work is under way; nothing else may start.
    pub fn is_busy(&self) -> bool {
        matches!(
            self,
            Self::Checking | Self::Downloading(_) | Self::Installing(_)
        )
    }
}

/// What the SDK knows about this installation without asking the server.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Facts {
    pub installation_id: Option<String>,
    pub credential: String,
    pub queued_reports: usize,
    pub head: String,
    pub head_floor: Option<u64>,
    pub newer_in_head: bool,
    /// `UpdateContext` as JSON, for the tags of a crash report (ADR 0011).
    pub context: String,
}

/// The app's one engine. Cheap to clone: the clones share everything.
#[derive(Clone)]
pub struct Engine {
    shared: Arc<Shared>,
    pub phase: Signal<Phase>,
    pub options: Signal<Options>,
    pub facts: Signal<Facts>,
    pub log: Log,
}

#[derive(Default)]
struct Shared {
    client: Mutex<Option<Arc<ShipmapClient>>>,
    offer: Mutex<Option<UpdateOffer>>,
    artifact: Mutex<Option<VerifiedArtifact>>,
    /// Kept in memory only, until the installation is registered.
    token: Mutex<Option<EnrollmentToken>>,
    busy: AtomicBool,
    /// Which background schedule is the current one.
    schedule: AtomicU64,
}

/// Held by the one piece of work that runs; let go of even if it panics.
struct Turn(Arc<Shared>);

impl Drop for Turn {
    fn drop(&mut self) {
        self.0.busy.store(false, Ordering::Release);
    }
}

impl Engine {
    /// Loads the options and local state and resolves the previous launch's
    /// update. No network here. The signals belong to no component: only
    /// what reads one renders when it changes.
    pub fn start() -> Self {
        let data_dir = build_info::data_dir();
        let engine = Self {
            shared: Arc::default(),
            phase: Signal::new(Phase::Idle),
            options: Signal::new(Options::load(&data_dir)),
            facts: Signal::new(Facts::default()),
            log: Log::open(&data_dir),
        };
        engine
            .log
            .add(&format!("Version {} started.", build_info::VERSION));
        engine.open_client();
        engine.reschedule();
        engine
    }

    // ── What a person can ask for ──────────────────────────────────────

    pub fn check(&self) {
        self.spawn(|engine, client| {
            // A failure is shown and logged where it happens.
            let _ = engine.check_now(client);
        });
    }

    /// Downloads the offered update and verifies it.
    pub fn download(&self) {
        self.spawn(|engine, client| {
            let Some(update) = lock(&engine.shared.offer).clone() else {
                return;
            };
            let offer = Offer::from(&update);
            engine.phase.set(Phase::Downloading(offer.clone()));
            engine.log.add(&format!("Downloading {}.", offer.version));
            let folder = build_info::data_dir().join("downloads");
            let downloaded = std::fs::create_dir_all(&folder)
                .map_err(|error| SdkError::State(error.to_string()))
                .and_then(|()| client.download(&update, &folder));
            match downloaded {
                Ok(artifact) => {
                    let file = artifact.path().display().to_string();
                    engine
                        .log
                        .add(&format!("Verified size and SHA-256 of {file}."));
                    *lock(&engine.shared.artifact) = Some(artifact);
                    engine.phase.set(Phase::Ready { offer, file });
                }
                Err(error) => engine.fail("Download", error),
            }
        });
    }

    /// Drill: changes one byte of the downloaded file, as malware on this
    /// computer could, so that the installer must be refused it.
    pub fn damage_download(&self) {
        self.spawn(|engine, _| {
            let artifact = lock(&engine.shared.artifact);
            let Some(artifact) = artifact.as_ref() else {
                return;
            };
            engine.log.add(&match flip_last_byte(artifact.path()) {
                Ok(()) => "Drill: changed one byte of the downloaded file.".to_owned(),
                Err(error) => format!("Drill: the file could not be changed: {error}"),
            });
        });
    }

    /// Starts the installer and closes `window`, so that it can replace the
    /// app.
    pub fn install(&self, window: WindowHandle) {
        self.spawn(move |engine, client| {
            let Some(artifact) = lock(&engine.shared.artifact).take() else {
                return;
            };
            if let Some(update) = lock(&engine.shared.offer).as_ref() {
                engine.phase.set(Phase::Installing(update.into()));
            }
            // Recorded first: the next launch says whether it succeeded.
            if let Err(error) = client.begin_install(&artifact) {
                return engine.fail("Install", error);
            }
            engine.log.add("Starting the installer.");
            match start_installer(&artifact, &engine.options.get_untracked()) {
                Ok(()) => {
                    engine.log.add("The installer runs; closing the app.");
                    window.close();
                }
                Err(error) => engine.fail("Install", error),
            }
        });
    }

    /// Sends the queued update reports now instead of with the next check.
    pub fn send_reports(&self) {
        self.spawn(|engine, client| engine.flush(client));
    }

    /// Saves `next` and, where the SDK is concerned, makes the client again.
    pub fn apply(&self, next: Options) {
        self.spawn_always(move |engine| {
            let before = engine.options.get_untracked();
            if before == next {
                return;
            }
            if let Err(error) = next.save(&build_info::data_dir()) {
                engine
                    .log
                    .add(&format!("The options were not saved: {error}"));
            }
            let new_client = before.needs_new_client(&next);
            let reschedule = before.auto_check != next.auto_check;
            engine.options.set(next);
            if new_client {
                engine.log.add("Options changed: the SDK was restarted.");
                engine.open_client();
            }
            if reschedule {
                engine.reschedule();
            }
        });
    }

    /// Forgets this installation. The next check registers a new one, in the
    /// chosen channel or, with `token`, in the token's private channel.
    pub fn register_again(&self, token: Option<String>) {
        self.spawn_always(move |engine| {
            *lock(&engine.shared.client) = None;
            let state = build_info::data_dir().join("shipmap-state.json");
            if let Err(error) = std::fs::remove_file(state) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    engine
                        .log
                        .add(&format!("The state was not removed: {error}"));
                }
            }
            engine.log.add(if token.is_some() {
                "Forgot this installation. The next check registers with the enrollment token."
            } else {
                "Forgot this installation. The next check registers a new one."
            });
            *lock(&engine.shared.token) = token.map(Into::into);
            engine.open_client();
        });
    }

    // ── How it is done ─────────────────────────────────────────────────

    /// Makes the client from the options, dropping what the last one offered.
    fn open_client(&self) {
        *lock(&self.shared.offer) = None;
        *lock(&self.shared.artifact) = None;
        let token = lock(&self.shared.token).clone();
        let opened = self
            .options
            .get_untracked()
            .shipmap_config(token)
            .and_then(|config| ShipmapClient::initialize(config).map_err(|e| e.to_string()));
        match opened {
            Ok((client, report)) => {
                let client = Arc::new(client);
                *lock(&self.shared.client) = Some(client.clone());
                let phase = self.previous_launch(report);
                self.refresh(&client);
                self.phase.set(phase);
                if client.queued_reports() > 0 {
                    // Shipmap learns how the update ended without a press of
                    // a button. What is not sent stays queued.
                    let engine = self.clone();
                    std::thread::spawn(move || engine.flush(&client));
                }
            }
            Err(message) => {
                *lock(&self.shared.client) = None;
                self.log.add(&format!("No client: {message}"));
                self.phase.set(Phase::NotConfigured { message });
            }
        }
    }

    fn previous_launch(&self, report: LaunchReport) -> Phase {
        match report {
            LaunchReport::NoPendingUpdate => Phase::Idle,
            LaunchReport::UpdateSucceeded { version, .. } => {
                self.log.add(&format!("The update to {version} succeeded."));
                Phase::Updated
            }
            LaunchReport::UpdateFailed { target_version, .. } => {
                self.log
                    .add(&format!("The update to {target_version} did not finish."));
                Phase::DidNotFinish {
                    version: target_version,
                }
            }
        }
    }

    fn check_now(&self, client: &ShipmapClient) -> Result<(), SdkError> {
        self.phase.set(Phase::Checking);
        *lock(&self.shared.offer) = None;
        *lock(&self.shared.artifact) = None;
        let check = match client.check_for_update() {
            Ok(check) => check,
            Err(error) => {
                self.fail("Check", &error);
                return Err(error);
            }
        };
        let (phase, line) = match check {
            UpdateCheck::Available(update) => {
                let offer = Offer::from(&update);
                *lock(&self.shared.offer) = Some(update);
                let line = format!("Offered {}; its signature is valid.", offer.version);
                (Phase::Available(offer), line)
            }
            UpdateCheck::UpToDate => (Phase::UpToDate, "Up to date.".into()),
            UpdateCheck::NoEligibleUpdate => (
                Phase::NothingOffered,
                "A rollout has not reached this installation yet.".into(),
            ),
            UpdateCheck::UnsupportedTarget => (
                Phase::UnsupportedTarget,
                "The newest release has no package for this system.".into(),
            ),
            UpdateCheck::CurrentReleaseRevoked => (
                Phase::Revoked,
                "This release was revoked and nothing replaces it yet.".into(),
            ),
            UpdateCheck::MetadataStale { reason } => (
                Phase::Stale {
                    reason: reason.code(),
                },
                format!("The channel's head was refused: {}.", reason.code()),
            ),
        };
        // Registered by now: the token has done its work.
        *lock(&self.shared.token) = None;
        self.log.add(&line);
        self.phase.set(phase);
        Ok(())
    }

    fn flush(&self, client: &ShipmapClient) {
        self.log.add(&match client.flush_reports() {
            Ok(sent) => format!("Update reports sent: {sent}."),
            Err(error) => format!("The update reports were not sent: {error}"),
        });
        self.refresh(client);
    }

    fn fail(&self, step: &'static str, error: impl ToString) {
        let message = error.to_string();
        self.log.add(&format!("{step} failed: {message}"));
        self.phase.set(Phase::Failed { step, message });
    }

    /// Starts the background checks anew, or ends them.
    fn reschedule(&self) {
        let turn = self.shared.schedule.fetch_add(1, Ordering::AcqRel) + 1;
        if !self.options.get_untracked().auto_check {
            return;
        }
        let engine = self.clone();
        std::thread::spawn(move || {
            let current = || engine.shared.schedule.load(Ordering::Acquire) == turn;
            let mut failures = 0;
            let mut told_to_wait = None;
            while current() {
                // Told by the server how long to wait, or backing off.
                let delay = told_to_wait
                    .take()
                    .unwrap_or_else(|| next_poll_delay(CHECK_EVERY, CHECK_AT_MOST, failures));
                engine
                    .log
                    .add(&format!("Next background check in {} s.", delay.as_secs()));
                let until = Instant::now() + delay;
                while Instant::now() < until {
                    if !current() {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(250));
                }
                // A downloaded update waits for a person to install it.
                if matches!(engine.phase.get_untracked(), Phase::Ready { .. }) {
                    continue;
                }
                match engine.exclusively(|client| engine.check_now(client)) {
                    Some(Err(error)) => {
                        failures += 1;
                        told_to_wait = error.retry_after();
                    }
                    Some(Ok(())) => failures = 0,
                    None => {}
                }
            }
        });
    }

    /// Runs `work` on a thread, unless other work is under way.
    fn spawn(&self, work: impl FnOnce(&Self, &ShipmapClient) + Send + 'static) {
        let engine = self.clone();
        std::thread::spawn(move || engine.exclusively(|client| work(&engine, client)));
    }

    /// Like [`Self::spawn`], for work that does not need a client.
    fn spawn_always(&self, work: impl FnOnce(&Self) + Send + 'static) {
        let engine = self.clone();
        std::thread::spawn(move || {
            if let Some(_turn) = engine.take_turn() {
                work(&engine);
            }
        });
    }

    fn exclusively<R>(&self, work: impl FnOnce(&ShipmapClient) -> R) -> Option<R> {
        let _turn = self.take_turn()?;
        let client = lock(&self.shared.client).clone()?;
        let result = work(&client);
        self.refresh(&client);
        Some(result)
    }

    fn take_turn(&self) -> Option<Turn> {
        let free = !self.shared.busy.swap(true, Ordering::AcqRel);
        free.then(|| Turn(self.shared.clone()))
    }

    fn refresh(&self, client: &ShipmapClient) {
        let facts = facts(client);
        if self.facts.get_untracked() != facts {
            self.facts.set(facts);
        }
    }
}

fn facts(client: &ShipmapClient) -> Facts {
    let status = client.freshness_status();
    Facts {
        installation_id: client.installation_id(),
        credential: match client.credential_storage() {
            CredentialStorage::StateFile => "In the state file".into(),
            CredentialStorage::Pending => "Not needed yet since the start".into(),
            CredentialStorage::OsStore => "In the system's credential store".into(),
            CredentialStorage::StateFileFallback { reason } => {
                format!("In the state file: the system's store failed ({reason})")
            }
            _ => "Somewhere this app does not know".into(),
        },
        queued_reports: client.queued_reports(),
        head: match status.last_result {
            FreshnessResult::NotChecked => "Not checked since the start".into(),
            FreshnessResult::NotPresent => "The channel has none".into(),
            FreshnessResult::Verified { sequence, .. } => format!("Verified, number {sequence}"),
            FreshnessResult::Failed(reason) => format!("Refused: {}", reason.code()),
        },
        head_floor: status.floor_sequence,
        newer_in_head: status.newer_version_in_head,
        context: serde_json::to_string_pretty(&client.update_context()).unwrap_or_default(),
    }
}

/// Hands the verified package to the system's installer, which waits for this
/// process to exit and opens the new version.
fn start_installer(artifact: &VerifiedArtifact, options: &Options) -> Result<(), InstallError> {
    if cfg!(target_os = "macos") {
        MacAppBundleAdapter::for_current_app()?.install(artifact)
    } else {
        WindowsMsiAdapter {
            ui: if options.quiet_install {
                MsiUi::Quiet
            } else {
                MsiUi::Passive
            },
            log_path: build_info::data_dir().join("install.log"),
        }
        .install(artifact)
    }
}

fn flip_last_byte(path: &Path) -> std::io::Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)?;
    let mut byte = [0];
    file.seek(SeekFrom::End(-1))?;
    file.read_exact(&mut byte)?;
    file.seek(SeekFrom::End(-1))?;
    file.write_all(&[!byte[0]])
}

/// A lock poisoned by a panic still holds a whole value.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}
