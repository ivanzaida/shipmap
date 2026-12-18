//! Signed channel heads (ADR 0021): signing and refreshing with the
//! publisher's `freshness` key. Nothing the server reports is signed as is:
//! every listed release's manifest is fetched and verified with a release
//! public key the publisher supplies, digests are computed locally, and the
//! sequence comes from the current head verified with the publisher's own
//! freshness key.

use crate::api::Api;
use crate::error::CliError;
use crate::keys::PublisherKey;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use semver::Version;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use shipmap_updater::head::{
    canonical_head_bytes, format_rfc3339, parse_head, verify_head_signatures, HeadEnvelope,
    HeadRelease, HeadSignature, HeadV1, WireHeadEnvelope, HEAD_MAX_VALIDITY_SECONDS,
    HEAD_SCHEMA_V1,
};
use shipmap_updater::manifest::{parse_manifest, verify_manifest};
use shipmap_updater::TrustedKey;

/// The CLI refuses heads valid for less than this.
pub const MIN_VALIDITY_SECONDS: u64 = 2 * 86_400;
pub const DEFAULT_VALIDITY: &str = "14d";

/// Parses `<n>d`, `<n>h`, `<n>m` or `<n>s` into seconds.
pub fn parse_duration(text: &str) -> Result<u64, CliError> {
    let usage = || {
        CliError::Usage(format!(
            "invalid duration {text:?}; use e.g. 14d, 36h or 90m"
        ))
    };
    let split = text.len().checked_sub(1).ok_or_else(usage)?;
    let (number, unit) = text.split_at(split);
    let number: u64 = number.parse().map_err(|_| usage())?;
    let unit = match unit {
        "d" => 86_400,
        "h" => 3600,
        "m" => 60,
        "s" => 1,
        _ => return Err(usage()),
    };
    number.checked_mul(unit).ok_or_else(usage)
}

/// Validity between 2 and 90 days. Returns a warning when the refresh
/// interval is more than half of the validity (too little margin for a
/// missed run or a client clock error).
pub fn check_validity(
    validity: u64,
    refresh_interval: Option<u64>,
) -> Result<Option<String>, CliError> {
    if validity < MIN_VALIDITY_SECONDS {
        return Err(CliError::Usage(
            "--expires-in must be at least 2 days: clients need a margin to refresh".into(),
        ));
    }
    if validity > HEAD_MAX_VALIDITY_SECONDS {
        return Err(CliError::Usage(
            "--expires-in must be at most 90 days (ADR 0021)".into(),
        ));
    }
    Ok(refresh_interval
        .filter(|interval| interval.saturating_mul(2) > validity)
        .map(|_| {
            "warning: the refresh interval is more than half of the validity; \
             a missed refresh can let the head expire"
                .to_owned()
        }))
}

/// The next sequence: one above the current head the publisher's own key
/// verified, or 1 when the channel has none. An explicit override wins.
pub fn next_sequence(current: Option<&HeadV1>, explicit: Option<u64>) -> u64 {
    explicit.unwrap_or_else(|| current.map_or(1, |head| head.sequence.saturating_add(1)))
}

/// A release as the server lists it (unsigned, untrusted).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedRelease {
    pub release_id: String,
    pub version: String,
    pub manifest_sha256: String,
}

