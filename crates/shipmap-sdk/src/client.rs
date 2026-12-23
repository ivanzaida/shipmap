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

/// A verified update offer. Only constructed after the manifest signature,
/// application, version and target were checked against pinned trust.
#[derive(Debug, Clone)]
pub struct UpdateOffer {
    verified: VerifiedOffer,
    rollout_id: Option<String>,
    current_release_revoked: bool,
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
    /// The running release was revoked; this offer is its recovery.
    pub fn current_release_revoked(&self) -> bool {
        self.current_release_revoked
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

pub struct ShipmapClient {
    config: ShipmapConfig,
    base: String,
    http: reqwest::blocking::Client,
    download_http: reqwest::blocking::Client,
    state: Mutex<SdkState>,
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

/// Bounded error code for a failed verification (never free text).
fn verification_error_code(error: &UpdateError) -> Option<&'static str> {
    match error {
        UpdateError::DigestMismatch => Some("digest_mismatch"),
        UpdateError::SizeMismatch => Some("size_mismatch"),
        UpdateError::TooLarge => Some("too_large"),
        UpdateError::UnsafeDirectory => Some("unsafe_directory"),
        UpdateError::HttpStatus(_) => Some("download_http_error"),
        UpdateError::Io(_) => Some("io_error"),
        // Transport errors are retried within the same attempt: not terminal.
        UpdateError::Http(_) => None,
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
        let mut state = state::load(&config.data_dir)?;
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
        state::save(&config.data_dir, &state)?;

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
    fn lock_state(&self) -> MutexGuard<'_, SdkState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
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
        let body = json!({
            "currentVersion": self.config.current_version.to_string(),
            "sdkVersion": crate::VERSION,
        });
        let response: serde_json::Value =
            self.authenticated_post("/v1/client/updates/check", &body)?;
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
            state::save(&self.config.data_dir, &state)?;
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
        let authorization: AuthorizeBody =
            self.authenticated_post("/v1/client/updates/authorize", &body)?;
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
                    state::save(&self.config.data_dir, &state)?;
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
            let _: serde_json::Value =
                self.authenticated_post("/v1/client/update-attempts", &body)?;
            let mut state = self.lock_state();
            let count = batch.len().min(state.report_queue.len());
            state.report_queue.drain(..count);
            state::save(&self.config.data_dir, &state)?;
            sent += count;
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
        state::save(&self.config.data_dir, &state)?;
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
        state::save(&self.config.data_dir, &state)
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
        let mut state = self.lock_state();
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
        state::save(&self.config.data_dir, &state)?;
        Ok(attempt.attempt_id)
    }

    fn verify(
        &self,
        offer: OfferBody,
        head: Option<&VerifiedHead>,
    ) -> Result<UpdateOffer, SdkError> {
        let manifest = base64_url_decode(&offer.manifest)
            .ok_or_else(|| SdkError::Protocol("manifest is not base64url".into()))?;
        let installed = {
            let state = self.lock_state();
            highest(
                &self.config.current_version,
                state.highest_installed_version.as_deref(),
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
            verified,
            rollout_id: offer.rollout_id,
            current_release_revoked: offer.current_release_revoked,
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
                        state::save(&self.config.data_dir, &state)?;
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
    fn adopt_registration(
        &self,
        installation_id: String,
        credential: String,
    ) -> Result<(), SdkError> {
        let in_store = self.credentials.put(&installation_id, &credential);
        let mut state = self.lock_state();
        state.installation_id = Some(installation_id);
        state.credential = Some(credential);
        state.credential_in_os_store = in_store;
        state.registration_retry_at_unix = None;
        state.registration_refusals = 0;
        state::save(&self.config.data_dir, &state)?;
        self.set_context_installation(state.installation_id.clone());
        Ok(())
    }

    /// Drops a credential the server rejected, including its OS store entry.
    fn forget_registration(&self) -> Result<(), SdkError> {
        let previous = {
            let mut state = self.lock_state();
            let previous = state.installation_id.take();
            state.credential = None;
            state.credential_in_os_store = false;
            state::save(&self.config.data_dir, &state)?;
            previous
        };
        self.set_context_installation(None);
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
        state::save(&self.config.data_dir, &state)?;
        Ok(delay)
    }

    fn ensure_registered(&self) -> Result<String, SdkError> {
        if let Some(credential) = self.current_credential()? {
            return Ok(credential);
        }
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
    /// re-registration.
    fn authenticated_post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<T, SdkError> {
        for attempt in 0..2 {
            let credential = self.ensure_registered()?;
            let response = self
                .http
                .post(format!("{}{path}", self.base))
                .bearer_auth(&credential)
                .json(body)
                .send()?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
                self.forget_registration()?;
                continue;
            }
            return parse_response(response, self.config.max_response_size);
        }
        Err(SdkError::Protocol(
            "installation credential rejected twice".into(),
        ))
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
    let bytes = read_capped(response, limit)?;
    if !status.is_success() {
        let code = serde_json::from_slice::<ErrorBody>(&bytes)
            .map(|error| error.code)
            .unwrap_or_else(|_| "unknown".into());
        return Err(SdkError::Http {
            status: status.as_u16(),
            code,
        });
    }
    serde_json::from_slice(&bytes).map_err(|e| SdkError::Protocol(e.to_string()))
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
            let state = client.lock_state();
            state::save(&client.config.data_dir, &state).expect("save");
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
            client.forget_registration().expect("forget");
            assert_eq!(store.get(INSTALLATION), None);
            let saved = state::load(dir.path()).expect("load");
            assert_eq!(saved.installation_id, None);
            assert_eq!(saved.credential, None);
            assert_eq!(client.installation_id(), None);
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
            second.forget_registration().expect("forget");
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
