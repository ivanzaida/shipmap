//! Async Shipmap client: registration, update checks, authorization and
//! verified downloads. Construction never touches the network, so the host
//! application's startup never waits on Shipmap.

use crate::backoff::{registration_retry_delay, MAX_REGISTRATION_DEFERRAL};
use crate::config::ShipmapConfig;
use crate::context::UpdateContext;
use crate::credential::{CredentialStorage, Credentials, SecretStore};
use crate::error::SdkError;
use crate::freshness::{FreshnessFailure, FreshnessPolicy, FreshnessResult, FreshnessStatus};
use crate::state::{
    self, ActiveAttempt, AttemptOutcome, CompletedAttempt, PendingAttempt, QueuedReport, SdkState,
    StoredState,
};
use crate::time::{format_utc, now_unix};
use semver::Version;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;
use shipmap_updater::head::key_set;
use shipmap_updater::{
    download_verified, verify_head, verify_offer, HeadContext, HeadError, UntrustedOffer,
    UpdateError, VerificationPolicy, VerifiedArtifact, VerifiedHead, VerifiedOffer,
    WireHeadEnvelope,
};
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError, RwLock};
use std::time::Duration;

/// What the previous launch's pending update turned into.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchReport {
    NoPendingUpdate,
    /// The application now runs the version it installed last time.
    UpdateSucceeded {
        attempt_id: String,
        version: String,
    },
    /// The application still runs an older version: the install failed or
    /// was rolled back.
    UpdateFailed {
        attempt_id: String,
        target_version: String,
    },
}

/// Unsigned display data. Never use it to choose or verify an update.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseHistoryEntry {
    pub version: String,
    pub published_at: String,
    pub notes: String,
}

/// A verified update offer. Only constructed after the manifest signature,
/// application, version and target were checked against pinned trust.
#[derive(Debug, Clone)]
pub struct UpdateOffer {
    /// Boxed to keep `UpdateCheck` small.
    verified: Box<VerifiedOffer>,
    notes: Option<Box<str>>,
    published_at: Option<Box<str>>,
    history: Vec<ReleaseHistoryEntry>,
    history_truncated: bool,
    rollout_id: Option<String>,
    current_release_revoked: bool,
    failed_installs: u32,
}

impl UpdateOffer {
    pub fn release_id(&self) -> &str {
        self.verified.release_id()
    }
    pub fn version(&self) -> &Version {
        self.verified.version()
    }
    pub fn rollout_id(&self) -> Option<&str> {
        self.rollout_id.as_deref()
    }
    /// What changed in this release, as its publisher wrote it, for the
    /// application to show. Markdown by convention; `None` when there are no
    /// notes or the server is too old to send them.
    ///
    /// The manifest signature does not cover the notes, so a compromised
    /// server can change them, unlike the update itself. Show them as text or
    /// as Markdown without HTML, scripts or remote images, and decide nothing
    /// by them.
    pub fn notes(&self) -> Option<&str> {
        self.notes.as_deref()
    }
    /// Unsigned UTC publication time for display, absent on older servers.
    pub fn published_at(&self) -> Option<&str> {
        self.published_at.as_deref()
    }
    /// Offered release first, then skipped releases in descending version order.
    /// Empty on older servers. All fields are unsigned. Show as plain text or
    /// Markdown without HTML, scripts or remote images. Decide nothing by them.
    pub fn history(&self) -> &[ReleaseHistoryEntry] {
        &self.history
    }
    /// Whether older entries were omitted to bound the response size.
    pub fn history_truncated(&self) -> bool {
        self.history_truncated
    }
    /// The running release was revoked; this offer is its recovery.
    pub fn current_release_revoked(&self) -> bool {
        self.current_release_revoked
    }
    /// How many installs of this release have already failed here: the
    /// installer was started, but the application still ran an older version
    /// afterwards, e.g. because the user declined the installer's permission
    /// prompt. The SDK keeps offering the release. An application that closes
    /// itself to install should stop doing so on its own after a few failures
    /// and leave the next try to the user, or it closes after every launch.
    ///
    /// Counted when the offer was made, from the last 32 finished installs of
    /// any release. An install that has not ended yet is not in it.
    pub fn failed_installs(&self) -> u32 {
        self.failed_installs
    }
}

