//! Shipmap command-line interface.
//!
//! A post-build release-operations client: it uploads artifacts that an
//! external pipeline already built and platform-signed, signs the release
//! manifest with the publisher's own key and drives rollouts. It never builds,
//! packages or modifies artifacts and never configures CI (ADR 0007).
//!
//! Channel heads (ADR 0021) are signed here too, with the publisher's
//! `freshness` key, from manifests the CLI verified itself.
//!
//! Exit codes: 0 success, 2 usage, 3 rejected by Shipmap (HTTP 4xx, or an
//! artifact rejected by verification) or refused locally because a server
//! answer cannot be trusted (including a head older than the signer state
//! records), 4
//! server or network error (including verification that did not finish in
//! time), 5 local file or key error.

mod api;
mod artifacts;
mod error;
mod head;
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
use shipmap_updater::TrustedKey;
use std::path::{Path, PathBuf};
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
    /// Signed channel heads (ADR 0021), signed with a freshness key.
    #[command(subcommand)]
    Head(HeadCommand),
}

/// Keys and validity for signing a channel head.
#[derive(Debug, clap::Args)]
struct HeadSigningArgs {
    #[arg(long)]
    app: String,
    /// Channel slug.
    #[arg(long)]
    channel: String,
    /// Freshness signing key file (registered with purpose `freshness`).
    #[arg(long)]
    key: PathBuf,
    /// A second freshness key to sign with while rotating keys.
    #[arg(long)]
    also_key: Option<PathBuf>,
    /// Base64url public key of a release key that signed listed manifests.
    #[arg(long = "release-key", required = true)]
    release_keys: Vec<String>,
    /// Validity of the new head: 2 to 90 days (e.g. 14d, 36h).
    #[arg(long, default_value = head::DEFAULT_VALIDITY)]
    expires_in: String,
    /// How often your job refreshes the head; warns when more than half the validity.
    #[arg(long)]
    refresh_interval: Option<String>,
    /// Signer state file: the last head this signer stored per channel, so
    /// the server cannot make it sign on from an older one. Created on first
    /// use; share it between every job that signs heads.
    #[arg(long, env = "SHIPMAP_HEAD_STATE")]
    state: PathBuf,
    /// Sign on from the server's current head although it has expired and the
    /// signer state has no record of the channel (after checking it is the
    /// latest head you signed).
    #[arg(long)]
    accept_current_head: bool,
}

