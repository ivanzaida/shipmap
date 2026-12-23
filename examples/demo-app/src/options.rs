//! What a person can change while the app runs, kept in its data directory.

use crate::build_info;
use semver::Version;
use serde::{Deserialize, Serialize};
use shipmap_sdk::{EnrollmentToken, FreshnessPolicy, ShipmapConfig, TrustedKey};
use std::path::Path;

const FILE: &str = "options.json";

/// A valid Ed25519 public key that signed nothing here: the first test vector
/// of RFC 8032. Its private half is public, so it is trusted only in place of
/// the real key, to see every real release refused.
const STRANGERS_KEY: &str = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";

/// The size limit of the "too large" drill: smaller than any package.
const SMALL_LIMIT: u64 = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Freshness {
    Off,
    Monitor,
    Enforce,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    /// The channel asked for at registration; empty leaves it to the server.
    pub channel: String,
    pub freshness: Freshness,
    /// Tell Shipmap how downloads and installs went.
    pub report_attempts: bool,
    /// Keep the credential in the system's store instead of the state file.
    pub system_credential_store: bool,
    /// Look for updates in the background.
    pub auto_check: bool,
    /// Windows: install with no window of the installer at all.
    pub quiet_install: bool,
    /// Drill: trust a stranger's key instead of the publisher's.
    pub trust_stranger: bool,
    /// Drill: refuse packages over 64 KiB.
    pub small_limit: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            channel: "stable".into(),
            freshness: Freshness::Off,
            report_attempts: true,
            system_credential_store: true,
            auto_check: false,
            quiet_install: false,
            trust_stranger: false,
            small_limit: false,
        }
    }
}

impl Options {
    /// The saved options, or the defaults when there are none to read.
    pub fn load(data_dir: &Path) -> Self {
        std::fs::read(data_dir.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, data_dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(data_dir)?;
        std::fs::write(data_dir.join(FILE), serde_json::to_vec_pretty(self)?)
    }

    /// Whether the SDK client has to be made again to go from `self` to
    /// `next`: it takes its configuration once.
    pub fn needs_new_client(&self, next: &Self) -> bool {
        let same_for_the_sdk = Self {
            auto_check: next.auto_check,
            quiet_install: next.quiet_install,
            ..self.clone()
        };
        same_for_the_sdk != *next
    }

    /// The SDK's configuration for these options in this build, or why there
    /// is none.
    pub fn shipmap_config(&self, token: Option<EnrollmentToken>) -> Result<ShipmapConfig, String> {
        let endpoint = build_info::ENDPOINT.ok_or("Built without SHIPMAP_ENDPOINT.")?;
        let app_id = build_info::APP_ID.ok_or("Built without SHIPMAP_APP_ID.")?;
        let version = Version::parse(build_info::VERSION).map_err(|error| error.to_string())?;
        let release_key = if self.trust_stranger {
            TrustedKey::from_base64url(STRANGERS_KEY).map_err(|error| error.to_string())?
        } else {
            build_info::release_key()?
        };
        let mut config = ShipmapConfig::new(
            endpoint,
            app_id,
            version,
            build_info::target(),
            vec![release_key],
            build_info::data_dir(),
        );
        config.channel = Some(self.channel.clone()).filter(|channel| !channel.is_empty());
        config.enrollment_token = token;
        config.freshness = match self.freshness {
            Freshness::Off => FreshnessPolicy::Off,
            Freshness::Monitor => FreshnessPolicy::Monitor,
            Freshness::Enforce => FreshnessPolicy::Enforce,
        };
        config.freshness_keys.extend(build_info::freshness_key()?);
        config.report_update_attempts = self.report_attempts;
        config.use_os_credential_store = self.system_credential_store;
        if self.small_limit {
            config.max_artifact_size = SMALL_LIMIT;
        }
        // The SDK still refuses plain HTTP for anything but this computer.
        config.allow_insecure_loopback = endpoint.starts_with("http://");
        Ok(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_and_missing_fields_keep_the_defaults() {
        let options: Options =
            serde_json::from_str(r#"{"channel":"beta","later":1}"#).expect("options");
        assert_eq!(
            options,
            Options {
                channel: "beta".into(),
                ..Options::default()
            }
        );
    }

    #[test]
    fn only_what_the_sdk_reads_needs_a_new_client() {
        let now = Options::default();
        for next in [
            Options {
                auto_check: true,
                ..now.clone()
            },
            Options {
                quiet_install: true,
                ..now.clone()
            },
        ] {
            assert!(!now.needs_new_client(&next));
        }
        for next in [
            Options {
                channel: "beta".into(),
                ..now.clone()
            },
            Options {
                freshness: Freshness::Enforce,
                ..now.clone()
            },
            Options {
                report_attempts: false,
                ..now.clone()
            },
            Options {
                trust_stranger: true,
                ..now.clone()
            },
        ] {
            assert!(now.needs_new_client(&next));
        }
    }

    #[test]
    fn the_strangers_key_is_a_valid_key() {
        assert!(TrustedKey::from_base64url(STRANGERS_KEY).is_ok());
    }
}