#[derive(Debug, Clone)]
pub enum UpdateCheck {
    Available(UpdateOffer),
    UpToDate,
    NoEligibleUpdate,
    UnsupportedTarget,
    /// The running release was revoked and no recovery update exists yet.
    CurrentReleaseRevoked,
    /// Only with [`FreshnessPolicy::Enforce`]: the server's answer could not
    /// be trusted because the channel's signed head is missing, expired,
    /// older than one already seen, invalid, or does not list the offered
    /// release (ADR 0021). Nothing is installed; try again later.
    MetadataStale {
        reason: FreshnessFailure,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterResponse {
    installation_id: String,
    credential: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfferBody {
    release_id: String,
    rollout_id: Option<String>,
    version: String,
    manifest: String,
    signature: String,
    key_id: String,
    current_release_revoked: bool,
    #[serde(default)]
    notes: Option<String>,
    published_at: Option<String>,
    #[serde(default)]
    history: Vec<ReleaseHistoryEntry>,
    #[serde(default)]
    history_truncated: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthorizeBody {
    authorized: bool,
    download_url: Option<String>,
    reason: Option<String>,
}

#[derive(Deserialize)]
struct ErrorBody {
    code: String,
}

#[derive(Deserialize)]
struct ValidationErrorBody {
    code: String,
    details: Vec<ValidationErrorDetail>,
}

#[derive(Deserialize)]
struct ValidationErrorDetail {
    path: String,
}

pub struct ShipmapClient {
    config: ShipmapConfig,
    base: String,
    http: reqwest::blocking::Client,
    download_http: reqwest::blocking::Client,
    state: Mutex<StoredState>,
    /// Held while registering, over network I/O and never under `state`, so
    /// threads that need a registration at once make one and share it.
    registering: Mutex<()>,
    /// Optional OS credential store (ADR 0017); never used under `state`.
    credentials: Credentials,
    /// Snapshot served synchronously by `update_context`; it only changes at
    /// initialization and when the installation (re-)registers.
    context: RwLock<UpdateContext>,
    /// Outcome of the last head check in this process (ADR 0021).
    freshness: Mutex<FreshnessResult>,
}

fn is_loopback(host: &str) -> bool {
    host == "localhost"
        || host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// Which registration a request may use.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Registration {
    /// One for this build's target: the server decides by the registered
    /// target what it offers and which artifact it serves.
    ForThisTarget,
    /// Whichever there is.
    Any,
}

/// Validates the endpoint: HTTPS, or HTTP only for an allowed loopback host.
fn validate_endpoint(endpoint: &str, allow_insecure_loopback: bool) -> Result<String, SdkError> {
    let url = reqwest::Url::parse(endpoint)
        .map_err(|_| SdkError::InvalidConfig("endpoint is not a URL".into()))?;
    let host = url
        .host_str()
        .ok_or_else(|| SdkError::InvalidConfig("endpoint has no host".into()))?;
    match url.scheme() {
        "https" => {}
        "http" if allow_insecure_loopback && is_loopback(host) => {}
        _ => return Err(SdkError::InsecureEndpoint),
    }
    Ok(endpoint.trim_end_matches('/').to_owned())
}

const MAX_REPORTS_PER_REQUEST: usize = 50;

/// Bounded error code for a failed verification (never free text); `None`
/// when the error says nothing about the release. A reported failure is
/// terminal and counts in the rollout's health gates, which can pause it for
/// everyone, so only what the server or the artifact did wrong is one.
fn verification_error_code(error: &UpdateError) -> Option<&'static str> {
    match error {
        UpdateError::DigestMismatch => Some("digest_mismatch"),
        UpdateError::SizeMismatch => Some("size_mismatch"),
        UpdateError::TooLarge => Some("too_large"),
        UpdateError::HttpStatus(_) => Some("download_http_error"),
        // Trouble of the network or of this computer (a full disk, a missing
        // download folder) is retried within the same attempt: not terminal.
        UpdateError::Http(_) | UpdateError::Io(_) | UpdateError::UnsafeDirectory => None,
        _ => Some("verification_failed"),
    }
}

impl ShipmapClient {
    /// Loads local state and resolves the previous launch's pending update.
    /// Performs no network I/O and does not touch the OS credential store.
    pub fn initialize(config: ShipmapConfig) -> Result<(Self, LaunchReport), SdkError> {
        let store = os_secret_store(&config);
        Self::initialize_with_store(config, store)
    }

    pub(crate) fn initialize_with_store(
        config: ShipmapConfig,
        store: Option<Box<dyn SecretStore>>,
    ) -> Result<(Self, LaunchReport), SdkError> {
        let base = validate_endpoint(&config.endpoint, config.allow_insecure_loopback)?;
        if config.trusted_keys.is_empty() {
            return Err(SdkError::InvalidConfig(
                "at least one trusted key is required".into(),
            ));
        }
        validate_freshness(&config)?;
        std::fs::create_dir_all(&config.data_dir).map_err(|e| SdkError::State(e.to_string()))?;
        let mut state = state::load_or_reset(&config.data_dir)?;
        let report = confirm_previous_launch(&mut state, &config.current_version);
        let context = UpdateContext::from_state(
            &config.application_id,
            config.channel.as_deref(),
            &config.current_version,
            &state,
        );
        if !config.report_update_attempts {
            state.report_queue.clear();
        }
        state::save_stored(&config.data_dir, &state)?;

        let http = reqwest::blocking::Client::builder()
            .connect_timeout(config.connect_timeout)
            .timeout(config.request_timeout)
            .build()?;
        let download_http = reqwest::blocking::Client::builder()
            .connect_timeout(config.connect_timeout)
            .timeout(config.download_timeout)
            .build()?;
        Ok((
            Self {
                config,
                base,
                http,
                download_http,
                state: Mutex::new(state),
                registering: Mutex::new(()),
                credentials: Credentials::new(store),
                context: RwLock::new(context),
                freshness: Mutex::new(FreshnessResult::NotChecked),
            },
            report,
        ))
    }

    /// The registered installation ID, if any. Synchronous; no network I/O.
    pub fn installation_id(&self) -> Option<String> {
        self.update_context().installation_id
    }

    /// Local context to tag the application's own crash reports with
    /// (ADR 0011): application, installation, running version, channel, and
    /// the release and rollout that installed it. No network I/O; never
    /// includes the installation credential.
    /// Synchronous: callable from any thread or a crash handler without an
    /// async runtime.
    pub fn update_context(&self) -> UpdateContext {
        // A poisoned lock still holds a complete snapshot; never panic here.
        self.context
            .read()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Where the installation credential is kept (ADR 0017). Without the
    /// `os-credential-store` feature this is always `StateFile`. With it,
    /// `StateFileFallback` reports that the OS store failed and the
    /// credential is in the state file; hosts may log it. Never contains the
    /// credential. Synchronous; no I/O.
    pub fn credential_storage(&self) -> CredentialStorage {
        self.credentials.storage()
    }

    /// The state lock is never held across network I/O. A poisoned lock still
    /// holds the last saved state; never panic here.
    fn lock_state(&self) -> MutexGuard<'_, StoredState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn save(&self, state: &StoredState) -> Result<(), SdkError> {
        state::save_stored(&self.config.data_dir, state)
    }

    fn set_context_installation(&self, installation_id: Option<String>) {
        self.context
            .write()
            .unwrap_or_else(PoisonError::into_inner)
            .installation_id = installation_id;
    }

    /// Asks Shipmap for an update and verifies any offer before returning it.
    /// Queued update reports are sent first, best effort. With a
    /// [`FreshnessPolicy`] other than `Off` the channel's signed head is
    /// checked too (ADR 0021): local CPU work only, no extra request.
    pub fn check_for_update(&self) -> Result<UpdateCheck, SdkError> {
        let _ = self.flush_reports();
        let (response, confirms_target) = self.request_check()?;
        let status = response
            .get("status")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(|| SdkError::Protocol("update check without status".into()))?
            .to_owned();
        let plain = match status.as_str() {
            "up_to_date" => Some(UpdateCheck::UpToDate),
            "no_eligible_update" => Some(UpdateCheck::NoEligibleUpdate),
            "unsupported_target" => Some(UpdateCheck::UnsupportedTarget),
            "current_release_revoked" => Some(UpdateCheck::CurrentReleaseRevoked),
            "update_available" => None,
            other => return Err(SdkError::Protocol(format!("unknown status {other}"))),
        };
        let offer = match plain {
            Some(_) => None,
            None => Some(
                serde_json::from_value::<OfferBody>(response.clone())
                    .map_err(|e| SdkError::Protocol(e.to_string()))?,
            ),
        };
        if confirms_target {
            self.confirm_target()?;
        }
        let head = match self.config.freshness {
            FreshnessPolicy::Off => None,
            policy => match (self.check_head(&response, offer.as_ref())?, policy) {
                (Err(reason), FreshnessPolicy::Enforce) => {
                    return Ok(UpdateCheck::MetadataStale { reason })
                }
                (Ok(head), FreshnessPolicy::Enforce) => head,
                // Monitor records the result and never blocks.
                _ => None,
            },
        };
        match (plain, offer) {
            (Some(check), _) => Ok(check),
            (None, Some(offer)) => Ok(UpdateCheck::Available(self.verify(offer, head.as_ref())?)),
            (None, None) => Err(SdkError::Protocol("update offer missing".into())),
        }
    }

    /// Asks the server for an update. Also returns whether an answer to the
    /// check, once it proves to be one, confirms the registered target.
    ///
    /// SDKs up to 0.1.2 did not record the target they registered with. For
    /// such a registration the check names this build's target once: the
    /// server confirms it by answering, or refuses it because the
    /// installation is registered with another one, and only then the
    /// installation registers again.
    fn request_check(&self) -> Result<(serde_json::Value, bool), SdkError> {
        const PATH: &str = "/v1/client/updates/check";
        let target = &self.config.target;
        let unconfirmed = self.lock_state().registered_target.is_none();
        let mut body = json!({
            "currentVersion": self.config.current_version.to_string(),
            "sdkVersion": crate::VERSION,
        });
        if unconfirmed {
            body["platform"] = json!(target.platform);
            body["arch"] = json!(target.arch);
            body["packageType"] = json!(target.package_type);
        }
        let (status, bytes) =
            self.authenticated_request(PATH, &body, Registration::ForThisTarget)?;
        if unconfirmed && refuses_target(status, &bytes) {
            {
                let _turn = self.registration_turn();
                // Not when it was replaced while the answer was on its way.
                if self.lock_state().registered_target.is_none() {
                    self.register()?;
                }
            }
            let response = self.authenticated_post(PATH, &body, Registration::ForThisTarget)?;
            return Ok((response, false));
        }
        Ok((parse_body(status, &bytes)?, unconfirmed))
    }

    /// Records that the server accepted this build's target for a
    /// registration whose target was unknown.
    fn confirm_target(&self) -> Result<(), SdkError> {
        let mut state = self.lock_state();
        if state.registered_target.is_none() {
            state.registered_target = Some((&self.config.target).into());
            self.save(&state)?;
        }
        Ok(())
    }

    /// Checks the channel head an update check carried, records the outcome
    /// and, when it passed, persists the new floor before the offer itself
    /// is verified (ADR 0021). The outer error is a local state failure.
    fn check_head(
        &self,
        response: &serde_json::Value,
        offer: Option<&OfferBody>,
    ) -> Result<Result<Option<VerifiedHead>, FreshnessFailure>, SdkError> {
        let channel = self.config.channel.as_deref().unwrap_or_default();
        let system_now = now_unix();
        let verified = match response.get("head").filter(|head| !head.is_null()) {
            None => {
                let seen = self.lock_state().head_seen_channel.as_deref() == Some(channel);
                if self.config.freshness == FreshnessPolicy::Enforce || seen {
                    Err(HeadError::Missing)
                } else {
                    self.record_freshness(FreshnessResult::NotPresent);
                    return Ok(Ok(None));
                }
            }
            Some(head) => {
                let floor = self.lock_state().head_floor.clone();
                self.verify_head_value(head, offer, channel, floor.as_ref(), system_now)
            }
        };
        let verified = match verified {
            Ok(verified) => verified,
            Err(error) => {
                let reason = FreshnessFailure::from(error);
                self.record_freshness(FreshnessResult::Failed(reason));
                return Ok(Err(reason));
            }
        };
        {
            let mut state = self.lock_state();
            let mut floor = verified.new_floor().clone();
            // A concurrent check may have stored a newer floor for the same
            // key set and channel meanwhile: never move it backwards.
            if let Some(stored) = state
                .head_floor
                .as_ref()
                .filter(|stored| stored.key_set == floor.key_set && stored.channel == floor.channel)
            {
                if stored.sequence > floor.sequence {
                    floor.sequence = stored.sequence;
                    floor.document_sha256 = stored.document_sha256.clone();
                }
                floor.time_floor = floor.time_floor.max(stored.time_floor);
            }
            state.head_floor = Some(floor);
            state.head_seen_channel = Some(channel.to_owned());
            state.last_valid_head_at_unix = Some(system_now);
            state.newest_version_in_head = verified
                .head()
                .releases
                .iter()
                .filter_map(|release| Version::parse(&release.version).ok())
                .max_by(|a, b| a.cmp_precedence(b))
                .map(|version| version.to_string());
            self.save(&state)?;
        }
        self.record_freshness(FreshnessResult::Verified {
            sequence: verified.sequence(),
            expires_at_unix: verified.expires_at_unix(),
        });
        Ok(Ok(Some(verified)))
    }

    fn verify_head_value(
        &self,
        head: &serde_json::Value,
        offer: Option<&OfferBody>,
        channel: &str,
        floor: Option<&shipmap_updater::HeadFloor>,
        system_now_unix: u64,
    ) -> Result<VerifiedHead, HeadError> {
        let wire: WireHeadEnvelope =
            serde_json::from_value(head.clone()).map_err(|_| HeadError::BadEnvelope)?;
        let verified = verify_head(
            &wire.decode()?,
            &HeadContext {
                application_id: &self.config.application_id,
                channel,
                freshness_keys: &self.config.freshness_keys,
                floor,
                system_now_unix,
            },
        )?;
        if let Some(offer) = offer {
            let manifest = base64_url_decode(&offer.manifest).ok_or(HeadError::OfferNotInHead)?;
            verified.check_offer(&offer.release_id, &offer.version, &manifest)?;
        }
        Ok(verified)
    }

    fn record_freshness(&self, result: FreshnessResult) {
        *self
            .freshness
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = result;
    }

    /// The application's freshness state (ADR 0021): the policy, the last
    /// head check of this process, the persisted floor and a lag signal for
    /// the application's own UI. Synchronous; no I/O.
    pub fn freshness_status(&self) -> FreshnessStatus {
        let last_result = *self
            .freshness
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let state = self.lock_state();
        let keys = key_set(&self.config.freshness_keys);
        let floor = state.head_floor.as_ref().filter(|floor| {
            floor.key_set == keys && Some(floor.channel.as_str()) == self.config.channel.as_deref()
        });
        let newer_version_in_head = state
            .newest_version_in_head
            .as_deref()
            .and_then(|text| Version::parse(text).ok())
            .is_some_and(|newest| {
                newest.cmp_precedence(&self.config.current_version) == std::cmp::Ordering::Greater
            });
        FreshnessStatus {
            policy: self.config.freshness,
            last_result,
            floor_sequence: floor.map(|floor| floor.sequence),
            time_floor_unix: floor.map(|floor| floor.time_floor),
            days_since_last_valid_head: state
                .last_valid_head_at_unix
                .map(|at| now_unix().saturating_sub(at) / 86_400),
            newer_version_in_head,
        }
    }

    /// Rechecks authorization, then downloads and verifies the artifact into
    /// `directory`. The result is the only thing an installer should accept.
    pub fn download(
        &self,
        offer: &UpdateOffer,
        directory: &Path,
    ) -> Result<VerifiedArtifact, SdkError> {
        let body = json!({ "releaseId": offer.release_id() });
        let authorization: AuthorizeBody = self.authenticated_post(
            "/v1/client/updates/authorize",
            &body,
            Registration::ForThisTarget,
        )?;
        let url = match (authorization.authorized, authorization.download_url) {
            (true, Some(url)) => url,
            _ => {
                return Err(SdkError::NotAuthorized(
                    authorization.reason.unwrap_or_else(|| "unknown".into()),
                ))
            }
        };
        let attempt = self.start_attempt(offer)?;
        self.queue(&attempt, "update.download.started", None)?;
        match download_verified(&self.download_http, &url, &offer.verified, directory) {
            Ok(artifact) => {
                self.queue(&attempt, "update.download.completed", None)?;
                Ok(artifact)
            }
            Err(error) => {
                if let Some(code) = verification_error_code(&error) {
                    self.queue(&attempt, "update.verification.failed", Some(code))?;
                    let mut state = self.lock_state();
                    state.active_attempt = None;
                    self.save(&state)?;
                }
                Err(error.into())
            }
        }
    }

    /// Sends queued update reports in bounded batches. Reports the server
    /// accepted, already had or rejected are removed; on failure they stay
    /// queued for the next call. Does nothing when reporting is disabled.
    pub fn flush_reports(&self) -> Result<usize, SdkError> {
        if !self.config.report_update_attempts {
            return Ok(0);
        }
        let mut sent = 0;
        loop {
            let batch: Vec<QueuedReport> = {
                let state = self.lock_state();
                state
                    .report_queue
                    .iter()
                    .take(MAX_REPORTS_PER_REQUEST)
                    .cloned()
                    .collect()
            };
            if batch.is_empty() {
                return Ok(sent);
            }
            let body = json!({ "sdkVersion": crate::VERSION, "reports": batch });
            // Reports belong to the installation that made them, so they go
            // out under it even when the target changed. Best effort: what
            // cannot be sent now goes out under the next registration.
            let _: serde_json::Value =
                self.authenticated_post("/v1/client/update-attempts", &body, Registration::Any)?;
            let mut state = self.lock_state();
            // Exactly these, wherever they are by now: another thread may have
            // sent the same ones and queued more meanwhile.
            let queued = state.report_queue.len();
            state.report_queue.retain(|report| !batch.contains(report));
            sent += queued - state.report_queue.len();
            self.save(&state)?;
        }
    }

    /// Number of update reports waiting to be sent.
    pub fn queued_reports(&self) -> usize {
        self.lock_state().report_queue.len()
    }

    /// Reuses the active attempt for the same release, or starts a new one.
    fn start_attempt(&self, offer: &UpdateOffer) -> Result<ActiveAttempt, SdkError> {
        let mut state = self.lock_state();
        if let Some(active) = &state.active_attempt {
            if active.release_id == offer.release_id() {
                return Ok(active.clone());
            }
        }
        let attempt = ActiveAttempt {
            attempt_id: uuid::Uuid::new_v4().to_string(),
            release_id: offer.release_id().to_owned(),
            rollout_id: offer.rollout_id.clone(),
            target_version: offer.version().to_string(),
        };
        state.active_attempt = Some(attempt.clone());
        self.save(&state)?;
        Ok(attempt)
    }

    fn queue(
        &self,
        attempt: &ActiveAttempt,
        report_state: &str,
        error_code: Option<&str>,
    ) -> Result<(), SdkError> {
        if !self.config.report_update_attempts {
            return Ok(());
        }
        let mut state = self.lock_state();
        state.queue_report(self.report(attempt, report_state, error_code));
        self.save(&state)
    }

    fn report(
        &self,
        attempt: &ActiveAttempt,
        report_state: &str,
        error_code: Option<&str>,
    ) -> QueuedReport {
        QueuedReport {
            attempt_id: attempt.attempt_id.clone(),
            state: report_state.to_owned(),
            occurred_at: format_utc(now_unix()),
            app_version: self.config.current_version.to_string(),
            release_id: Some(attempt.release_id.clone()),
            rollout_id: attempt.rollout_id.clone(),
            error_code: error_code.map(str::to_owned),
        }
    }

    /// Records the attempt before the installer starts, so the next launch can
    /// confirm success. Returns the attempt id.
    ///
    /// Called again for the same release, it continues the attempt already
    /// recorded. When the release was downloaded again since, or another one
    /// is installed, the earlier install did not happen: that attempt ends as
    /// failed, as it would on the next launch.
    pub fn begin_install(&self, artifact: &VerifiedArtifact) -> Result<String, SdkError> {
        let mut current = self.lock_state();
        // On a copy: when it cannot be saved the application does not start
        // the installer, and a later save must not record an install.
        let mut state = current.clone();
        let same_release = |release_id: &str| release_id == artifact.release_id();
        let attempt = state
            .active_attempt
            .take()
            .filter(|active| same_release(&active.release_id))
            .or_else(|| {
                let pending = state.pending_attempt.as_ref()?;
                same_release(&pending.release_id).then(|| ActiveAttempt {
                    attempt_id: pending.attempt_id.clone(),
                    release_id: pending.release_id.clone(),
                    rollout_id: pending.rollout_id.clone(),
                    target_version: pending.target_version.clone(),
                })
            })
            .unwrap_or_else(|| ActiveAttempt {
                attempt_id: uuid::Uuid::new_v4().to_string(),
                release_id: artifact.release_id().to_owned(),
                rollout_id: None,
                target_version: artifact.version().to_string(),
            });
        let earlier = state.pending_attempt.replace(PendingAttempt {
            attempt_id: attempt.attempt_id.clone(),
            release_id: attempt.release_id.clone(),
            rollout_id: attempt.rollout_id.clone(),
            target_version: artifact.version().to_string(),
            started_at_unix: now_unix(),
        });
        if let Some(earlier) = earlier.filter(|earlier| earlier.attempt_id != attempt.attempt_id) {
            complete_attempt(
                &mut state,
                earlier,
                AttemptOutcome::Failed,
                &self.config.current_version,
            );
        }
        state.queue_report(self.report(&attempt, "update.install.started", None));
        if !self.config.report_update_attempts {
            state.report_queue.clear();
        }
        self.save(&state)?;
        *current = state;
        Ok(attempt.attempt_id)
    }

    fn verify(
        &self,
        offer: OfferBody,
        head: Option<&VerifiedHead>,
    ) -> Result<UpdateOffer, SdkError> {
        let manifest = base64_url_decode(&offer.manifest)
            .ok_or_else(|| SdkError::Protocol("manifest is not base64url".into()))?;
        let (installed, failed_installs) = {
            let state = self.lock_state();
            (
                highest(
                    &self.config.current_version,
                    state.highest_installed_version.as_deref(),
                ),
                state
                    .completed_attempts
                    .iter()
                    .filter(|attempt| {
                        attempt.outcome == AttemptOutcome::Failed
                            && attempt.release_id == offer.release_id
                    })
                    .count(),
            )
        };
        let untrusted = UntrustedOffer {
            release_id: offer.release_id,
            version: offer.version,
            manifest,
            signature: offer.signature,
            key_id: offer.key_id,
        };
        let verified = verify_offer(
            &untrusted,
            &VerificationPolicy {
                application_id: &self.config.application_id,
                target: &self.config.target,
                trusted_keys: &self.config.trusted_keys,
                installed_version: &installed,
                max_artifact_size: self.config.max_artifact_size,
                head,
            },
        )?;
        Ok(UpdateOffer {
            verified: Box::new(verified),
            published_at: offer.published_at.map(String::into_boxed_str),
            history: offer.history,
            history_truncated: offer.history_truncated,
            notes: offer
                .notes
                .filter(|notes| !notes.trim().is_empty())
                .map(String::into_boxed_str),
            rollout_id: offer.rollout_id,
            current_release_revoked: offer.current_release_revoked,
            failed_installs: u32::try_from(failed_installs).unwrap_or(u32::MAX),
        })
    }

    /// The installation credential, if there is a usable one. Moves a
    /// credential found in the state file into the OS store (migration and
    /// recovery from an earlier fallback) and reads one the store holds.
    /// Store I/O happens without the state lock.
    fn current_credential(&self) -> Result<Option<String>, SdkError> {
        let (installation_id, credential, in_store) = {
            let state = self.lock_state();
            (
                state.installation_id.clone(),
                state.credential.clone(),
                state.credential_in_os_store,
            )
        };
        let Some(installation_id) = installation_id else {
            return Ok(credential);
        };
        match credential {
            Some(credential) if in_store => Ok(Some(credential)),
            Some(credential) => {
                if self.credentials.put(&installation_id, &credential) {
                    let mut state = self.lock_state();
                    if state.installation_id.as_deref() == Some(installation_id.as_str())
                        && state.credential.as_deref() == Some(credential.as_str())
                    {
                        state.credential_in_os_store = true;
                        self.save(&state)?;
                    }
                }
                Ok(Some(credential))
            }
            None => {
                let Some(credential) = self.credentials.get(&installation_id) else {
                    return Ok(None);
                };
                let mut state = self.lock_state();
                if state.installation_id.as_deref() == Some(installation_id.as_str())
                    && state.credential.is_none()
                {
                    state.credential = Some(credential.clone());
                    state.credential_in_os_store = true;
                }
                Ok(Some(credential))
            }
        }
    }

    /// Stores a fresh registration: the credential goes to the OS store when
    /// it works (the file then never sees it), otherwise to the state file.
    /// The store entry of a registration it replaces is dropped only once
    /// this one is saved. When it cannot be saved it is used all the same, or
    /// every further call would register one more installation.
    fn adopt_registration(
        &self,
        installation_id: String,
        credential: String,
    ) -> Result<(), SdkError> {
        let in_store = self.credentials.put(&installation_id, &credential);
        let replaced = {
            let mut state = self.lock_state();
            let replaced = state
                .installation_id
                .replace(installation_id.clone())
                .filter(|replaced| *replaced != installation_id);
            state.credential = Some(credential);
            state.credential_in_os_store = in_store;
            state.registered_target = Some((&self.config.target).into());
            state.enrolled_with_token = self.config.enrollment_token.is_some();
            state.registration_retry_at_unix = None;
            state.registration_refusals = 0;
            self.set_context_installation(Some(installation_id));
            self.save(&state)?;
            replaced
        };
        if let Some(replaced) = replaced {
            self.credentials.forget(&replaced);
        }
        Ok(())
    }

    /// Drops a registration whose credential the server rejected, including
    /// its OS store entry. Does nothing when another thread has replaced it
    /// since: the new one was not rejected.
    fn forget_registration(&self, rejected: &str) -> Result<(), SdkError> {
        let previous = {
            let mut state = self.lock_state();
            if state.credential.as_deref() != Some(rejected) {
                return Ok(());
            }
            let previous = state.installation_id.take();
            state.credential = None;
            state.credential_in_os_store = false;
            state.registered_target = None;
            state.enrolled_with_token = false;
            self.set_context_installation(None);
            self.save(&state)?;
            previous
        };
        if let Some(installation_id) = previous {
            self.credentials.forget(&installation_id);
        }
        Ok(())
    }

    /// Time left before the next registration may be tried, if the server
    /// refused one. A stored time beyond the deferral cap is ignored.
    fn registration_wait(&self, now: u64) -> Option<Duration> {
        let retry_at = self.lock_state().registration_retry_at_unix?;
        let wait = Duration::from_secs(retry_at.checked_sub(now)?);
        (!wait.is_zero() && wait <= MAX_REGISTRATION_DEFERRAL).then_some(wait)
    }

    /// Records a refused registration and returns how long to wait.
    fn defer_registration(&self, retry_after: Option<Duration>) -> Result<Duration, SdkError> {
        let mut state = self.lock_state();
        state.registration_refusals = state.registration_refusals.saturating_add(1);
        let delay = registration_retry_delay(retry_after, state.registration_refusals);
        state.registration_retry_at_unix = Some(now_unix().saturating_add(delay.as_secs()));
        self.save(&state)?;
        Ok(delay)
    }

    /// Whether the registration is known to be for another target than this
    /// build's, e.g. x86_64 under a build for aarch64. The server would offer
    /// and serve the other target's artifacts, which never verify here.
    fn registered_for_another_target(&self) -> bool {
        self.lock_state()
            .registered_target
            .as_ref()
            .is_some_and(|registered| !registered.is(&self.config.target))
    }

    /// The credential of a registration that will do. The target comes first:
    /// while the credential is read, another thread may register, but only
    /// for this build's target.
    fn usable_credential(&self, registration: Registration) -> Result<Option<String>, SdkError> {
        if registration == Registration::ForThisTarget && self.registered_for_another_target() {
            return Ok(None);
        }
        self.current_credential()
    }

    fn registration_turn(&self) -> MutexGuard<'_, ()> {
        self.registering
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn ensure_registered(&self, registration: Registration) -> Result<String, SdkError> {
        if let Some(credential) = self.usable_credential(registration)? {
            return Ok(credential);
        }
        let _turn = self.registration_turn();
        // Another thread may have registered while this one waited.
        if let Some(credential) = self.usable_credential(registration)? {
            return Ok(credential);
        }
        if self.registered_for_another_target()
            && self.lock_state().enrolled_with_token
            && self.config.enrollment_token.is_none()
        {
            // Registering would take it out of its private channel, and a
            // public build installed then cannot be undone.
            return Err(SdkError::InvalidConfig(
                "this installation joined a private channel with an enrollment token; \
                 registering it for another target needs one again"
                    .into(),
            ));
        }
        self.register()
    }

    /// Registers the installation, or registers it again for this build's
    /// target; call it only in a `registration_turn`. Until that succeeds an
    /// existing registration stays as it is. The configured channel and
    /// enrollment token are always sent: without them an installation of a
    /// private channel would silently join a public one.
    fn register(&self) -> Result<String, SdkError> {
        if let Some(retry_after) = self.registration_wait(now_unix()) {
            return Err(SdkError::RegistrationDeferred { retry_after });
        }
        let mut body = json!({
            "applicationId": self.config.application_id,
            "platform": self.config.target.platform,
            "arch": self.config.target.arch,
            "packageType": self.config.target.package_type,
            "currentVersion": self.config.current_version.to_string(),
            "sdkVersion": crate::VERSION,
        });
        if let Some(channel) = &self.config.channel {
            body["channel"] = json!(channel);
        }
        if let Some(token) = &self.config.enrollment_token {
            body["enrollmentToken"] = json!(token.expose());
        }
        let response = self
            .http
            .post(format!("{}/v1/client/installations", self.base))
            .json(&body)
            .send()?;
        if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
            // Quota or rate limit: back off instead of failing or retrying hot.
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok())
                .map(Duration::from_secs);
            let retry_after = self.defer_registration(retry_after)?;
            return Err(SdkError::RegistrationDeferred { retry_after });
        }
        let registered: RegisterResponse = parse_response(response, self.config.max_response_size)?;
        self.adopt_registration(registered.installation_id, registered.credential.clone())?;
        Ok(registered.credential)
    }

    /// POSTs with the installation credential, registering first if needed.
    /// A rejected credential (e.g. the installation was deleted) triggers one
    /// re-registration. Returns the answer whatever its status.
    fn authenticated_request(
        &self,
        path: &str,
        body: &serde_json::Value,
        registration: Registration,
    ) -> Result<(reqwest::StatusCode, Vec<u8>), SdkError> {
        for attempt in 0..2 {
            let credential = self.ensure_registered(registration)?;
            let response = self
                .http
                .post(format!("{}{path}", self.base))
                .bearer_auth(&credential)
                .json(body)
                .send()?;
            let status = response.status();
            if status == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                self.forget_registration(&credential)?;
                continue;
            }
            return Ok((
                status,
                read_capped(response, self.config.max_response_size)?,
            ));
        }
        Err(SdkError::Protocol(
            "installation credential rejected twice".into(),
        ))
    }