#[derive(Debug, Subcommand)]
enum HeadCommand {
    /// Show the channel's current head and whether it lists what the server permits.
    Show {
        #[arg(long)]
        app: String,
        #[arg(long)]
        channel: String,
    },
    /// Sign a head listing every release the channel permits now (review
    /// the list it prints). Each manifest is fetched and verified with a
    /// --release-key first; the sequence follows the current head verified
    /// with your freshness key.
    Sign {
        #[command(flatten)]
        args: HeadSigningArgs,
        /// Use this sequence instead of current + 1 (e.g. after losing the
        /// freshness key that signed the current head, or after an
        /// administrator reset the channel's sequence). Skips the signer
        /// state check.
        #[arg(long)]
        sequence: Option<u64>,
        /// The channel has no head yet and this is meant to be its first.
        #[arg(long)]
        first_head: bool,
    },
    /// Cron-safe re-signing: keeps the previous head's releases and drops
    /// those no longer permitted. Adds nothing unless asked with --add.
    Refresh {
        #[command(flatten)]
        args: HeadSigningArgs,
        /// Release ID to add (for example after promoting it to the channel);
        /// repeat for several.
        #[arg(long = "add")]
        add: Vec<String>,
        /// Add every release the server permits in the channel (after
        /// reviewing the list).
        #[arg(long)]
        allow_changes: bool,
    },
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

// Parsed once at startup; boxing the publish options would buy nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Debug, Subcommand)]
enum ReleaseCommand {
    /// Create a draft release.
    Create {
        #[arg(long)]
        app: String,
        #[arg(long)]
        version: String,
        /// What changed, usually Markdown. Applications can show it with the
        /// update; it is fixed once the release is published.
        #[arg(long, default_value = "")]
        notes: String,
        /// Read the notes from a UTF-8 file, e.g. CHANGES.md.
        #[arg(long, conflicts_with = "notes")]
        notes_file: Option<PathBuf>,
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
        /// After publishing, promote the release to --channel and sign that
        /// channel's head with --freshness-key (ADR 0021).
        #[arg(long, requires_all = ["channel", "freshness_key", "head_state"])]
        sign_head: bool,
        /// Signer state file for --sign-head (see `head sign --state`).
        #[arg(long, env = "SHIPMAP_HEAD_STATE")]
        head_state: Option<PathBuf>,
        /// For --sign-head: the channel has no head yet; sign its first,
        /// listing only the release just published.
        #[arg(long)]
        first_head: bool,
        /// For --sign-head: see `head sign --accept-current-head`.
        #[arg(long)]
        accept_current_head: bool,
        /// Channel slug for --sign-head.
        #[arg(long)]
        channel: Option<String>,
        /// Freshness signing key file for --sign-head.
        #[arg(long)]
        freshness_key: Option<PathBuf>,
        /// Base64url public keys of other release keys that signed releases
        /// still listed in the head.
        #[arg(long = "release-public-key")]
        release_public_keys: Vec<String>,
        /// Validity of the signed head.
        #[arg(long, default_value = head::DEFAULT_VALIDITY)]
        head_expires_in: String,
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
            notes_file,
        }) => {
            let notes = release_notes(notes, notes_file.as_deref())?;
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
            sign_head,
            head_state,
            first_head,
            accept_current_head,
            channel,
            freshness_key,
            release_public_keys,
            head_expires_in,
        }) => {
            semver::Version::parse(version)
                .map_err(|_| CliError::Usage("--version must be SemVer".into()))?;
            let key = PublisherKey::load(signing_key)?;
            // Check the head options before anything is published.
            let head_signing = match (sign_head, channel, freshness_key, head_state) {
                (true, Some(channel), Some(freshness_key), Some(head_state)) => {
                    let validity = head::parse_duration(head_expires_in)?;
                    head::check_validity(validity, None)?;
                    let mut keys = vec![TrustedKey::from_base64url(&key.public_key())
                        .map_err(|_| CliError::Local("invalid release key".into()))?];
                    keys.extend(head::release_keys(release_public_keys)?);
                    let signers = head::Signers {
                        keys: vec![PublisherKey::load(freshness_key)?],
                    };
                    let state = head::SignerState::load(head_state)?;
                    Some((channel, validity, keys, signers, state))
                }
                _ => None,
            };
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
            let published = api
                .post(&format!("/v1/releases/{release}/publish"), &body)
                .await?;
            let Some((channel, validity, release_keys, signers, mut state)) = head_signing else {
                return Ok(published);
            };
            let signed = publish_head(
                &api,
                PublishHead {
                    app,
                    channel,
                    release,
                    validity,
                    release_keys: &release_keys,
                    signers: &signers,
                    first_head: *first_head,
                    accept_current_head: *accept_current_head,
                },
                &mut state,
            )
            .await?;
            Ok(json!({ "release": published, "head": signed }))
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
        Command::Head(HeadCommand::Show { app, channel }) => {
            api(cli)?
                .get(&format!("/v1/applications/{app}/channels/{channel}/head"))
                .await
        }
        Command::Head(HeadCommand::Sign {
            args,
            sequence,
            first_head,
        }) => head_sign(&api(cli)?, args, *sequence, *first_head).await,
        Command::Head(HeadCommand::Refresh {
            args,
            add,
            allow_changes,
        }) => {
            let additions = if *allow_changes {
                head::Additions::All
            } else {
                head::Additions::Only(add)
            };
            head_refresh(&api(cli)?, args, additions).await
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

struct HeadJob {
    validity: u64,
    signers: head::Signers,
    release_keys: Vec<TrustedKey>,
    state: head::SignerState,
}

fn head_job(args: &HeadSigningArgs) -> Result<HeadJob, CliError> {
    let validity = head::parse_duration(&args.expires_in)?;
    let refresh = args
        .refresh_interval
        .as_deref()
        .map(head::parse_duration)
        .transpose()?;
    if let Some(warning) = head::check_validity(validity, refresh)? {
        eprintln!("{warning}");
    }
    let mut keys = vec![PublisherKey::load(&args.key)?];
    if let Some(also) = &args.also_key {
        keys.push(PublisherKey::load(also)?);
    }
    if keys.len() == 2 && keys[0].key_id() == keys[1].key_id() {
        return Err(CliError::Usage("--also-key must be a different key".into()));
    }
    Ok(HeadJob {
        validity,
        signers: head::Signers { keys },
        release_keys: head::release_keys(&args.release_keys)?,
        state: head::SignerState::load(&args.state)?,
    })
}

/// The server's current head, checked against the signer state; refuses a
/// channel without a head unless this is meant to be its first.
async fn trusted_current(
    api: &Api,
    app: &str,
    channel: &str,
    signers: &head::Signers,
    state: &head::SignerState,
    accept_current_head: bool,
    first_head: bool,
) -> Result<(Value, Option<head::CurrentHead>), CliError> {
    let (status, current) = head::current_head(api, app, channel, signers).await?;
    head::check_current(
        state.get(app, channel),
        current.as_ref(),
        head::now(),
        accept_current_head,
    )?;
    match (&current, first_head) {
        (None, false) => Err(CliError::Refused(
            "the channel has no head yet; pass --first-head to sign its first one".into(),
        )),
        (Some(current), true) => Err(CliError::Refused(format!(
            "--first-head, but the channel already has head #{}",
            current.head.sequence
        ))),
        _ => Ok((status, current)),
    }
}

async fn head_sign(
    api: &Api,
    args: &HeadSigningArgs,
    sequence: Option<u64>,
    first_head: bool,
) -> Result<Value, CliError> {
    let mut job = head_job(args)?;
    let current = match sequence {
        // An explicit sequence is a deliberate recovery: an unverifiable or
        // missing current head is replaced and the signer state not checked.
        Some(_) => {
            eprintln!("warning: --sequence skips the signer state check");
            match head::current_head(api, &args.app, &args.channel, &job.signers).await {
                Ok((_, current)) => current,
                Err(CliError::Refused(_)) => None,
                Err(error) => return Err(error),
            }
        }
        None => {
            trusted_current(
                api,
                &args.app,
                &args.channel,
                &job.signers,
                &job.state,
                args.accept_current_head,
                first_head,
            )
            .await?
            .1
        }
    };
    let draft = head::draft(api, &args.app, &args.channel).await?;
    if let Some(previous) = &current {
        let plan = head::plan_refresh(&previous.head, &draft, head::Additions::All);
        eprintln!("{}", head::describe_plan(&plan));
    }
    let mut releases = Vec::new();
    for listed in &draft.releases {
        releases.push(head::verified_release(api, &args.app, &job.release_keys, listed).await?);
    }
    head::sign_and_put(
        api,
        &job.signers,
        &mut job.state,
        head::Signing {
            app: &args.app,
            channel: &args.channel,
            sequence: head::next_sequence(current.as_ref().map(|c| &c.head), sequence),
            validity: job.validity,
            releases,
        },
    )
    .await
}

async fn head_refresh(
    api: &Api,
    args: &HeadSigningArgs,
    additions: head::Additions<'_>,
) -> Result<Value, CliError> {
    let mut job = head_job(args)?;
    let (_, current) = head::current_head(api, &args.app, &args.channel, &job.signers).await?;
    head::check_current(
        job.state.get(&args.app, &args.channel),
        current.as_ref(),
        head::now(),
        args.accept_current_head,
    )?;
    let previous = current.ok_or_else(|| {
        CliError::Refused(
            "the channel has no head yet; sign the first one with `shipmap head sign --first-head`"
                .into(),
        )
    })?;
    let draft = head::draft(api, &args.app, &args.channel).await?;
    let plan = head::plan_refresh(&previous.head, &draft, additions);
    eprintln!("{}", head::describe_plan(&plan));
    if !plan.unavailable.is_empty() {
        return Err(CliError::Refused(format!(
            "the server does not permit {} in this channel",
            plan.unavailable.join(", ")
        )));
    }
    let mut releases = plan.kept.clone();
    for listed in &plan.added {
        releases.push(head::verified_release(api, &args.app, &job.release_keys, listed).await?);
    }
    head::sign_and_put(
        api,
        &job.signers,
        &mut job.state,
        head::Signing {
            app: &args.app,
            channel: &args.channel,
            sequence: head::next_sequence(Some(&previous.head), None),
            validity: job.validity,
            releases,
        },
    )
    .await
}

struct PublishHead<'a> {
    app: &'a str,
    channel: &'a str,
    release: &'a str,
    validity: u64,
    release_keys: &'a [TrustedKey],
    signers: &'a head::Signers,
    first_head: bool,
    accept_current_head: bool,
}

/// `release publish --sign-head`: promote the new release to the channel and
/// sign a head that adds it (and nothing else) to the previous one, or, for
/// the channel's first head, lists only it.
async fn publish_head(
    api: &Api,
    job: PublishHead<'_>,
    state: &mut head::SignerState,
) -> Result<Value, CliError> {
    let (status, current) = trusted_current(
        api,
        job.app,
        job.channel,
        job.signers,
        state,
        job.accept_current_head,
        job.first_head,
    )
    .await?;
    let channel_id = str_field(&status, "/channelId")?.to_owned();
    api.post(
        &format!("/v1/channels/{channel_id}/releases"),
        &json!({ "releaseId": job.release }),
    )
    .await?;
    let draft = head::draft(api, job.app, job.channel).await?;
    let wanted = [job.release.to_owned()];
    let releases = match &current {
        Some(previous) => {
            let plan = head::plan_refresh(&previous.head, &draft, head::Additions::Only(&wanted));
            eprintln!("{}", head::describe_plan(&plan));
            if !plan.unavailable.is_empty() {
                return Err(CliError::Refused(
                    "the server's draft does not list the release just published".into(),
                ));
            }
            let mut releases = plan.kept.clone();
            for listed in &plan.added {
                releases
                    .push(head::verified_release(api, job.app, job.release_keys, listed).await?);
            }
            releases
        }
        None => {
            let listed = draft
                .releases
                .iter()
                .find(|listed| listed.release_id == job.release)
                .ok_or_else(|| {
                    CliError::Refused(
                        "the server's draft does not list the release just published".into(),
                    )
                })?;
            vec![head::verified_release(api, job.app, job.release_keys, listed).await?]
        }
    };
    head::sign_and_put(
        api,
        job.signers,
        state,
        head::Signing {
            app: job.app,
            channel: job.channel,
            sequence: head::next_sequence(current.as_ref().map(|c| &c.head), None),
            validity: job.validity,
            releases,
        },
    )
    .await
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

/// The notes given as text, or those in `file` without a byte order mark.
fn release_notes(text: &str, file: Option<&Path>) -> Result<String, CliError> {
    let Some(path) = file else {
        return Ok(text.to_owned());
    };
    let notes = std::fs::read_to_string(path).map_err(|e| {
        CliError::Local(format!("cannot read release notes {}: {e}", path.display()))
    })?;
    Ok(notes.strip_prefix('\u{feff}').unwrap_or(&notes).to_owned())
}

#[cfg(test)]
mod tests {
    use super::Cli;
    use clap::{CommandFactory, Parser};

    #[test]
    fn command_definition_is_valid() {
        Cli::command().debug_assert();
    }

    #[test]
    fn release_notes_come_from_the_text_or_a_file_but_not_both() {
        let create = |extra: &[&str]| {
            let mut args = vec![
                "shipmap",
                "release",
                "create",
                "--app",
                "a",
                "--version",
                "1.0.0",
            ];
            args.extend(extra);
            Cli::try_parse_from(args)
        };
        assert!(create(&[]).is_ok());
        assert!(create(&["--notes", "x"]).is_ok());
        assert!(create(&["--notes-file", "CHANGES.md"]).is_ok());
        assert!(create(&["--notes", "x", "--notes-file", "CHANGES.md"]).is_err());

        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("CHANGES.md");
        // PowerShell and some editors put a byte order mark first.
        std::fs::write(&path, "\u{feff}## New\n\n- Темна тема\n").expect("write");
        assert_eq!(
            super::release_notes("", Some(&path)).expect("read"),
            "## New\n\n- Темна тема\n"
        );
        assert_eq!(super::release_notes("text", None).expect("text"), "text");
        let missing = super::release_notes("", Some(&dir.path().join("missing.md")));
        assert!(
            matches!(missing, Err(super::CliError::Local(_))),
            "{missing:?}"
        );
        std::fs::write(&path, [0xff, 0xfe, 0x00]).expect("write");
        assert!(super::release_notes("", Some(&path)).is_err(), "not UTF-8");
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
