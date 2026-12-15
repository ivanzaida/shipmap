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
    let key = VerifyingKey::from_bytes(public_key).map_err(|_| ManifestError::InvalidPublicKey)?;
    let signature_bytes: [u8; 64] = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| ManifestError::SignatureInvalid)?
        .try_into()
        .map_err(|_| ManifestError::SignatureInvalid)?;
    key.verify_strict(manifest, &Signature::from_bytes(&signature_bytes))
        .map_err(|_| ManifestError::SignatureInvalid)?;
    check_canonical(manifest)
}

/// Manifest v1 bytes must equal their canonical form: sorted keys, no
/// whitespace, printable-ASCII strings and non-negative integers only.
pub fn check_canonical(manifest: &[u8]) -> Result<(), ManifestError> {
    let text = std::str::from_utf8(manifest).map_err(|_| ManifestError::InvalidManifest)?;
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|_| ManifestError::InvalidManifest)?;
    if !within_value_domain(&value) {
        return Err(ManifestError::InvalidManifest);
    }
    // serde_json's default map is a BTreeMap, so this serializes keys in
    // sorted order with no whitespace. For printable-ASCII keys, byte order is
    // the UTF-16 code-unit order RFC 8785 requires.
    let canonical = serde_json::to_string(&value).map_err(|_| ManifestError::InvalidManifest)?;
    if canonical == text {
        Ok(())
    } else {
        Err(ManifestError::NonCanonicalManifest)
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