    fn authenticated_post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &serde_json::Value,
        registration: Registration,
    ) -> Result<T, SdkError> {
        let (status, bytes) = self.authenticated_request(path, body, registration)?;
        parse_body(status, &bytes)
    }
}

/// A freshness policy needs the pinned channel (phase 1 of ADR 0021) and at
/// least one freshness key; no key may serve both roles.
fn validate_freshness(config: &ShipmapConfig) -> Result<(), SdkError> {
    if config.freshness != FreshnessPolicy::Off {
        if !matches!(config.channel.as_deref(), Some(channel) if !channel.is_empty()) {
            return Err(SdkError::InvalidConfig(
                "a freshness policy requires the channel to be pinned".into(),
            ));
        }
        if config.freshness_keys.is_empty() {
            return Err(SdkError::InvalidConfig(
                "a freshness policy requires at least one freshness key".into(),
            ));
        }
    }
    let shared = config.freshness_keys.iter().any(|freshness| {
        config
            .trusted_keys
            .iter()
            .any(|release| release.key_id() == freshness.key_id())
    });
    if shared {
        return Err(SdkError::InvalidConfig(
            "a key cannot be both a release key and a freshness key".into(),
        ));
    }
    Ok(())
}

/// The OS credential store when the feature is on and the host did not
/// switch it off; `None` keeps the credential in the state file.
#[cfg(feature = "os-credential-store")]
fn os_secret_store(config: &ShipmapConfig) -> Option<Box<dyn SecretStore>> {
    config.use_os_credential_store.then(|| {
        Box::new(crate::credential::OsSecretStore::new(
            &config.application_id,
        )) as Box<dyn SecretStore>
    })
}

