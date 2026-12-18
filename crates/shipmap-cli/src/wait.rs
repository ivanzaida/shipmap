//! Bounded waiting for server-side artifact verification (ADR 0015).
//!
//! Finalize only requests verification; the Shipmap worker copies and hashes
//! the upload afterwards. The CLI polls the release until the artifacts it
//! cares about leave `verifying`, for at most a fixed time.

use crate::api::Api;
use crate::error::CliError;
use serde_json::Value;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy)]
pub struct WaitPolicy {
    pub timeout: Duration,
    pub interval: Duration,
}

/// What one poll says about an artifact the CLI asked to finalize.
#[derive(Debug, PartialEq)]
pub enum Verification {
    Finalized,
    Verifying,
}

/// Interprets an artifact's state; a rejected or reset artifact is an error
/// the server decided (exit code 3), with the rejection reason as its code.
pub fn verification_of(artifact: &Value) -> Result<Verification, CliError> {
    let field = |name: &str| artifact.get(name).and_then(Value::as_str).unwrap_or("");
    match field("status") {
        "finalized" => Ok(Verification::Finalized),
        "verifying" => Ok(Verification::Verifying),
        "rejected" => Err(CliError::Rejected {
            status: 422,
            code: match field("failureReason") {
                "" => "artifact_rejected".to_owned(),
                reason => reason.to_owned(),
            },
            message: "Shipmap rejected the uploaded artifact during verification".to_owned(),
        }),
        "pending" => Err(CliError::Rejected {
            status: 409,
            code: "artifact_pending".to_owned(),
            message: "the artifact was re-declared before verification finished".to_owned(),
        }),
        other => Err(CliError::Unavailable(format!(
            "unexpected artifact status {other:?}"
        ))),
    }
}

/// Artifacts of a release response that are still verifying.
pub fn verifying_count(release: &Value) -> usize {
    release
        .get("artifacts")
        .and_then(Value::as_array)
        .map_or(0, |artifacts| {
            artifacts
                .iter()
                .filter(|artifact| {
                    artifact.get("status").and_then(Value::as_str) == Some("verifying")
                })
                .count()
        })
}

fn find_artifact<'a>(release: &'a Value, artifact_id: &str) -> Option<&'a Value> {
    release
        .get("artifacts")?
        .as_array()?
        .iter()
        .find(|artifact| artifact.get("id").and_then(Value::as_str) == Some(artifact_id))
}

/// Polls `GET /v1/releases/{release}` until `check` returns a value, a
/// server decision fails it, or the policy's time runs out. Network and
/// server errors are retried until then.
async fn poll<T>(
    api: &Api,
    release: &str,
    policy: WaitPolicy,
    what: &str,
    mut check: impl FnMut(&Value) -> Result<Option<T>, CliError>,
) -> Result<T, CliError> {
    let deadline = Instant::now() + policy.timeout;
    loop {
        let last_error = match api.get(&format!("/v1/releases/{release}")).await {
            Ok(body) => {
                if let Some(done) = check(&body)? {
                    return Ok(done);
                }
                None
            }
            Err(error @ CliError::Unavailable(_)) => Some(error),
            Err(error) => return Err(error),
        };
        let now = Instant::now();
        if now >= deadline {
            return Err(last_error.unwrap_or_else(|| {
                CliError::Unavailable(format!(
                    "{what} did not finish within {} s; it continues on the server, run the command again to keep waiting",
                    policy.timeout.as_secs()
                ))
            }));
        }
        tokio::time::sleep(policy.interval.min(deadline - now)).await;
    }
}

/// Waits until one artifact is finalized and returns it.
pub async fn wait_for_artifact(
    api: &Api,
    release: &str,
    artifact_id: &str,
    policy: WaitPolicy,
) -> Result<Value, CliError> {
    poll(api, release, policy, "artifact verification", |body| {
        let artifact = find_artifact(body, artifact_id).ok_or_else(|| CliError::Rejected {
            status: 404,
            code: "not_found".to_owned(),
            message: "the artifact was deleted before verification finished".to_owned(),
        })?;
        Ok(match verification_of(artifact)? {
            Verification::Finalized => Some(artifact.clone()),
            Verification::Verifying => None,
        })
    })
    .await
}

/// Waits until no artifact of the release is verifying. Whether the rest
/// can be published is left to the server's publish checks.
pub async fn wait_for_release(
    api: &Api,
    release: &str,
    policy: WaitPolicy,
) -> Result<(), CliError> {
    poll(api, release, policy, "artifact verification", |body| {
        Ok((verifying_count(body) == 0).then_some(()))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_verification_states() {
        assert_eq!(
            verification_of(&json!({ "status": "finalized" })).expect("finalized"),
            Verification::Finalized
        );
        assert_eq!(
            verification_of(&json!({ "status": "verifying" })).expect("verifying"),
            Verification::Verifying
        );
        let rejected =
            verification_of(&json!({ "status": "rejected", "failureReason": "digest_mismatch" }))
                .expect_err("rejected");
        assert_eq!(rejected.exit_code(), 3);
        assert!(
            matches!(rejected, CliError::Rejected { ref code, .. } if code == "digest_mismatch")
        );
        assert_eq!(
            verification_of(&json!({ "status": "pending" }))
                .expect_err("pending")
                .exit_code(),
            3
        );
        assert_eq!(
            verification_of(&json!({ "status": "archived" }))
                .expect_err("unknown")
                .exit_code(),
            4
        );
    }

    #[test]
    fn counts_verifying_artifacts() {
        let release = json!({ "artifacts": [
            { "id": "a", "status": "finalized" },
            { "id": "b", "status": "verifying" },
            { "id": "c", "status": "rejected" },
        ]});
        assert_eq!(verifying_count(&release), 1);
        assert_eq!(verifying_count(&json!({})), 0);
        assert_eq!(
            find_artifact(&release, "c").and_then(|a| a.get("status")),
            Some(&json!("rejected"))
        );
        assert!(find_artifact(&release, "d").is_none());
    }
}
