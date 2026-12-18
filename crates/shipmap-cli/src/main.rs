//! Shipmap command-line interface.
//!
//! A post-build release-operations client: it uploads artifacts that an
//! external pipeline already built and platform-signed, signs the release
//! manifest with the publisher's own key and drives rollouts. It never builds,
//! packages or modifies artifacts and never configures CI (ADR 0007).
//!
//! Exit codes: 0 success, 2 usage, 3 rejected by Shipmap (HTTP 4xx, or an
//! artifact rejected by verification), 4 server or network error (including
//! verification that did not finish in time), 5 local file or key error.

mod api;
mod artifacts;
mod error;
mod keys;
mod wait;

use api::{str_field, Api};
use artifacts::{digest_file, format_utc, parse_artifact_spec};
use clap::{Parser, Subcommand};
use error::CliError;
use keys::PublisherKey;
use serde_json::{json, Value};
use shipmap_updater::manifest::{
    canonical_manifest_bytes, ManifestArtifact, ManifestV1, MANIFEST_SCHEMA_V1,
};
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;
use wait::{wait_for_artifact, wait_for_release, WaitPolicy};

/// How long to wait for server-side artifact verification (ADR 0015).
#[derive(Debug, clap::Args)]
struct WaitArgs {
    /// Seconds to wait for Shipmap to verify uploaded artifacts.
    #[arg(long, default_value_t = 900, value_parser = clap::value_parser!(u64).range(1..=86_400))]
    verify_timeout: u64,
    /// Seconds between verification status checks.
    #[arg(long, default_value_t = 2, value_parser = clap::value_parser!(u64).range(1..=300))]
    poll_interval: u64,
}

impl WaitArgs {
    fn policy(&self) -> WaitPolicy {
        WaitPolicy {
            timeout: Duration::from_secs(self.verify_timeout),
            interval: Duration::from_secs(self.poll_interval),
        }
    }
}

/// Shipmap post-build release operations.
#[derive(Debug, Parser)]
#[command(name = "shipmap", version, about, arg_required_else_help = true)]
struct Cli {
    /// Shipmap server origin.
    #[arg(long, env = "SHIPMAP_ENDPOINT", global = true)]
    endpoint: Option<String>,
    /// CI API key (shm_...). Read from the environment; never printed.
    #[arg(long, env = "SHIPMAP_API_KEY", hide_env_values = true, global = true)]
    api_key: Option<String>,
    /// Allow plain HTTP to a loopback endpoint (local development only).
    #[arg(long, global = true)]
    allow_insecure_loopback: bool,
    /// Print machine-readable JSON.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Publisher signing keys (local only).
    #[command(subcommand)]
    Key(KeyCommand),
    /// Releases.
    #[command(subcommand)]
    Release(ReleaseCommand),
    /// Artifact handoff.
    #[command(subcommand)]
    Artifact(ArtifactCommand),
    /// Rollouts.
    #[command(subcommand)]
    Rollout(RolloutCommand),
}

#[derive(Debug, Subcommand)]
enum KeyCommand {
    /// Generate an Ed25519 signing key into a new file and print its public key.
    Generate {
        #[arg(long)]
        out: PathBuf,
    },
    /// Print the public key and key id of a signing key file.
    Show {
        #[arg(long)]
        key: PathBuf,
    },
}

#[derive(Debug, Subcommand)]
enum ReleaseCommand {
    /// Create a draft release.
    Create {
        #[arg(long)]
        app: String,
        #[arg(long)]
        version: String,
        #[arg(long, default_value = "")]
        notes: String,
    },
    /// Show a release.
    Show {
        #[arg(long)]
        release: String,
    },
    /// Sign the manifest for local artifact files and publish the draft.
    ///
    /// Digests are computed from the given files, never taken from the
    /// server, so the key only ever signs bytes the publisher holds. Waits
    /// first until no artifact of the release is still being verified.
    Publish {
        #[arg(long)]
        release: String,
        #[arg(long)]
        app: String,
        #[arg(long)]
        version: String,
        #[arg(long)]
        signing_key: PathBuf,
        /// `<platform>/<arch>/<packageType>=<file>`, once per target.
        #[arg(long = "artifact", required = true)]
        artifacts: Vec<String>,
        #[command(flatten)]
        wait: WaitArgs,
    },
    /// Globally revoke a published release.
    Revoke {
        #[arg(long)]
        release: String,
        #[arg(long)]
        reason: String,
    },
}