#[cfg(not(feature = "os-credential-store"))]
fn os_secret_store(_config: &ShipmapConfig) -> Option<Box<dyn SecretStore>> {
    None
}

/// Reads at most `limit` bytes of a response body; a larger body (declared or
/// actual) is refused without buffering the rest.
fn read_capped(response: reqwest::blocking::Response, limit: u64) -> Result<Vec<u8>, SdkError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit)
    {
        return Err(SdkError::ResponseTooLarge { limit });
    }
    let mut bytes = Vec::new();
    let read = response
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes);
    if let Err(error) = read {
        // A transport failure mid-body stays a (retryable) network error.
        return Err(match error.into_inner() {
            Some(inner) => match inner.downcast::<reqwest::Error>() {
                Ok(transport) => SdkError::Network(*transport),
                Err(other) => SdkError::Protocol(format!("reading the response failed: {other}")),
            },
            None => SdkError::Protocol("reading the response failed".into()),
        });
    }
    if bytes.len() as u64 > limit {
        return Err(SdkError::ResponseTooLarge { limit });
    }
    Ok(bytes)
}

fn parse_response<T: DeserializeOwned>(
    response: reqwest::blocking::Response,
    limit: u64,
) -> Result<T, SdkError> {
    let status = response.status();
    parse_body(status, &read_capped(response, limit)?)
}

