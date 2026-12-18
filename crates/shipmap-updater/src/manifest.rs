//! Signed release manifest v1 verification (ADR 0009).
//!
//! Verifies the Ed25519 signature over the exact manifest bytes served by
//! Shipmap and checks that those bytes are in canonical form. Interpreting the
//! manifest (application, version, targets, digests) is part of the M4 update
//! flow; nothing here installs or trusts bytes on its own.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use sha2::{Digest, Sha256};

/// Why a manifest was rejected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManifestError {
    /// The public key is not a valid 32-byte Ed25519 key.
    InvalidPublicKey,
    /// The signature is malformed or does not verify over the bytes.
    SignatureInvalid,
    /// The bytes are not UTF-8 JSON within the manifest v1 value domain.
    InvalidManifest,
    /// The bytes are valid JSON but not their own canonical serialization.
    NonCanonicalManifest,
}

/// Decodes an unpadded base64url Ed25519 public key.
pub fn decode_public_key(encoded: &str) -> Result<[u8; 32], ManifestError> {
    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| ManifestError::InvalidPublicKey)?;
    bytes
        .try_into()
        .map_err(|_| ManifestError::InvalidPublicKey)
}

/// The key identifier: first 32 lowercase hex characters of SHA-256(raw key).
pub fn key_id(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(public_key);
    digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Verifies `signature` (unpadded base64url, 64 bytes) over `manifest` with
/// strict Ed25519 verification, then checks the bytes are canonical.
pub fn verify_manifest(
    public_key: &[u8; 32],
    manifest: &[u8],
    signature: &str,
) -> Result<(), ManifestError> {
    verify_signature(public_key, manifest, signature)?;
    check_canonical(manifest)
}

/// Strict Ed25519 verification of `signature` (unpadded base64url, 64 bytes)
/// over the exact `bytes`. Shared by manifests and channel heads (ADR 0021).
pub(crate) fn verify_signature(
    public_key: &[u8; 32],
    bytes: &[u8],
    signature: &str,
) -> Result<(), ManifestError> {
    let key = VerifyingKey::from_bytes(public_key).map_err(|_| ManifestError::InvalidPublicKey)?;
    let signature_bytes: [u8; 64] = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| ManifestError::SignatureInvalid)?
        .try_into()
        .map_err(|_| ManifestError::SignatureInvalid)?;
    key.verify_strict(bytes, &Signature::from_bytes(&signature_bytes))
        .map_err(|_| ManifestError::SignatureInvalid)
}

/// Why bytes are not canonical JSON within the v1 value domain (ADR 0009),
/// shared by manifests and channel heads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CanonicalProblem {
    /// Not UTF-8 JSON.
    NotJson,
    /// JSON, but with floats, booleans, null, negative or unsafe integers, or
    /// non-printable-ASCII strings.
    OutsideDomain,
    /// Valid, but not their own canonical serialization.
    NonCanonical,
}

/// Parses bytes that must be canonical v1 JSON and returns the value.
pub(crate) fn canonical_value(bytes: &[u8]) -> Result<serde_json::Value, CanonicalProblem> {
    let text = std::str::from_utf8(bytes).map_err(|_| CanonicalProblem::NotJson)?;
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|_| CanonicalProblem::NotJson)?;
    if !within_value_domain(&value) {
        return Err(CanonicalProblem::OutsideDomain);
    }
    // serde_json's default map is a BTreeMap, so this serializes keys in
    // sorted order with no whitespace. For printable-ASCII keys, byte order is
    // the UTF-16 code-unit order RFC 8785 requires.
    let canonical = serde_json::to_string(&value).map_err(|_| CanonicalProblem::NotJson)?;
    if canonical == text {
        Ok(value)
    } else {
        Err(CanonicalProblem::NonCanonical)
    }
}

/// Canonical bytes of a value, or `None` if it is outside the v1 domain.
pub(crate) fn canonical_bytes(value: &serde_json::Value) -> Option<Vec<u8>> {
    if !within_value_domain(value) {
        return None;
    }
    serde_json::to_string(value).ok().map(String::into_bytes)
}

/// Lowercase hex SHA-256.
pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Manifest v1 bytes must equal their canonical form: sorted keys, no
/// whitespace, printable-ASCII strings and non-negative integers only.
pub fn check_canonical(manifest: &[u8]) -> Result<(), ManifestError> {
    match canonical_value(manifest) {
        Ok(_) => Ok(()),
        Err(CanonicalProblem::NonCanonical) => Err(ManifestError::NonCanonicalManifest),
        Err(_) => Err(ManifestError::InvalidManifest),
    }
}

fn within_value_domain(value: &serde_json::Value) -> bool {
    use serde_json::Value;
    let printable = |s: &str| s.bytes().all(|b| (0x20..=0x7e).contains(&b));
    match value {
        Value::String(s) => printable(s),
        Value::Number(n) => n.as_u64().is_some_and(|v| v < (1_u64 << 53)),
        Value::Array(items) => items.iter().all(within_value_domain),
        Value::Object(map) => map
            .iter()
            .all(|(key, item)| printable(key) && within_value_domain(item)),
        Value::Bool(_) | Value::Null => false,
    }
}

/// Manifest v1 schema identifier (ADR 0009).
pub const MANIFEST_SCHEMA_V1: &str = "shipmap.manifest.v1";