#[derive(Debug, Subcommand)]
enum ArtifactCommand {
    /// Upload a ready, platform-signed artifact, finalize it and wait until
    /// Shipmap has verified its size and SHA-256.
    Upload {
        #[arg(long)]
        release: String,
        #[arg(long)]
        platform: String,
        #[arg(long)]
        arch: String,
        #[arg(long = "type")]
        package_type: String,
        file: PathBuf,
        /// Return as soon as verification is requested (`release publish` waits for it).
        #[arg(long)]
        no_wait: bool,
        #[command(flatten)]
        wait: WaitArgs,
    },
}

#[derive(Debug, Subcommand)]
enum RolloutCommand {
    /// Start a rollout of a published release in a channel.
    Start {
        #[arg(long)]
        channel: String,
        #[arg(long)]
        release: String,
        /// Basis points, 0..=10000 (10000 completes immediately).
        #[arg(long)]
        percentage: u16,
    },
    /// Raise a running rollout's percentage.
    Advance {
        #[arg(long)]
        rollout: String,
        #[arg(long)]
        percentage: u16,
    },
    Pause {
        #[arg(long)]
        rollout: String,
    },
    Resume {
        #[arg(long)]
        rollout: String,
    },
    Cancel {
        #[arg(long)]
        rollout: String,
        #[arg(long)]
        reason: Option<String>,
    },
    /// Show a channel's baseline and active rollout.
    Status {
        #[arg(long)]
        channel: String,
    },
}

fn api(cli: &Cli) -> Result<Api, CliError> {
    let endpoint = cli
        .endpoint
        .as_deref()
        .ok_or_else(|| CliError::Usage("--endpoint or SHIPMAP_ENDPOINT is required".into()))?;
    let key = cli
        .api_key
        .clone()
        .ok_or_else(|| CliError::Usage("SHIPMAP_API_KEY is required".into()))?;
    Api::new(endpoint, key, cli.allow_insecure_loopback)
}

