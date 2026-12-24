use crate::freshness::FreshnessPolicy;
use semver::Version;
use shipmap_updater::{Target, TrustedKey};
use std::fmt;
use std::path::PathBuf;
use std::time::Duration;

/// Enrollment token (`sme_…`, ADR 0016) that registers the installation
/// straight into a private channel. It is a secret: `Debug` never prints it
/// and it is sent only with the registration request.
#[derive(Clone, PartialEq, Eq)]
pub struct EnrollmentToken(String);

impl EnrollmentToken {
    pub fn new(token: impl Into<String>) -> Self {
        Self(token.into())
    }

    pub(crate) fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for EnrollmentToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EnrollmentToken(<redacted>)")
    }
}

impl From<String> for EnrollmentToken {
    fn from(token: String) -> Self {
        Self(token)
    }
}

impl From<&str> for EnrollmentToken {
    fn from(token: &str) -> Self {
        Self(token.to_owned())
    }
}

/// Configuration supplied by the host application at startup.
#[derive(Debug, Clone)]
pub struct ShipmapConfig {
    /// Shipmap server origin, e.g. `https://updates.example.com`.
    pub endpoint: String,
    /// Public application identifier (safe to embed; not a secret).
    pub application_id: String,
    /// Version of the running build.
    pub current_version: Version,
    /// Platform target this build installs as. The server picks artifacts by
    /// the target the installation registered with, so a build with another
    /// one in the same `data_dir` registers again and gets a new installation
    /// ID. Builds used side by side need a `data_dir` each.
    pub target: Target,
    /// Ed25519 public keys pinned in the application (ADR 0004).
    pub trusted_keys: Vec<TrustedKey>,
    /// App-scoped directory for SDK state and downloads.
    pub data_dir: PathBuf,
    /// Public channel to join at registration; `None` uses the default (or
    /// the enrollment token's channel). Set it to the channel the build is
    /// meant for rather than leaving the choice to the server (ADR 0021).
    /// With a [`FreshnessPolicy`] other than `Off` it is required, and every
    /// signed channel head must name it, so a compromised server cannot
    /// offer another channel's release to an enforcing build.
    pub channel: Option<String>,
    /// What to do with the channel's signed head (ADR 0021). Decided by the
    /// application build, never by the server. Defaults to `Off`.
    pub freshness: FreshnessPolicy,
    /// Ed25519 public keys of the publisher's `freshness` role, pinned in the
    /// application. Only they verify channel heads; they never verify
    /// manifests, and no key may be in both this list and `trusted_keys`.
    pub freshness_keys: Vec<TrustedKey>,
    /// Enrollment token for a private channel, used only at registration.
    /// That can happen again (see `target`), so keep setting it where you
    /// can: a build for another target without it gets
    /// [`SdkError::InvalidConfig`](crate::SdkError::InvalidConfig) from an
    /// update check instead of leaving the private channel.
    pub enrollment_token: Option<EnrollmentToken>,
    /// Allow plain HTTP for `localhost`/loopback endpoints (development only).
    pub allow_insecure_loopback: bool,
    pub connect_timeout: Duration,
    /// Timeout for API calls (registration, check, authorize).
    pub request_timeout: Duration,
    /// Timeout for a whole artifact download.
    pub download_timeout: Duration,
    /// Largest artifact the SDK will download, whatever the manifest says.
    pub max_artifact_size: u64,
    /// Largest API response body the SDK reads (registration, update check,
    /// authorization, reports). Shipmap's answers are small JSON; a server
    /// that sends more is refused instead of being buffered (ADR 0021).
    pub max_response_size: u64,
    /// Report built-in update lifecycle states (download, verification,
    /// install) to Shipmap. Set to `false` to honor a user opt-out; nothing
    /// else is ever reported (ADR 0006).
    pub report_update_attempts: bool,
    /// Keep the installation credential in the OS credential store (Windows
    /// Credential Manager, macOS Keychain, Linux Secret Service) instead of
    /// the state file; failures fall back to the file (ADR 0017). Defaults
    /// to `true` when the `os-credential-store` feature is enabled.
    #[cfg(feature = "os-credential-store")]
    pub use_os_credential_store: bool,
}

impl ShipmapConfig {
    pub fn new(
        endpoint: impl Into<String>,
        application_id: impl Into<String>,
        current_version: Version,
        target: Target,
        trusted_keys: Vec<TrustedKey>,
        data_dir: impl Into<PathBuf>,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            application_id: application_id.into(),
            current_version,
            target,
            trusted_keys,
            data_dir: data_dir.into(),
            channel: None,
            freshness: FreshnessPolicy::Off,
            freshness_keys: Vec::new(),
            enrollment_token: None,
            allow_insecure_loopback: false,
            connect_timeout: Duration::from_secs(5),
            request_timeout: Duration::from_secs(15),
            download_timeout: Duration::from_secs(30 * 60),
            max_artifact_size: 4 * 1024 * 1024 * 1024,
            max_response_size: 1024 * 1024,
            report_update_attempts: true,
            #[cfg(feature = "os-credential-store")]
            use_os_credential_store: true,
        }
    }
}
