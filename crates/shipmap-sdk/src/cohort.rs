//! Rollout cohort function (HANDOVER §8), mirrored from the server.
//!
//! The server is authoritative for eligibility; the SDK uses this only to
//! explain or predict decisions, and both sides are checked against the shared
//! `docs/test-vectors/cohort-v1.json` vectors.

use sha2::{Digest, Sha256};

/// Basis points meaning "everyone".
pub const MAX_BPS: u16 = 10_000;

/// Deterministic bucket in `0..10000` for an installation within a rollout.
///
/// `bucket = uint64_be(SHA256("shipmap-rollout-v1:" + rollout_id + ":" +
/// cohort_salt + ":" + installation_id)[0..8]) % 10000`, with canonical
/// lowercase UUID text and a base64url salt.
pub fn cohort_bucket(rollout_id: &str, cohort_salt: &str, installation_id: &str) -> u16 {
    let mut hasher = Sha256::new();
    hasher.update(b"shipmap-rollout-v1:");
    hasher.update(rollout_id.as_bytes());
    hasher.update(b":");
    hasher.update(cohort_salt.as_bytes());
    hasher.update(b":");
    hasher.update(installation_id.as_bytes());
    let digest = hasher.finalize();
    let mut prefix = [0_u8; 8];
    prefix.copy_from_slice(&digest[..8]);
    let bucket = u64::from_be_bytes(prefix) % u64::from(MAX_BPS);
    // The remainder is always below 10000, so it fits in u16.
    u16::try_from(bucket).unwrap_or(MAX_BPS - 1)
}

/// Whether a bucket is inside a rollout at `percentage_bps` (0..=10000).
/// Values above 10000 are treated as 10000.
pub fn is_in_cohort(bucket: u16, percentage_bps: u16) -> bool {
    bucket < percentage_bps.min(MAX_BPS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    const VECTORS: &str = include_str!("../../../docs/test-vectors/cohort-v1.json");

    #[test]
    fn matches_every_shared_vector() {
        let vectors: Value = serde_json::from_str(VECTORS).expect("cohort vectors are JSON");
        let cases = vectors
            .get("cases")
            .and_then(Value::as_array)
            .expect("cases array");
        assert!(!cases.is_empty());
        for case in cases {
            let field = |name: &str| {
                case.get(name)
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| panic!("missing {name}"))
            };
            let expected = case
                .get("bucket")
                .and_then(Value::as_u64)
                .expect("bucket number");
            let bucket = cohort_bucket(
                field("rolloutId"),
                field("cohortSalt"),
                field("installationId"),
            );
            assert_eq!(u64::from(bucket), expected);

            let eligible_at = case
                .get("eligibleAt")
                .and_then(Value::as_object)
                .expect("eligibleAt object");
            for (bps, eligible) in eligible_at {
                let bps: u16 = bps.parse().expect("numeric percentage");
                assert_eq!(Some(is_in_cohort(bucket, bps)), eligible.as_bool());
            }
        }
    }

    #[test]
    fn zero_and_full_percentages_are_exact() {
        for bucket in [0, 1, 4_999, 9_999] {
            assert!(!is_in_cohort(bucket, 0));
            assert!(is_in_cohort(bucket, MAX_BPS));
        }
    }
}