/// One artifact target in a signed manifest.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestArtifact {
    pub platform: String,
    pub arch: String,
    pub package_type: String,
    pub size: u64,
    pub sha256: String,
}

/// Signed release manifest v1 (ADR 0009).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManifestV1 {
    pub schema: String,
    pub application_id: String,
    pub release_id: String,
    pub version: String,
    pub issued_at: String,
    pub artifacts: Vec<ManifestArtifact>,
}

/// Parses canonical manifest bytes into the typed v1 manifest. Call only after
/// [`verify_manifest`] succeeded; this does not check the signature.
pub fn parse_manifest(manifest: &[u8]) -> Result<ManifestV1, ManifestError> {
    check_canonical(manifest)?;
    let parsed: ManifestV1 =
        serde_json::from_slice(manifest).map_err(|_| ManifestError::InvalidManifest)?;
    if parsed.schema != MANIFEST_SCHEMA_V1 || parsed.artifacts.is_empty() {
        return Err(ManifestError::InvalidManifest);
    }
    let sorted = parsed.artifacts.windows(2).all(|pair| {
        let key =
            |a: &ManifestArtifact| (a.platform.clone(), a.arch.clone(), a.package_type.clone());
        key(&pair[0]) < key(&pair[1])
    });
    let digests_ok = parsed.artifacts.iter().all(|artifact| {
        artifact.size > 0
            && artifact.sha256.len() == 64
            && artifact
                .sha256
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    if !sorted || !digests_ok {
        return Err(ManifestError::InvalidManifest);
    }
    Ok(parsed)
}

/// Serializes a manifest to its canonical v1 bytes (sorted keys, no
/// whitespace). Fails if a value is outside the v1 value domain.
pub fn canonical_manifest_bytes(manifest: &ManifestV1) -> Result<Vec<u8>, ManifestError> {
    let mut sorted = manifest.clone();
    sorted.artifacts.sort_by(|a, b| {
        (&a.platform, &a.arch, &a.package_type).cmp(&(&b.platform, &b.arch, &b.package_type))
    });
    let value = serde_json::to_value(&sorted).map_err(|_| ManifestError::InvalidManifest)?;
    canonical_bytes(&value).ok_or(ManifestError::InvalidManifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const VECTORS: &str = include_str!("../../../docs/test-vectors/manifest-v1.json");

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).expect("test vectors are valid JSON")
    }

    fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
        value
            .pointer(pointer)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing string at {pointer}"))
    }

    fn manifest_bytes(encoded: &str) -> Vec<u8> {
        URL_SAFE_NO_PAD
            .decode(encoded)
            .expect("vector bytes are base64url")
    }

    #[test]
    fn derives_the_vector_key_id() {
        let v = vectors();
        let key = decode_public_key(text(&v, "/key/publicKey")).expect("valid key");
        assert_eq!(key_id(&key), text(&v, "/key/keyId"));
    }

    #[test]
    fn verifies_the_valid_vector() {
        let v = vectors();
        let key = decode_public_key(text(&v, "/key/publicKey")).expect("valid key");
        let bytes = manifest_bytes(text(&v, "/valid/canonical"));
        assert_eq!(
            verify_manifest(&key, &bytes, text(&v, "/valid/signature")),
            Ok(())
        );
        let digest: String = Sha256::digest(&bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(digest, text(&v, "/valid/manifestDigest"));
    }

    #[test]
    fn rejects_every_invalid_vector_with_the_expected_reason() {
        let v = vectors();
        let key = decode_public_key(text(&v, "/key/publicKey")).expect("valid key");
        let invalid = v
            .pointer("/invalid")
            .and_then(Value::as_array)
            .expect("invalid vectors");
        assert!(!invalid.is_empty());
        for case in invalid {
            let bytes = manifest_bytes(text(case, "/canonical"));
            let expected = match text(case, "/expect") {
                "signature_invalid" => ManifestError::SignatureInvalid,
                "non_canonical_manifest" => ManifestError::NonCanonicalManifest,
                other => panic!("unknown expectation {other}"),
            };
            assert_eq!(
                verify_manifest(&key, &bytes, text(case, "/signature")),
                Err(expected),
                "vector {}",
                text(case, "/name")
            );
        }
    }

    #[test]
    fn typed_manifest_round_trips_to_the_canonical_vector_bytes() {
        let v = vectors();
        let bytes = manifest_bytes(text(&v, "/valid/canonical"));
        let manifest = parse_manifest(&bytes).expect("valid manifest parses");
        assert_eq!(manifest.version, "1.4.0-beta.2");
        assert_eq!(canonical_manifest_bytes(&manifest), Ok(bytes));
    }

    #[test]
    fn rejects_values_outside_the_v1_domain() {
        assert_eq!(
            check_canonical(br#"{"a":1.5}"#),
            Err(ManifestError::InvalidManifest)
        );
        assert_eq!(
            check_canonical(br#"{"a":true}"#),
            Err(ManifestError::InvalidManifest)
        );
        assert_eq!(
            check_canonical("{\"a\":\"\u{e9}\"}".as_bytes()),
            Err(ManifestError::InvalidManifest)
        );
        assert_eq!(
            check_canonical(br#"{"b":1,"a":2}"#),
            Err(ManifestError::NonCanonicalManifest)
        );
        assert_eq!(check_canonical(br#"{"a":2,"b":1}"#), Ok(()));
    }
}