fn parse_body<T: DeserializeOwned>(
    status: reqwest::StatusCode,
    bytes: &[u8],
) -> Result<T, SdkError> {
    if !status.is_success() {
        let code = serde_json::from_slice::<ErrorBody>(bytes)
            .map(|error| error.code)
            .unwrap_or_else(|_| "unknown".into());
        return Err(SdkError::Http {
            status: status.as_u16(),
            code,
        });
    }
    serde_json::from_slice(bytes).map_err(|e| SdkError::Protocol(e.to_string()))
}

/// Whether the server refused an update check because it names another target
/// than the installation is registered with.
fn refuses_target(status: reqwest::StatusCode, bytes: &[u8]) -> bool {
    status == reqwest::StatusCode::BAD_REQUEST
        && serde_json::from_slice::<ValidationErrorBody>(bytes).is_ok_and(|error| {
            error.code == "validation_failed"
                && error.details.iter().any(|detail| {
                    matches!(detail.path.as_str(), "platform" | "arch" | "packageType")
                })
        })
}

fn base64_url_decode(value: &str) -> Option<Vec<u8>> {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    URL_SAFE_NO_PAD.decode(value).ok()
}

fn highest(current: &Version, recorded: Option<&str>) -> Version {
    match recorded.and_then(|text| Version::parse(text).ok()) {
        Some(recorded) if recorded.cmp_precedence(current) == std::cmp::Ordering::Greater => {
            recorded
        }
        _ => current.clone(),
    }
}