impl From<&HeadRelease> for ListedRelease {
    fn from(release: &HeadRelease) -> Self {
        Self {
            release_id: release.release_id.clone(),
            version: release.version.clone(),
            manifest_sha256: release.manifest_sha256.clone(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousRelease {
    pub release_id: String,
    pub permitted: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftPrevious {
    pub releases: Vec<PreviousRelease>,
}

/// `GET …/head-draft` (an unsigned template).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub releases: Vec<ListedRelease>,
    pub previous: Option<DraftPrevious>,
}

/// What `head refresh` would change.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RefreshPlan {
    /// The previous head's releases that stay.
    pub kept: Vec<HeadRelease>,
    /// Previous releases the server no longer permits (revoked or withdrawn).
    /// Removing a release can only deny an offer, never enable one.
    pub removed: Vec<HeadRelease>,
    /// Permitted releases newer than everything the previous head listed.
    pub added: Vec<ListedRelease>,
    /// Permitted releases that need `--allow-changes`: not newer than the
    /// previous maximum (re-listing an older release), or any addition when
    /// the previous head listed nothing.
    pub refused: Vec<ListedRelease>,
}

fn version(text: &str) -> Option<Version> {
    Version::parse(text).ok()
}

/// Plans a cron-safe refresh from the previous head (verified with the
/// publisher's key) and the server's draft. Only removals the server asks
/// for and strictly newer additions are automatic.
pub fn plan_refresh(previous: &HeadV1, draft: &Draft) -> RefreshPlan {
    let not_permitted = |release: &HeadRelease| {
        draft.previous.as_ref().is_some_and(|previous| {
            previous
                .releases
                .iter()
                .any(|entry| entry.release_id == release.release_id && !entry.permitted)
        })
    };
    let mut plan = RefreshPlan::default();
    for release in &previous.releases {
        if not_permitted(release) {
            plan.removed.push(release.clone());
        } else {
            plan.kept.push(release.clone());
        }
    }
    let maximum = previous
        .releases
        .iter()
        .filter_map(|release| version(&release.version))
        .max_by(|a, b| a.cmp_precedence(b));
    for candidate in &draft.releases {
        if previous
            .releases
            .iter()
            .any(|release| release.release_id == candidate.release_id)
        {
            continue;
        }
        let newer = match (&maximum, version(&candidate.version)) {
            (Some(maximum), Some(candidate)) => {
                candidate.cmp_precedence(maximum) == std::cmp::Ordering::Greater
            }
            _ => false,
        };
        if newer {
            plan.added.push(candidate.clone());
        } else {
            plan.refused.push(candidate.clone());
        }
    }
    plan
}

/// Human-readable diff of a plan, for stderr.
pub fn describe_plan(plan: &RefreshPlan) -> String {
    let mut lines = Vec::new();
    for release in &plan.removed {
        lines.push(format!("- {} ({})", release.version, release.release_id));
    }
    for release in &plan.added {
        lines.push(format!("+ {} ({})", release.version, release.release_id));
    }
    for release in &plan.refused {
        lines.push(format!(
            "! {} ({}) needs --allow-changes",
            release.version, release.release_id
        ));
    }
    if lines.is_empty() {
        "no change to the listed releases".into()
    } else {
        lines.join("\n")
    }
}

fn now_unix() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn refused(message: impl Into<String>) -> CliError {
    CliError::Refused(message.into())
}

/// Freshness keys to sign with: `--key` and, while rotating, `--also-key`.
pub struct Signers {
    pub keys: Vec<PublisherKey>,
}

impl Signers {
    pub fn trusted(&self) -> Result<Vec<TrustedKey>, CliError> {
        self.keys
            .iter()
            .map(|key| {
                TrustedKey::from_base64url(&key.public_key())
                    .map_err(|_| CliError::Local("invalid freshness key".into()))
            })
            .collect()
    }
}

fn channel_path(app: &str, channel: &str) -> String {
    format!("/v1/applications/{app}/channels/{channel}")
}

/// The channel's head status and its current head, which must verify with
/// one of the publisher's own freshness keys.
pub async fn current_head(
    api: &Api,
    app: &str,
    channel: &str,
    signers: &Signers,
) -> Result<(Value, Option<HeadV1>), CliError> {
    let status = api
        .get(&format!("{}/head", channel_path(app, channel)))
        .await?;
    let envelope = match status.pointer("/head/envelope") {
        None | Some(Value::Null) => return Ok((status, None)),
        Some(value) => value,
    };
    let wire: WireHeadEnvelope = serde_json::from_value(envelope.clone())
        .map_err(|_| refused("the server's current head envelope is malformed"))?;
    let envelope = wire
        .decode()
        .map_err(|error| refused(format!("the server's current head: {error}")))?;
    verify_head_signatures(&envelope, &signers.trusted()?).map_err(|error| {
        refused(format!(
            "the current head does not verify with the given freshness key(s): {error}"
        ))
    })?;
    let head = parse_head(&envelope.document)
        .map_err(|error| refused(format!("the current head is invalid: {error}")))?;
    if head.application_id != app || head.channel != channel {
        return Err(refused(
            "the current head names another application or channel",
        ));
    }
    Ok((status, Some(head)))
}

/// Fetches a release's signed manifest, verifies it with one of the given
/// release keys and returns the entry computed locally. Refuses when the
/// server's listing disagrees.
pub async fn verified_release(
    api: &Api,
    app: &str,
    release_keys: &[TrustedKey],
    listed: &ListedRelease,
) -> Result<HeadRelease, CliError> {
    let release = api
        .get(&format!("/v1/releases/{}", listed.release_id))
        .await?;
    let field = |pointer: &str| release.pointer(pointer).and_then(Value::as_str);
    let (Some(manifest), Some(signature), Some(key_id)) = (
        field("/signedManifest/manifest"),
        field("/signedManifest/signature"),
        field("/signedManifest/keyId"),
    ) else {
        return Err(refused(format!(
            "release {} has no signed manifest",
            listed.release_id
        )));
    };
    let key = release_keys
        .iter()
        .find(|key| key.key_id() == key_id)
        .ok_or_else(|| {
            refused(format!(
                "release {} {} is signed by key {key_id}, which is not a --release-key",
                listed.version, listed.release_id
            ))
        })?;
    let bytes = URL_SAFE_NO_PAD
        .decode(manifest)
        .map_err(|_| refused("manifest is not base64url"))?;
    verify_manifest(key.public_key_bytes(), &bytes, signature).map_err(|error| {
        refused(format!(
            "the manifest of release {} does not verify: {error:?}",
            listed.release_id
        ))
    })?;
    let parsed =
        parse_manifest(&bytes).map_err(|error| refused(format!("invalid manifest: {error:?}")))?;
    if parsed.application_id != app
        || parsed.release_id != listed.release_id
        || parsed.version != listed.version
    {
        return Err(refused(format!(
            "the manifest of release {} names another application, release or version",
            listed.release_id
        )));
    }
    let digest = sha256_hex(&bytes);
    if digest != listed.manifest_sha256 {
        return Err(refused(format!(
            "the server lists release {} with another manifest digest",
            listed.release_id
        )));
    }
    Ok(HeadRelease {
        manifest_sha256: digest,
        release_id: parsed.release_id,
        version: parsed.version,
    })
}

/// Parses `--release-key` values (base64url Ed25519 public keys).
pub fn release_keys(encoded: &[String]) -> Result<Vec<TrustedKey>, CliError> {
    encoded
        .iter()
        .map(|key| {
            TrustedKey::from_base64url(key)
                .map_err(|_| CliError::Usage(format!("invalid --release-key {key:?}")))
        })
        .collect()
}

pub async fn draft(api: &Api, app: &str, channel: &str) -> Result<Draft, CliError> {
    let value = api
        .get(&format!("{}/head-draft", channel_path(app, channel)))
        .await?;
    serde_json::from_value(value).map_err(|error| refused(format!("malformed head draft: {error}")))
}

pub struct Signing<'a> {
    pub app: &'a str,
    pub channel: &'a str,
    pub sequence: u64,
    pub validity: u64,
    pub releases: Vec<HeadRelease>,
}

/// Builds the canonical head, signs it with every signer and uploads it.
pub async fn sign_and_put(
    api: &Api,
    signers: &Signers,
    signing: Signing<'_>,
) -> Result<Value, CliError> {
    let issued = now_unix();
    let head = HeadV1 {
        application_id: signing.app.to_owned(),
        channel: signing.channel.to_owned(),
        expires_at: format_rfc3339(issued + signing.validity),
        issued_at: format_rfc3339(issued),
        releases: signing.releases,
        schema: HEAD_SCHEMA_V1.to_owned(),
        sequence: signing.sequence,
    };
    let document = canonical_head_bytes(&head)
        .map_err(|error| CliError::Usage(format!("cannot build the head: {error}")))?;
    let envelope = HeadEnvelope {
        signatures: signers
            .keys
            .iter()
            .map(|key| HeadSignature {
                key_id: key.key_id(),
                signature: key.sign(&document),
            })
            .collect(),
        document,
    };
    let wire = envelope.to_wire();
    let stored = api
        .put(
            &format!("{}/head", channel_path(signing.app, signing.channel)),
            &json!({ "document": wire.document, "signatures": wire.signatures }),
        )
        .await?;
    Ok(json!({
        "sequence": head.sequence,
        "issuedAt": head.issued_at,
        "expiresAt": head.expires_at,
        "releases": head.releases.iter().map(|r| json!({
            "releaseId": r.release_id, "version": r.version, "manifestSha256": r.manifest_sha256
        })).collect::<Vec<_>>(),
        "stored": stored,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(id: u8, version: &str) -> HeadRelease {
        HeadRelease {
            manifest_sha256: format!("{id:02x}").repeat(32),
            release_id: format!("00000000-0000-4000-8000-0000000000{id:02x}"),
            version: version.into(),
        }
    }

    fn head(releases: Vec<HeadRelease>) -> HeadV1 {
        HeadV1 {
            application_id: "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6".into(),
            channel: "stable".into(),
            expires_at: "2027-01-01T00:00:00Z".into(),
            issued_at: "2026-12-18T00:00:00Z".into(),
            releases,
            schema: HEAD_SCHEMA_V1.into(),
            sequence: 7,
        }
    }

    fn draft(releases: Vec<&HeadRelease>, not_permitted: &[&HeadRelease]) -> Draft {
        Draft {
            releases: releases.into_iter().map(ListedRelease::from).collect(),
            previous: Some(DraftPrevious {
                releases: not_permitted
                    .iter()
                    .map(|release| PreviousRelease {
                        release_id: release.release_id.clone(),
                        permitted: false,
                    })
                    .collect(),
            }),
        }
    }

    #[test]
    fn parses_durations() {
        assert_eq!(parse_duration("14d").ok(), Some(14 * 86_400));
        assert_eq!(parse_duration("36h").ok(), Some(36 * 3600));
        assert_eq!(parse_duration("90m").ok(), Some(5400));
        assert_eq!(parse_duration("10s").ok(), Some(10));
        for bad in ["", "d", "14", "14w", "-1d", "1.5d", "99999999999999999999d"] {
            assert!(parse_duration(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn bounds_validity_and_warns_about_thin_margins() {
        let day = 86_400;
        assert!(check_validity(day, None).is_err());
        assert!(check_validity(91 * day, None).is_err());
        assert_eq!(check_validity(2 * day, None).ok(), Some(None));
        assert_eq!(check_validity(90 * day, None).ok(), Some(None));
        assert_eq!(check_validity(14 * day, Some(7 * day)).ok(), Some(None));
        assert!(matches!(
            check_validity(14 * day, Some(8 * day)),
            Ok(Some(_))
        ));
    }

    #[test]
    fn derives_the_sequence_from_the_verified_head() {
        let current = head(vec![]);
        assert_eq!(next_sequence(None, None), 1);
        assert_eq!(next_sequence(Some(&current), None), 8);
        assert_eq!(next_sequence(Some(&current), Some(20)), 20);
    }

    #[test]
    fn refresh_keeps_removes_and_adds_only_newer_releases() {
        let (one, two, three, four) = (
            release(1, "1.0.0"),
            release(2, "2.0.0"),
            release(3, "3.0.0"),
            release(4, "1.5.0"),
        );
        let previous = head(vec![one.clone(), two.clone()]);

        // Nothing changed.
        let plan = plan_refresh(&previous, &draft(vec![&one, &two], &[]));
        assert_eq!(plan.kept, vec![one.clone(), two.clone()]);
        assert!(plan.added.is_empty() && plan.removed.is_empty() && plan.refused.is_empty());

        // 2.0.0 revoked, 3.0.0 promoted: both automatic.
        let plan = plan_refresh(&previous, &draft(vec![&one, &three], &[&two]));
        assert_eq!(plan.kept, vec![one.clone()]);
        assert_eq!(plan.removed, vec![two.clone()]);
        assert_eq!(plan.added, vec![ListedRelease::from(&three)]);
        assert!(plan.refused.is_empty());

        // A server re-listing an older release needs --allow-changes.
        let plan = plan_refresh(&previous, &draft(vec![&one, &two, &four], &[]));
        assert_eq!(plan.refused, vec![ListedRelease::from(&four)]);
        assert!(describe_plan(&plan).contains("needs --allow-changes"));

        // Dropping a release the server still permits never happens by itself.
        let plan = plan_refresh(&previous, &draft(vec![&one], &[]));
        assert_eq!(plan.kept, vec![one.clone(), two.clone()]);
    }

    #[test]
    fn refresh_of_an_empty_head_needs_explicit_changes() {
        let plan = plan_refresh(&head(vec![]), &draft(vec![&release(1, "1.0.0")], &[]));
        assert!(plan.added.is_empty());
        assert_eq!(plan.refused.len(), 1);
    }
}
