//! Verification of an update offer against the application's pinned trust.
//!
//! Nothing returned by the update API is trusted on its own: the signing key
//! must be pinned in the application, the signature must cover the exact
//! manifest bytes, and the manifest must name this application, the offered
//! release and version, and an artifact for this installation's target.

use crate::error::UpdateError;
use crate::head::VerifiedHead;
use crate::manifest::{key_id, parse_manifest, verify_manifest, ManifestArtifact};
use semver::Version;

/// A public key the application pins at build time. Keys returned by the
/// server are never trusted (ADR 0004).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedKey {
    public_key: [u8; 32],
    key_id: String,
}

impl TrustedKey {
    pub fn from_bytes(public_key: [u8; 32]) -> Self {
        Self {
            key_id: key_id(&public_key),
            public_key,
        }
    }

    /// Parses an unpadded base64url Ed25519 public key.
    pub fn from_base64url(encoded: &str) -> Result<Self, UpdateError> {
        Ok(Self::from_bytes(crate::manifest::decode_public_key(
            encoded,
        )?))
    }

    pub fn key_id(&self) -> &str {
        &self.key_id
    }

    /// The raw 32-byte Ed25519 public key.
    pub fn public_key_bytes(&self) -> &[u8; 32] {
        &self.public_key
    }
}

/// The installation's platform target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub platform: String,
    pub arch: String,
    pub package_type: String,
}

/// What the update API offered (untrusted until [`verify_offer`] succeeds).
#[derive(Debug, Clone)]
pub struct UntrustedOffer {
    pub release_id: String,
    pub version: String,
    pub manifest: Vec<u8>,
    pub signature: String,
    pub key_id: String,
}

/// Local policy for accepting an offer.
#[derive(Debug, Clone)]
pub struct VerificationPolicy<'a> {
    pub application_id: &'a str,
    pub target: &'a Target,
    pub trusted_keys: &'a [TrustedKey],
    /// The offer must be strictly newer than this (the highest of the running
    /// version and the highest version ever installed).
    pub installed_version: &'a Version,
    pub max_artifact_size: u64,
    /// A verified channel head the offer must be listed in (ADR 0021). Set
    /// it whenever the application's freshness policy requires a head: the
    /// offer is then refused unless the head lists its release id, version
    /// and manifest digest.
    pub head: Option<&'a VerifiedHead>,
}

/// An offer whose signature, identity, version and target were verified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedOffer {
    release_id: String,
    version: Version,
    artifact: ManifestArtifact,
}

impl VerifiedOffer {
    pub fn release_id(&self) -> &str {
        &self.release_id
    }
    pub fn version(&self) -> &Version {
        &self.version
    }
    /// The signed artifact entry (size and SHA-256) for this target.
    pub fn artifact(&self) -> &ManifestArtifact {
        &self.artifact
    }
}

pub fn verify_offer(
    offer: &UntrustedOffer,
    policy: &VerificationPolicy<'_>,
) -> Result<VerifiedOffer, UpdateError> {
    if let Some(head) = policy.head {
        head.check_offer(&offer.release_id, &offer.version, &offer.manifest)?;
    }
    let key = policy
        .trusted_keys
        .iter()
        .find(|key| key.key_id == offer.key_id)
        .ok_or(UpdateError::UntrustedKey)?;
    verify_manifest(&key.public_key, &offer.manifest, &offer.signature)?;
    let manifest = parse_manifest(&offer.manifest)?;

    if manifest.application_id != policy.application_id {
        return Err(UpdateError::WrongApplication);
    }
    if manifest.release_id != offer.release_id || manifest.version != offer.version {
        return Err(UpdateError::OfferMismatch);
    }
    let version = Version::parse(&manifest.version).map_err(|_| UpdateError::InvalidVersion)?;
    if version.cmp_precedence(policy.installed_version) != std::cmp::Ordering::Greater {
        return Err(UpdateError::NotNewer);
    }
    let artifact = manifest
        .artifacts
        .into_iter()
        .find(|artifact| {
            artifact.platform == policy.target.platform
                && artifact.arch == policy.target.arch
                && artifact.package_type == policy.target.package_type
        })
        .ok_or(UpdateError::TargetMissing)?;
    if artifact.size > policy.max_artifact_size {
        return Err(UpdateError::TooLarge);
    }
    Ok(VerifiedOffer {
        release_id: manifest.release_id,
        version,
        artifact,
    })
}