/// Ends an attempt whose installer was started: queues its report and keeps
/// it among the completed ones.
fn complete_attempt(
    state: &mut SdkState,
    attempt: PendingAttempt,
    outcome: AttemptOutcome,
    current: &Version,
) {
    let (report_state, error_code) = match outcome {
        AttemptOutcome::Succeeded => ("update.install.succeeded", None),
        AttemptOutcome::Failed => ("update.install.failed", Some("not_installed")),
    };
    state.queue_report(QueuedReport {
        attempt_id: attempt.attempt_id.clone(),
        state: report_state.into(),
        occurred_at: format_utc(now_unix()),
        app_version: current.to_string(),
        release_id: Some(attempt.release_id.clone()),
        rollout_id: attempt.rollout_id.clone(),
        error_code: error_code.map(str::to_owned),
    });
    state.push_completed(CompletedAttempt {
        attempt_id: attempt.attempt_id,
        release_id: attempt.release_id,
        target_version: attempt.target_version,
        outcome,
        rollout_id: attempt.rollout_id,
    });
}

/// Resolves the pending attempt from the previous launch (next-launch
/// success confirmation) and records the highest running version.
fn confirm_previous_launch(state: &mut SdkState, current: &Version) -> LaunchReport {
    let report = match state.pending_attempt.take() {
        None => LaunchReport::NoPendingUpdate,
        Some(pending) => {
            let reached = Version::parse(&pending.target_version)
                .map(|target| current.cmp_precedence(&target) != std::cmp::Ordering::Less)
                .unwrap_or(false);
            let outcome = if reached {
                AttemptOutcome::Succeeded
            } else {
                AttemptOutcome::Failed
            };
            complete_attempt(state, pending.clone(), outcome, current);
            if reached {
                LaunchReport::UpdateSucceeded {
                    attempt_id: pending.attempt_id,
                    version: current.to_string(),
                }
            } else {
                LaunchReport::UpdateFailed {
                    attempt_id: pending.attempt_id,
                    target_version: pending.target_version,
                }
            }
        }
    };
    let highest = highest(current, state.highest_installed_version.as_deref());
    state.highest_installed_version = Some(highest.to_string());
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_https_and_explicitly_allowed_loopback_http_only() {
        assert!(validate_endpoint("https://updates.example.com/", false).is_ok());
        assert!(matches!(
            validate_endpoint("http://updates.example.com", true),
            Err(SdkError::InsecureEndpoint)
        ));
        assert!(matches!(
            validate_endpoint("http://127.0.0.1:3000", false),
            Err(SdkError::InsecureEndpoint)
        ));
        for loopback in [
            "http://127.0.0.1:3000",
            "http://localhost:3000",
            "http://[::1]:3000",
        ] {
            assert!(validate_endpoint(loopback, true).is_ok(), "{loopback}");
        }
    }

    #[test]
    fn decodes_unpadded_base64url() {
        assert_eq!(base64_url_decode("aGVsbG8"), Some(b"hello".to_vec()));
        assert_eq!(base64_url_decode("_-8"), Some(vec![0xff, 0xef]));
        assert_eq!(base64_url_decode("a+b"), None);
    }

    /// Only these answers mean "registered with another target".
    #[test]
    fn recognizes_a_refused_target() {
        let refused = |status: u16, body: serde_json::Value| {
            let status = reqwest::StatusCode::from_u16(status).expect("status");
            refuses_target(status, body.to_string().as_bytes())
        };
        let error = |code: &str, path: &str| json!({ "code": code, "details": [{ "path": path, "message": "x" }] });
        for path in ["platform", "arch", "packageType"] {
            assert!(refused(400, error("validation_failed", path)), "{path}");
        }
        assert!(!refused(400, error("validation_failed", "currentVersion")));
        assert!(!refused(400, error("bad_request", "arch")));
        assert!(!refused(422, error("validation_failed", "arch")));
        assert!(!refused(400, json!({ "code": "validation_failed" })));
        assert!(!refused(400, json!("not an error body")));
    }

    #[test]
    fn only_failures_of_the_release_are_terminal() {
        let local = || std::io::Error::other("no space left on device");
        assert_eq!(verification_error_code(&UpdateError::Io(local())), None);
        assert_eq!(verification_error_code(&UpdateError::UnsafeDirectory), None);
        for (error, code) in [
            (UpdateError::DigestMismatch, "digest_mismatch"),
            (UpdateError::SizeMismatch, "size_mismatch"),
            (UpdateError::TooLarge, "too_large"),
            (UpdateError::HttpStatus(404), "download_http_error"),
            (UpdateError::UntrustedKey, "verification_failed"),
            (
                UpdateError::Manifest(shipmap_updater::manifest::ManifestError::SignatureInvalid),
                "verification_failed",
            ),
        ] {
            assert_eq!(verification_error_code(&error), Some(code), "{error:?}");
        }
    }

    #[test]
    fn confirms_success_or_failure_on_the_next_launch() {
        let pending = PendingAttempt {
            attempt_id: "a1".into(),
            release_id: "r".into(),
            rollout_id: Some("ro".into()),
            target_version: "2.0.0".into(),
            started_at_unix: 0,
        };
        let mut state = SdkState {
            pending_attempt: Some(pending.clone()),
            ..SdkState::default()
        };
        assert_eq!(
            confirm_previous_launch(&mut state, &Version::new(2, 0, 0)),
            LaunchReport::UpdateSucceeded {
                attempt_id: "a1".into(),
                version: "2.0.0".into()
            }
        );
        assert_eq!(state.highest_installed_version.as_deref(), Some("2.0.0"));
        assert_eq!(
            state.completed_attempts[0].outcome,
            AttemptOutcome::Succeeded
        );
        assert_eq!(state.report_queue[0].state, "update.install.succeeded");
        // The rollout is kept so update_context can name it (ADR 0011).
        assert_eq!(
            state.completed_attempts[0].rollout_id.as_deref(),
            Some("ro")
        );
        let context = UpdateContext::from_state("app", None, &Version::new(2, 0, 0), &state);
        assert_eq!(context.release_id.as_deref(), Some("r"));
        assert_eq!(context.rollout_id.as_deref(), Some("ro"));

        let mut failed = SdkState {
            pending_attempt: Some(pending),
            highest_installed_version: Some("1.0.0".into()),
            ..SdkState::default()
        };
        assert_eq!(
            confirm_previous_launch(&mut failed, &Version::new(1, 0, 0)),
            LaunchReport::UpdateFailed {
                attempt_id: "a1".into(),
                target_version: "2.0.0".into()
            }
        );
        assert!(failed.pending_attempt.is_none());
        assert_eq!(failed.report_queue[0].state, "update.install.failed");
        assert_eq!(
            failed.report_queue[0].error_code.as_deref(),
            Some("not_installed")
        );
    }

    mod credential_storage {
        use super::*;
        use crate::credential::fake::FakeStore;
        use shipmap_updater::{Target, TrustedKey};

        const APP: &str = "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6";
        const INSTALLATION: &str = "0f8fad5b-d9cb-469f-a165-70867728950e";
        const CREDENTIAL: &str = "smi_0f8fad5bd9cb469fa16570867728950e_secretsecretsecret";

        fn config(data_dir: &Path) -> ShipmapConfig {
            ShipmapConfig::new(
                "https://updates.example.com",
                APP,
                Version::new(1, 0, 0),
                Target {
                    platform: "windows".into(),
                    arch: "x86_64".into(),
                    package_type: "msi".into(),
                },
                vec![TrustedKey::from_bytes([7; 32])],
                data_dir,
            )
        }

        fn client(data_dir: &Path, store: Option<FakeStore>) -> ShipmapClient {
            let store = store.map(|store| Box::new(store) as Box<dyn SecretStore>);
            ShipmapClient::initialize_with_store(config(data_dir), store)
                .expect("initialize")
                .0
        }

        /// A state file as written by an SDK without the OS store.
        fn write_file_credential(data_dir: &Path) {
            let state = SdkState {
                installation_id: Some(INSTALLATION.into()),
                credential: Some(CREDENTIAL.into()),
                ..SdkState::default()
            };
            state::save(data_dir, &state).expect("save");
        }

        /// Any later state change (queued reports, attempts) saves again.
        fn save_again(client: &ShipmapClient) {
            client.save(&client.lock_state()).expect("save");
        }

        fn file_text(data_dir: &Path) -> String {
            std::fs::read_to_string(state::state_path(data_dir)).expect("state file")
        }

        fn assert_no_credential_in_file(data_dir: &Path) {
            let text = file_text(data_dir);
            assert!(
                !text.contains("smi_"),
                "credential left in the file: {text}"
            );
            let saved = state::load(data_dir).expect("load");
            assert_eq!(saved.credential, None);
            assert_eq!(saved.installation_id.as_deref(), Some(INSTALLATION));
        }

        #[test]
        fn initialize_never_touches_the_store() {
            let dir = tempfile::tempdir().expect("tempdir");
            write_file_credential(dir.path());
            // A failing store would report a fallback had it been consulted.
            let client = client(dir.path(), Some(FakeStore::failing()));
            assert_eq!(client.credential_storage(), CredentialStorage::Pending);
            assert!(file_text(dir.path()).contains(CREDENTIAL));
        }

        #[test]
        fn moves_a_file_credential_into_the_store_on_first_use() {
            let dir = tempfile::tempdir().expect("tempdir");
            write_file_credential(dir.path());
            let store = FakeStore::default();

            let first = client(dir.path(), Some(store.clone()));
            assert_eq!(
                first.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            assert_eq!(first.credential_storage(), CredentialStorage::OsStore);
            assert_eq!(store.get(INSTALLATION).as_deref(), Some(CREDENTIAL));
            assert_no_credential_in_file(dir.path());

            // Later saves keep the credential out of the file.
            save_again(&first);
            assert_no_credential_in_file(dir.path());

            // The next launch reads it back from the store.
            drop(first);
            let second = client(dir.path(), Some(store.clone()));
            assert_eq!(second.credential_storage(), CredentialStorage::Pending);
            assert_eq!(
                second.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            assert_eq!(second.credential_storage(), CredentialStorage::OsStore);
            assert_no_credential_in_file(dir.path());
        }

        #[test]
        fn falls_back_to_the_file_when_the_store_fails_and_migrates_next_launch() {
            let dir = tempfile::tempdir().expect("tempdir");
            write_file_credential(dir.path());
            let store = FakeStore::failing();

            let first = client(dir.path(), Some(store.clone()));
            assert_eq!(
                first.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            let CredentialStorage::StateFileFallback { reason } = first.credential_storage() else {
                panic!("expected a fallback, got {:?}", first.credential_storage());
            };
            assert_eq!(reason, "the keychain is locked");
            assert!(!reason.contains(CREDENTIAL));
            assert!(file_text(dir.path()).contains(CREDENTIAL));

            // The store is not retried in the same process.
            store.set_failing(false);
            first.current_credential().expect("credential");
            assert_eq!(store.get(INSTALLATION), None);
            assert!(file_text(dir.path()).contains(CREDENTIAL));

            // It is on the next launch, which completes the migration.
            drop(first);
            let second = client(dir.path(), Some(store.clone()));
            second.current_credential().expect("credential");
            assert_eq!(second.credential_storage(), CredentialStorage::OsStore);
            assert_eq!(store.get(INSTALLATION).as_deref(), Some(CREDENTIAL));
            assert_no_credential_in_file(dir.path());
        }

        #[test]
        fn an_unreadable_store_means_registering_again_not_a_stuck_client() {
            let dir = tempfile::tempdir().expect("tempdir");
            let store = FakeStore::default();
            let first = client(dir.path(), Some(store.clone()));
            first
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");
            drop(first);

            store.set_failing(true);
            let second = client(dir.path(), Some(store.clone()));
            assert_eq!(second.current_credential().expect("no error"), None);
            assert!(matches!(
                second.credential_storage(),
                CredentialStorage::StateFileFallback { .. }
            ));
            // The new registration then lands in the file.
            second
                .adopt_registration(
                    "11111111-1111-4111-8111-111111111111".into(),
                    "smi_new".into(),
                )
                .expect("adopt");
            let saved = state::load(dir.path()).expect("load");
            assert_eq!(saved.credential.as_deref(), Some("smi_new"));
        }

        #[test]
        fn a_missing_store_entry_means_registering_again() {
            let dir = tempfile::tempdir().expect("tempdir");
            let store = FakeStore::default();
            let first = client(dir.path(), Some(store.clone()));
            first
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");
            drop(first);
            store.delete(INSTALLATION).expect("delete");

            let second = client(dir.path(), Some(store));
            assert_eq!(second.current_credential().expect("no error"), None);
            assert_eq!(second.credential_storage(), CredentialStorage::OsStore);
        }

        #[test]
        fn a_new_registration_goes_to_the_store_and_never_to_the_file() {
            let dir = tempfile::tempdir().expect("tempdir");
            let store = FakeStore::default();
            let client = client(dir.path(), Some(store.clone()));
            client
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");
            assert_eq!(store.get(INSTALLATION).as_deref(), Some(CREDENTIAL));
            assert_no_credential_in_file(dir.path());
            assert_eq!(client.installation_id().as_deref(), Some(INSTALLATION));
        }

        #[test]
        fn a_new_registration_falls_back_to_the_file() {
            let dir = tempfile::tempdir().expect("tempdir");
            let client = client(dir.path(), Some(FakeStore::failing()));
            client
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");
            assert!(file_text(dir.path()).contains(CREDENTIAL));
            assert!(matches!(
                client.credential_storage(),
                CredentialStorage::StateFileFallback { .. }
            ));
        }

        #[test]
        fn a_rejected_credential_is_removed_from_the_store() {
            let dir = tempfile::tempdir().expect("tempdir");
            let store = FakeStore::default();
            let client = client(dir.path(), Some(store.clone()));
            client
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");
            client.forget_registration("smi_older").expect("forget");
            assert_eq!(store.get(INSTALLATION).as_deref(), Some(CREDENTIAL));
            client.forget_registration(CREDENTIAL).expect("forget");
            assert_eq!(store.get(INSTALLATION), None);
            let saved = state::load(dir.path()).expect("load");
            assert_eq!(saved.installation_id, None);
            assert_eq!(saved.credential, None);
            assert_eq!(client.installation_id(), None);
        }

        /// Registering again for a changed target must not pile up entries,
        /// nor lose the old one before the new one is safe.
        #[test]
        fn a_new_registration_replaces_the_store_entry_of_the_old_one() {
            let dir = tempfile::tempdir().expect("tempdir");
            let store = FakeStore::default();
            let client = client(dir.path(), Some(store.clone()));
            client
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");
            client.defer_registration(None).expect("defer");
            client.register().expect_err("still deferred");
            assert_eq!(store.get(INSTALLATION).as_deref(), Some(CREDENTIAL));

            let second = "11111111-1111-4111-8111-111111111111";
            client
                .adopt_registration(second.into(), "smi_new".into())
                .expect("adopt");
            assert_eq!(store.get(INSTALLATION), None);
            assert_eq!(store.get(second).as_deref(), Some("smi_new"));
            assert!(!file_text(dir.path()).contains("smi_"));
        }

        /// The registration is in use even if it could not be written, so
        /// everything names the same installation.
        #[test]
        fn a_registration_that_cannot_be_saved_is_still_the_one_reported() {
            let dir = tempfile::tempdir().expect("tempdir");
            let client = client(dir.path(), None);
            let path = state::state_path(dir.path());
            std::fs::remove_file(&path).expect("remove");
            std::fs::create_dir(&path).expect("nothing can replace a directory");
            let result = client.adopt_registration(INSTALLATION.into(), CREDENTIAL.into());
            assert!(matches!(result, Err(SdkError::State(_))), "{result:?}");
            assert_eq!(
                client.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            assert_eq!(client.installation_id().as_deref(), Some(INSTALLATION));
        }

        /// A store that is slow enough for another thread to register.
        struct SlowStore {
            entries: FakeStore,
            meanwhile: std::sync::Arc<std::sync::OnceLock<std::sync::Arc<ShipmapClient>>>,
        }

        impl SecretStore for SlowStore {
            fn read(&self, id: &str) -> Result<Option<String>, crate::credential::StoreFailure> {
                let found = self.entries.read(id);
                if let Some(client) = self.meanwhile.get() {
                    client
                        .adopt_registration(
                            "11111111-1111-4111-8111-111111111111".into(),
                            "smi_new".into(),
                        )
                        .expect("adopt");
                }
                found
            }
            fn write(&self, id: &str, value: &str) -> Result<(), crate::credential::StoreFailure> {
                self.entries.write(id, value)
            }
            fn delete(&self, id: &str) -> Result<(), crate::credential::StoreFailure> {
                self.entries.delete(id)
            }
        }

        #[test]
        fn never_uses_the_old_targets_credential_for_the_new_target() {
            let dir = tempfile::tempdir().expect("tempdir");
            let entries = FakeStore::default();
            client(dir.path(), Some(entries.clone()))
                .adopt_registration(INSTALLATION.into(), CREDENTIAL.into())
                .expect("adopt");

            let mut other = config(dir.path());
            other.target.arch = "aarch64".into();
            let meanwhile = std::sync::Arc::default();
            let store = SlowStore {
                entries,
                meanwhile: std::sync::Arc::clone(&meanwhile),
            };
            let client = std::sync::Arc::new(
                ShipmapClient::initialize_with_store(other, Some(Box::new(store)))
                    .expect("initialize")
                    .0,
            );
            // No network in this test: a registration is refused locally.
            client.defer_registration(None).expect("defer");
            assert!(meanwhile.set(std::sync::Arc::clone(&client)).is_ok());
            let used = client.ensure_registered(Registration::ForThisTarget);
            assert_ne!(used.ok().as_deref(), Some(CREDENTIAL));
        }

        #[test]
        fn without_a_store_the_credential_stays_in_the_file() {
            let dir = tempfile::tempdir().expect("tempdir");
            write_file_credential(dir.path());
            let client = client(dir.path(), None);
            assert_eq!(client.credential_storage(), CredentialStorage::StateFile);
            assert_eq!(
                client.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            save_again(&client);
            assert!(file_text(dir.path()).contains(CREDENTIAL));
        }

        /// Migration against the real OS store, end to end through the
        /// client. Runs only with `SHIPMAP_TEST_OS_CREDENTIAL_STORE=1`.
        #[cfg(feature = "os-credential-store")]
        #[test]
        fn migrates_into_the_real_os_store() {
            use crate::credential::OsSecretStore;

            if std::env::var("SHIPMAP_TEST_OS_CREDENTIAL_STORE").as_deref() != Ok("1") {
                eprintln!("skipped: set SHIPMAP_TEST_OS_CREDENTIAL_STORE=1 to use the OS store");
                return;
            }
            struct Cleanup(OsSecretStore);
            impl Drop for Cleanup {
                fn drop(&mut self) {
                    let _ = self.0.delete(INSTALLATION);
                }
            }
            // A unique application ID keeps the entry apart from real ones.
            let application = format!("shipmap-sdk-test-{}", uuid::Uuid::new_v4());
            let cleanup = Cleanup(OsSecretStore::new(&application));
            let dir = tempfile::tempdir().expect("tempdir");
            write_file_credential(dir.path());
            let initialize = |data_dir: &Path| {
                let mut config = config(data_dir);
                config.application_id = application.clone();
                let store: Box<dyn SecretStore> = Box::new(OsSecretStore::new(&application));
                ShipmapClient::initialize_with_store(config, Some(store))
                    .expect("initialize")
                    .0
            };

            let first = initialize(dir.path());
            assert_eq!(
                first.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            assert_eq!(first.credential_storage(), CredentialStorage::OsStore);
            assert_no_credential_in_file(dir.path());
            assert_eq!(
                cleanup.0.read(INSTALLATION).expect("read").as_deref(),
                Some(CREDENTIAL)
            );
            drop(first);

            let second = initialize(dir.path());
            assert_eq!(
                second.current_credential().expect("credential").as_deref(),
                Some(CREDENTIAL)
            );
            second.forget_registration(CREDENTIAL).expect("forget");
            assert_eq!(cleanup.0.read(INSTALLATION).expect("read"), None);
        }
    }

    #[test]
    fn keeps_the_highest_version_ever_confirmed() {
        let mut state = SdkState {
            highest_installed_version: Some("3.0.0".into()),
            ..SdkState::default()
        };
        confirm_previous_launch(&mut state, &Version::new(2, 0, 0));
        assert_eq!(state.highest_installed_version.as_deref(), Some("3.0.0"));
    }
}
