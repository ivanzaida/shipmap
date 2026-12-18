//! Async Shipmap client: registration, update checks, authorization and
//! verified downloads. Construction never touches the network, so the host
//! application's startup never waits on Shipmap.

use crate::backoff::{registration_retry_delay, MAX_REGISTRATION_DEFERRAL};
use crate::config::ShipmapConfig;
use crate::context::UpdateContext;
use crate::error::SdkError;
use crate::state::{
    self, ActiveAttempt, AttemptOutcome, CompletedAttempt, PendingAttempt, QueuedReport, SdkState,
};
use crate::time::{format_utc, now_unix};
use semver::Version;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;
use shipmap_updater::{
    download_verified, verify_offer, UntrustedOffer, UpdateError, VerificationPolicy,
    VerifiedArtifact, VerifiedOffer,
};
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
    /// Snapshot served synchronously by `update_context`; it only changes at
    /// initialization and when the installation (re-)registers.
    context: RwLock<UpdateContext>,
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
    /// Performs no network I/O.
    pub fn initialize(config: ShipmapConfig) -> Result<(Self, LaunchReport), SdkError> {
        let base = validate_endpoint(&config.endpoint, config.allow_insecure_loopback)?;
        if config.trusted_keys.is_empty() {
            return Err(SdkError::InvalidConfig(
                "at least one trusted key is required".into(),
            ));
        }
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
                context: RwLock::new(context),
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
    /// Queued update reports are sent first, best effort.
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
            .ok_or_else(|| SdkError::Protocol("update check without status".into()))?;
        match status {
            "up_to_date" => Ok(UpdateCheck::UpToDate),
            "no_eligible_update" => Ok(UpdateCheck::NoEligibleUpdate),
            "unsupported_target" => Ok(UpdateCheck::UnsupportedTarget),
            "current_release_revoked" => Ok(UpdateCheck::CurrentReleaseRevoked),
            "update_available" => {
                let offer: OfferBody = serde_json::from_value(response)
                    .map_err(|e| SdkError::Protocol(e.to_string()))?;
                Ok(UpdateCheck::Available(self.verify(offer)?))
            }
            other => Err(SdkError::Protocol(format!("unknown status {other}"))),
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
        state.queue_report(QueuedReport {
            attempt_id: attempt.attempt_id.clone(),
            state: report_state.to_owned(),
            occurred_at: format_utc(now_unix()),
            app_version: self.config.current_version.to_string(),
            release_id: Some(attempt.release_id.clone()),
            rollout_id: attempt.rollout_id.clone(),
            error_code: error_code.map(str::to_owned),
        });
        state::save(&self.config.data_dir, &state)
    }

    /// Records the attempt before the installer starts, so the next launch can
    /// confirm success. Returns the attempt id.
    pub fn begin_install(&self, artifact: &VerifiedArtifact) -> Result<String, SdkError> {
        let active = {
            let state = self.lock_state();
            state
                .active_attempt
                .clone()
                .filter(|active| active.release_id == artifact.release_id())
        };
        let attempt = active.unwrap_or_else(|| ActiveAttempt {
            attempt_id: uuid::Uuid::new_v4().to_string(),
            release_id: artifact.release_id().to_owned(),
            rollout_id: None,
            target_version: artifact.version().to_string(),
        });
        self.queue(&attempt, "update.install.started", None)?;
        let mut state = self.lock_state();
        state.active_attempt = None;
        state.pending_attempt = Some(PendingAttempt {
            attempt_id: attempt.attempt_id.clone(),
            release_id: attempt.release_id.clone(),
            rollout_id: attempt.rollout_id.clone(),
            target_version: artifact.version().to_string(),
            started_at_unix: now_unix(),
        });
        state::save(&self.config.data_dir, &state)?;
        Ok(attempt.attempt_id)
    }

    fn verify(&self, offer: OfferBody) -> Result<UpdateOffer, SdkError> {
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
            },
        )?;
        Ok(UpdateOffer {
            verified,
            rollout_id: offer.rollout_id,
            current_release_revoked: offer.current_release_revoked,
        })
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
        if let Some(credential) = self.lock_state().credential.clone() {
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
        let registered: RegisterResponse = parse_response(response)?;
        let mut state = self.lock_state();
        state.installation_id = Some(registered.installation_id);
        state.credential = Some(registered.credential.clone());
        state.registration_retry_at_unix = None;
        state.registration_refusals = 0;
        state::save(&self.config.data_dir, &state)?;
        self.set_context_installation(state.installation_id.clone());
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
                let mut state = self.lock_state();
                state.credential = None;
                state.installation_id = None;
                state::save(&self.config.data_dir, &state)?;
                self.set_context_installation(None);
                continue;
            }
            return parse_response(response);
        }
        Err(SdkError::Protocol(
            "installation credential rejected twice".into(),
        ))
    }
}

fn parse_response<T: DeserializeOwned>(
    response: reqwest::blocking::Response,
) -> Result<T, SdkError> {
    let status = response.status();
    let bytes = response.bytes()?;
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
            state.queue_report(QueuedReport {
                attempt_id: pending.attempt_id.clone(),
                state: if reached {
                    "update.install.succeeded".into()
                } else {
                    "update.install.failed".into()
                },
                occurred_at: format_utc(now_unix()),
                app_version: current.to_string(),
                release_id: Some(pending.release_id.clone()),
                rollout_id: pending.rollout_id.clone(),
                error_code: if reached {
                    None
                } else {
                    Some("not_installed".into())
                },
            });
            state.push_completed(CompletedAttempt {
                attempt_id: pending.attempt_id.clone(),
                release_id: pending.release_id,
                target_version: pending.target_version.clone(),
                outcome,
                rollout_id: pending.rollout_id,
            });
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