async fn run(cli: &Cli) -> Result<Value, CliError> {
    match &cli.command {
        Command::Key(KeyCommand::Generate { out }) => {
            let key = PublisherKey::generate()?;
            key.save_new(out)?;
            Ok(json!({ "publicKey": key.public_key(), "keyId": key.key_id(), "keyFile": out }))
        }
        Command::Key(KeyCommand::Show { key }) => {
            let key = PublisherKey::load(key)?;
            Ok(json!({ "publicKey": key.public_key(), "keyId": key.key_id() }))
        }
        Command::Release(ReleaseCommand::Create {
            app,
            version,
            notes,
        }) => {
            api(cli)?
                .post(
                    &format!("/v1/applications/{app}/releases"),
                    &json!({ "version": version, "notes": notes }),
                )
                .await
        }
        Command::Release(ReleaseCommand::Show { release }) => {
            api(cli)?.get(&format!("/v1/releases/{release}")).await
        }
        Command::Release(ReleaseCommand::Revoke { release, reason }) => {
            api(cli)?
                .post(
                    &format!("/v1/releases/{release}/revoke"),
                    &json!({ "reason": reason }),
                )
                .await
        }
        Command::Release(ReleaseCommand::Publish {
            release,
            app,
            version,
            signing_key,
            artifacts,
            wait,
        }) => {
            semver::Version::parse(version)
                .map_err(|_| CliError::Usage("--version must be SemVer".into()))?;
            let key = PublisherKey::load(signing_key)?;
            let mut entries = Vec::new();
            for spec in artifacts {
                let local = parse_artifact_spec(spec)?;
                let (size, sha256) = digest_file(&local.path)?;
                entries.push(ManifestArtifact {
                    platform: local.platform,
                    arch: local.arch,
                    package_type: local.package_type,
                    size,
                    sha256,
                });
            }
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let manifest = ManifestV1 {
                schema: MANIFEST_SCHEMA_V1.into(),
                application_id: app.clone(),
                release_id: release.clone(),
                version: version.clone(),
                issued_at: format_utc(now),
                artifacts: entries,
            };
            let bytes = canonical_manifest_bytes(&manifest)
                .map_err(|_| CliError::Usage("manifest values must be printable ASCII".into()))?;
            let body = json!({
                "manifest": base64_url(&bytes),
                "signature": key.sign(&bytes),
                "keyId": key.key_id(),
            });
            let api = api(cli)?;
            wait_for_release(&api, release, wait.policy()).await?;
            api.post(&format!("/v1/releases/{release}/publish"), &body)
                .await
        }
        Command::Artifact(ArtifactCommand::Upload {
            release,
            platform,
            arch,
            package_type,
            file,
            no_wait,
            wait,
        }) => {
            let api = api(cli)?;
            let (size, sha256) = digest_file(file)?;
            let prepared = api
                .post(
                    &format!("/v1/releases/{release}/artifacts/uploads"),
                    &json!({ "platform": platform, "arch": arch, "packageType": package_type, "size": size, "sha256": sha256 }),
                )
                .await?;
            let artifact_id = str_field(&prepared, "/artifact/id")?.to_owned();
            let url = str_field(&prepared, "/upload/url")?;
            let handle = tokio::fs::File::open(file).await?;
            let response = api
                .http()
                .put(url)
                .header(reqwest::header::CONTENT_LENGTH, size)
                .body(reqwest::Body::from(handle))
                .timeout(std::time::Duration::from_secs(60 * 60))
                .send()
                .await?;
            if !response.status().is_success() {
                return Err(CliError::Unavailable(format!(
                    "storage upload failed: HTTP {}",
                    response.status().as_u16()
                )));
            }
            let finalized = api
                .post(&format!("/v1/artifacts/{artifact_id}/finalize"), &json!({}))
                .await?;
            if *no_wait || str_field(&finalized, "/status")? == "finalized" {
                return Ok(finalized);
            }
            wait_for_artifact(&api, release, &artifact_id, wait.policy()).await
        }
        Command::Rollout(command) => {
            let api = api(cli)?;
            match command {
                RolloutCommand::Start {
                    channel,
                    release,
                    percentage,
                } => {
                    api.post(
                        &format!("/v1/channels/{channel}/rollouts"),
                        &json!({ "releaseId": release, "percentageBps": percentage }),
                    )
                    .await
                }
                RolloutCommand::Advance {
                    rollout,
                    percentage,
                } => {
                    api.post(
                        &format!("/v1/rollouts/{rollout}/advance"),
                        &json!({ "percentageBps": percentage }),
                    )
                    .await
                }
                RolloutCommand::Pause { rollout } => {
                    api.post(&format!("/v1/rollouts/{rollout}/pause"), &json!({}))
                        .await
                }
                RolloutCommand::Resume { rollout } => {
                    api.post(&format!("/v1/rollouts/{rollout}/resume"), &json!({}))
                        .await
                }
                RolloutCommand::Cancel { rollout, reason } => {
                    let body = reason
                        .as_ref()
                        .map_or_else(|| json!({}), |reason| json!({ "reason": reason }));
                    api.post(&format!("/v1/rollouts/{rollout}/cancel"), &body)
                        .await
                }
                RolloutCommand::Status { channel } => {
                    api.get(&format!("/v1/channels/{channel}/distribution"))
                        .await
                }
            }
        }
    }
}

fn base64_url(bytes: &[u8]) -> String {
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    URL_SAFE_NO_PAD.encode(bytes)
}

fn print_human(value: &Value) {
    match value {
        Value::Object(map) => {
            for (key, field) in map {
                match field {
                    Value::String(text) => println!("{key}: {text}"),
                    Value::Array(items) => println!("{key}: {} item(s)", items.len()),
                    other => println!("{key}: {other}"),
                }
            }
        }
        Value::Null => println!("ok"),
        other => println!("{other}"),
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(&cli).await {
        Ok(value) => {
            if cli.json {
                println!("{}", json!({ "ok": true, "result": value }));
            } else {
                print_human(&value);
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            if cli.json {
                println!("{}", error.to_json());
            }
            eprintln!("error: {error}");
            ExitCode::from(error.exit_code())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::Cli;
    use clap::CommandFactory;

    #[test]
    fn command_definition_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn generates_keys_that_load_back_and_never_overwrites() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("release.key");
        let key = super::PublisherKey::generate().expect("key");
        key.save_new(&path).expect("save");
        let loaded = super::PublisherKey::load(&path).expect("load");
        assert_eq!(loaded.public_key(), key.public_key());
        assert_eq!(loaded.key_id().len(), 32);
        assert!(super::PublisherKey::generate()
            .expect("key")
            .save_new(&path)
            .is_err());
    }
}
