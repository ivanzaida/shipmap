//! Client half of the end-to-end test (`apps/api/src/m4.e2e.test.ts`).
//!
//! Runs one launch of a pretend application against a real Shipmap server:
//! checks for an update, downloads and verifies it, "installs" it by copying
//! the verified file, and prints a JSON line describing what happened. A
//! second launch with the new version confirms the update.
//!
//! Environment: SHIPMAP_ENDPOINT, SHIPMAP_APP_ID, SHIPMAP_PUBLIC_KEY,
//! SHIPMAP_DATA_DIR, SHIPMAP_CURRENT_VERSION, SHIPMAP_CHANNEL (optional),
//! SHIPMAP_ENROLLMENT_TOKEN (optional, ADR 0016). Freshness (ADR 0021):
//! SHIPMAP_E2E_CHANNEL (pinned channel; overrides SHIPMAP_CHANNEL),
//! SHIPMAP_E2E_FRESHNESS (`off`, `monitor` or `enforce`; default `off`) and
//! SHIPMAP_E2E_FRESHNESS_KEY (base64url freshness public key). A check the
//! policy refuses prints `{"result":"metadata_stale","reason":"<code>"}`.

use semver::Version;
use serde_json::json;
use shipmap_sdk::{
    FreshnessPolicy, FreshnessResult, LaunchReport, ShipmapClient, ShipmapConfig, Target,
    TrustedKey, UpdateCheck,
};
use std::path::PathBuf;

fn env(name: &str) -> Result<String, String> {
    std::env::var(name).map_err(|_| format!("{name} is not set"))
}

fn main() {
    let outcome = run();
    let line = match outcome {
        Ok(value) => value,
        Err(error) => json!({ "result": "error", "error": error }),
    };
    println!("{line}");
}

fn run() -> Result<serde_json::Value, String> {
    let data_dir = PathBuf::from(env("SHIPMAP_DATA_DIR")?);
    let current = Version::parse(&env("SHIPMAP_CURRENT_VERSION")?).map_err(|e| e.to_string())?;
    let key = TrustedKey::from_base64url(&env("SHIPMAP_PUBLIC_KEY")?).map_err(|e| e.to_string())?;
    let mut config = ShipmapConfig::new(
        env("SHIPMAP_ENDPOINT")?,
        env("SHIPMAP_APP_ID")?,
        current,
        Target {
            platform: "windows".into(),
            arch: "x86_64".into(),
            package_type: "msi".into(),
        },
        vec![key],
        &data_dir,
    );
    config.allow_insecure_loopback = true;
    config.channel = std::env::var("SHIPMAP_E2E_CHANNEL")
        .or_else(|_| std::env::var("SHIPMAP_CHANNEL"))
        .ok();
    config.freshness = match std::env::var("SHIPMAP_E2E_FRESHNESS").as_deref() {
        Err(_) | Ok("off") => FreshnessPolicy::Off,
        Ok("monitor") => FreshnessPolicy::Monitor,
        Ok("enforce") => FreshnessPolicy::Enforce,
        Ok(other) => return Err(format!("unknown SHIPMAP_E2E_FRESHNESS {other}")),
    };
    if let Ok(key) = std::env::var("SHIPMAP_E2E_FRESHNESS_KEY") {
        config
            .freshness_keys
            .push(TrustedKey::from_base64url(&key).map_err(|e| e.to_string())?);
    }
    config.enrollment_token = std::env::var("SHIPMAP_ENROLLMENT_TOKEN")
        .ok()
        .map(Into::into);

    let (client, report) = ShipmapClient::initialize(config).map_err(|e| e.to_string())?;
    let launch = match &report {
        LaunchReport::NoPendingUpdate => json!({ "kind": "none" }),
        LaunchReport::UpdateSucceeded {
            attempt_id,
            version,
        } => {
            json!({ "kind": "succeeded", "attemptId": attempt_id, "version": version })
        }
        LaunchReport::UpdateFailed {
            attempt_id,
            target_version,
        } => {
            json!({ "kind": "failed", "attemptId": attempt_id, "targetVersion": target_version })
        }
    };

    let check = client.check_for_update().map_err(|e| e.to_string())?;
    let freshness = match client.freshness_status().last_result {
        FreshnessResult::NotChecked => json!({ "kind": "not_checked" }),
        FreshnessResult::NotPresent => json!({ "kind": "not_present" }),
        FreshnessResult::Verified {
            sequence,
            expires_at_unix,
        } => json!({ "kind": "verified", "sequence": sequence, "expiresAtUnix": expires_at_unix }),
        FreshnessResult::Failed(reason) => json!({ "kind": "failed", "reason": reason.code() }),
    };
    let UpdateCheck::Available(offer) = check else {
        let status = match check {
            UpdateCheck::UpToDate => "up_to_date",
            UpdateCheck::NoEligibleUpdate => "no_eligible_update",
            UpdateCheck::UnsupportedTarget => "unsupported_target",
            UpdateCheck::CurrentReleaseRevoked => "current_release_revoked",
            UpdateCheck::MetadataStale { reason } => {
                return Ok(json!({
                    "result": "metadata_stale",
                    "reason": reason.code(),
                    "freshness": freshness,
                    "launch": launch
                }));
            }
            UpdateCheck::Available(_) => "update_available",
        };
        return Ok(json!({
            "result": "no_update",
            "status": status,
            "freshness": freshness,
            "launch": launch
        }));
    };
    let version = offer.version().to_string();
    let notes = offer.notes().map(str::to_owned);
    let downloads = data_dir.join("downloads");
    std::fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let artifact = match client.download(&offer, &downloads) {
        Ok(artifact) => artifact,
        Err(error) => {
            let installed = data_dir.join("installed.bin").exists();
            return Ok(json!({
                "result": "rejected",
                "version": version,
                "error": error.to_string(),
                "installerReceivedBytes": installed,
                "launch": launch
            }));
        }
    };
    artifact.reverify().map_err(|e| e.to_string())?;
    let attempt = client.begin_install(&artifact).map_err(|e| e.to_string())?;
    // Stand-in for the platform installer: it only ever sees verified bytes.
    std::fs::copy(artifact.path(), data_dir.join("installed.bin")).map_err(|e| e.to_string())?;
    Ok(json!({
        "result": "installed",
        "version": version,
        "notes": notes,
        "attemptId": attempt,
        "freshness": freshness,
        "launch": launch
    }))
}
