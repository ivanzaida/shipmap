//! Local update context for tagging the application's own crash reports
//! (ADR 0011). Shipmap never receives crash data; this only exposes what the
//! SDK already knows locally.

use semver::Version;
use serde::Serialize;

use crate::state::{AttemptOutcome, SdkState};

/// What this installation runs and how it got there, for attaching as tags to
/// crash reports in a separate crash-reporting tool. Built without network
/// I/O. It never contains the installation credential.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateContext {
    /// Public application ID from the configuration.
    pub application_id: String,
    /// Installation ID, once the installation has registered.
    pub installation_id: Option<String>,
    /// Version of the running build.
    pub version: String,
    /// Channel requested in the configuration; `None` means the application's
    /// default channel.
    pub channel: Option<String>,
    /// Release the running version was installed from, when Shipmap installed
    /// it and the next launch confirmed it.
    pub release_id: Option<String>,
    /// Rollout that offered that release, when there was one.
    pub rollout_id: Option<String>,
}

impl UpdateContext {
    pub(crate) fn from_state(
        application_id: &str,
        channel: Option<&str>,
        version: &Version,
        state: &SdkState,
    ) -> Self {
        let installed_from = state.completed_attempts.iter().rev().find(|attempt| {
            attempt.outcome == AttemptOutcome::Succeeded
                && Version::parse(&attempt.target_version)
                    .map(|target| target.cmp_precedence(version) == std::cmp::Ordering::Equal)
                    .unwrap_or(false)
        });
        Self {
            application_id: application_id.to_owned(),
            installation_id: state.installation_id.clone(),
            version: version.to_string(),
            channel: channel.map(str::to_owned),
            release_id: installed_from.map(|attempt| attempt.release_id.clone()),
            rollout_id: installed_from.and_then(|attempt| attempt.rollout_id.clone()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::CompletedAttempt;

    fn attempt(version: &str, outcome: AttemptOutcome, rollout: Option<&str>) -> CompletedAttempt {
        CompletedAttempt {
            attempt_id: format!("attempt-{version}"),
            release_id: format!("release-{version}"),
            target_version: version.to_owned(),
            outcome,
            rollout_id: rollout.map(str::to_owned),
        }
    }

    fn version(v: &str) -> Version {
        Version::parse(v).expect("test version")
    }

    #[test]
    fn a_fresh_install_knows_only_its_configuration() {
        let context =
            UpdateContext::from_state("app", None, &version("1.0.0"), &SdkState::default());
        assert_eq!(
            context,
            UpdateContext {
                application_id: "app".into(),
                installation_id: None,
                version: "1.0.0".into(),
                channel: None,
                release_id: None,
                rollout_id: None,
            }
        );
    }

    #[test]
    fn names_the_release_and_rollout_that_installed_the_running_version() {
        let state = SdkState {
            installation_id: Some("inst".into()),
            credential: Some("smi_secret".into()),
            completed_attempts: vec![
                attempt("1.1.0", AttemptOutcome::Succeeded, Some("rollout-old")),
                attempt("1.2.0", AttemptOutcome::Failed, Some("rollout-failed")),
                attempt("1.2.0", AttemptOutcome::Succeeded, Some("rollout-1.2.0")),
            ],
            ..SdkState::default()
        };
        let context = UpdateContext::from_state("app", Some("beta"), &version("1.2.0"), &state);
        assert_eq!(context.installation_id.as_deref(), Some("inst"));
        assert_eq!(context.channel.as_deref(), Some("beta"));
        assert_eq!(context.release_id.as_deref(), Some("release-1.2.0"));
        assert_eq!(context.rollout_id.as_deref(), Some("rollout-1.2.0"));
    }

    #[test]
    fn ignores_failed_attempts_and_other_versions() {
        let state = SdkState {
            completed_attempts: vec![
                attempt("1.1.0", AttemptOutcome::Succeeded, Some("rollout-1.1.0")),
                attempt("1.2.0", AttemptOutcome::Failed, Some("rollout-1.2.0")),
            ],
            ..SdkState::default()
        };
        // Still on 1.0.0 (installed manually), 1.2.0 failed to install.
        let context = UpdateContext::from_state("app", None, &version("1.0.0"), &state);
        assert_eq!(context.release_id, None);
        assert_eq!(context.rollout_id, None);
    }

    #[test]
    fn serialized_context_never_contains_the_credential() {
        let state = SdkState {
            installation_id: Some("inst".into()),
            credential: Some("smi_secret_value".into()),
            ..SdkState::default()
        };
        let json = serde_json::to_string(&UpdateContext::from_state(
            "app",
            None,
            &version("1.0.0"),
            &state,
        ))
        .expect("serializes");
        assert!(!json.contains("smi_secret_value"));
        assert!(json.contains("\"installationId\":\"inst\""));
    }
}
