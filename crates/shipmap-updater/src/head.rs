//! Signed, expiring channel heads `shipmap.head.v1` (ADR 0021).
//!
//! A head lists the releases the publisher permits to be offered in one
//! channel now. It is signed by `freshness` keys pinned in the application
//! (never by release keys, never by keys sent by the server), expires, and
//! carries a sequence the client never lets go backwards. Verification here
//! is pure: the caller supplies the clock reading and the persisted floor,
//! and persists [`VerifiedHead::new_floor`] itself.

use crate::manifest::{
    canonical_bytes, canonical_value, sha256_hex, verify_signature, CanonicalProblem,
};
use crate::verify::TrustedKey;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Head v1 schema identifier; differs from the manifest's, so a signed
/// manifest can never be replayed as a head.
pub const HEAD_SCHEMA_V1: &str = "shipmap.head.v1";
/// Largest head document accepted.
pub const HEAD_MAX_BYTES: usize = 16 * 1024;
pub const HEAD_MAX_RELEASES: usize = 32;
/// One signature, or two while a freshness key is rotated.
pub const HEAD_MAX_SIGNATURES: usize = 2;
/// `expiresAt` is at most this long after `issuedAt`.
pub const HEAD_MAX_VALIDITY_SECONDS: u64 = 90 * 86_400;
/// The time floor never moves further than this past the system clock, so a
/// stolen freshness key cannot brick clients with a far-future `issuedAt`.
pub const TIME_FLOOR_MAX_AHEAD_SECONDS: u64 = 86_400;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Why a head was rejected. [`HeadError::code`] is one of the five bounded
/// codes of ADR 0021; [`HeadError::detail`] names the precise reason with the
/// same names as `docs/test-vectors/head-v1.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum HeadError {
    #[error("the response carries no channel head")]
    Missing,
    /// The envelope is malformed: not one or two signatures, or the document
    /// is not base64url.
    #[error("the head envelope is malformed")]
    BadEnvelope,
    #[error("no signature by a pinned freshness key")]
    UntrustedKey,
    #[error("the head signature does not verify")]
    SignatureInvalid,
    #[error("the head document is larger than 16 KiB")]
    TooLarge,
    #[error("the head document is not JSON")]
    NotJson,
    #[error("the document is not a shipmap.head.v1 head")]
    Schema,
    #[error("the head has unknown or missing fields")]
    UnknownOrMissingField,
    #[error("a head field is malformed")]
    BadField,
    #[error("the head lists more than 32 releases")]
    TooManyReleases,
    #[error("the head releases are unsorted or duplicated")]
    UnsortedOrDuplicateReleases,
    #[error("the head expires before it is issued")]
    ExpiryNotAfterIssue,
    #[error("the head is valid for more than 90 days")]
    ValidityTooLong,
    #[error("the head bytes are not canonical")]
    NonCanonical,
    #[error("the head is for another application")]
    WrongApplication,
    #[error("the head is for another channel")]
    WrongChannel,
    #[error("the head is older than one already seen")]
    SequenceLower,
    #[error("another head with the same sequence was already seen")]
    Equivocation,
    #[error("the head has expired")]
    Expired,
    #[error("the offered release is not listed in the channel head")]
    OfferNotInHead,
}

impl HeadError {
    /// The bounded reason code: `head_missing`, `head_expired`,
    /// `head_rollback`, `head_invalid` or `offer_not_in_head`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::Missing => "head_missing",
            Self::Expired => "head_expired",
            Self::SequenceLower | Self::Equivocation => "head_rollback",
            Self::OfferNotInHead => "offer_not_in_head",
            _ => "head_invalid",
        }
    }

    /// The precise reason, for logs and tests (never sent anywhere).
    pub fn detail(&self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::BadEnvelope => "bad_envelope",
            Self::UntrustedKey => "untrusted_key",
            Self::SignatureInvalid => "signature_invalid",
            Self::TooLarge => "too_large",
            Self::NotJson => "not_json",
            Self::Schema => "schema",
            Self::UnknownOrMissingField => "unknown_or_missing_field",
            Self::BadField => "bad_field",
            Self::TooManyReleases => "too_many_releases",
            Self::UnsortedOrDuplicateReleases => "unsorted_or_duplicate_releases",
            Self::ExpiryNotAfterIssue => "expiry_not_after_issue",
            Self::ValidityTooLong => "validity_too_long",
            Self::NonCanonical => "non_canonical",
            Self::WrongApplication => "wrong_application",
            Self::WrongChannel => "wrong_channel",
            Self::SequenceLower => "sequence_lower",
            Self::Equivocation => "equivocation",
            Self::Expired => "expired",
            Self::OfferNotInHead => "offer_not_in_head",
        }
    }
}

/// One release a head permits.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadRelease {
    /// SHA-256 of the release's exact signed manifest bytes.
    pub manifest_sha256: String,
    pub release_id: String,
    pub version: String,
}

/// The signed head document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HeadV1 {
    pub application_id: String,
    pub channel: String,
    pub expires_at: String,
    pub issued_at: String,
    pub releases: Vec<HeadRelease>,
    pub schema: String,
    pub sequence: u64,
}

impl HeadV1 {
    /// `issuedAt` as Unix seconds (validated by [`parse_head`]).
    pub fn issued_at_unix(&self) -> Option<u64> {
        parse_rfc3339(&self.issued_at)
    }
    /// `expiresAt` as Unix seconds (validated by [`parse_head`]).
    pub fn expires_at_unix(&self) -> Option<u64> {
        parse_rfc3339(&self.expires_at)
    }
}

/// One envelope signature.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadSignature {
    pub key_id: String,
    /// Ed25519 over the exact document bytes, unpadded base64url.
    pub signature: String,
}

/// The envelope as it travels in JSON: `{ document, signatures }` with the
/// document bytes in unpadded base64url.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WireHeadEnvelope {
    pub document: String,
    pub signatures: Vec<HeadSignature>,
}

impl WireHeadEnvelope {
    pub fn decode(&self) -> Result<HeadEnvelope, HeadError> {
        // Unpadded base64url of 16 KiB + 1 byte; anything longer is too large
        // without decoding it.
        if self.document.len() > (HEAD_MAX_BYTES + 1).div_ceil(3) * 4 {
            return Err(HeadError::TooLarge);
        }
        let document = URL_SAFE_NO_PAD
            .decode(&self.document)
            .map_err(|_| HeadError::BadEnvelope)?;
        Ok(HeadEnvelope {
            document,
            signatures: self.signatures.clone(),
        })
    }
}

/// The exact head bytes and their signatures (untrusted until
/// [`verify_head`] succeeds).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadEnvelope {
    pub document: Vec<u8>,
    pub signatures: Vec<HeadSignature>,
}

impl HeadEnvelope {
    pub fn to_wire(&self) -> WireHeadEnvelope {
        WireHeadEnvelope {
            document: URL_SAFE_NO_PAD.encode(&self.document),
            signatures: self.signatures.clone(),
        }
    }
}

/// What the client persists after a verified head: the newest sequence and
/// digest seen and the time floor, valid only for the pinned freshness key
/// set and channel it was written with. A floor written under another key
/// set or channel is discarded (fast-forward recovery after a key change).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadFloor {
    /// Sorted key ids of the pinned freshness keys.
    pub key_set: Vec<String>,
    pub channel: String,
    pub sequence: u64,
    pub document_sha256: String,
    /// Unix seconds: the highest `issuedAt` verified, clamped to the system
    /// clock + 1 day when it was recorded.
    pub time_floor: u64,
}

/// The client's pinned context for verifying a head.
#[derive(Debug, Clone)]
pub struct HeadContext<'a> {
    pub application_id: &'a str,
    /// The channel pinned in the application build.
    pub channel: &'a str,
    /// Pinned `freshness` keys (never release keys).
    pub freshness_keys: &'a [TrustedKey],
    pub floor: Option<&'a HeadFloor>,
    /// The system clock, read once for the whole check.
    pub system_now_unix: u64,
}

/// A head whose signature, format, identity, sequence and expiry passed.
/// It has no public constructor: only [`verify_head`] makes one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedHead {
    head: HeadV1,
    digest: String,
    new_floor: HeadFloor,
    fixed_now: u64,
}

impl VerifiedHead {
    pub fn head(&self) -> &HeadV1 {
        &self.head
    }
    /// SHA-256 of the document bytes.
    pub fn digest(&self) -> &str {
        &self.digest
    }
    /// The floor to persist once the check passed.
    pub fn new_floor(&self) -> &HeadFloor {
        &self.new_floor
    }
    /// `max(system clock, time floor)` used for the expiry check.
    pub fn fixed_now(&self) -> u64 {
        self.fixed_now
    }
    pub fn sequence(&self) -> u64 {
        self.head.sequence
    }
    pub fn expires_at_unix(&self) -> u64 {
        self.head.expires_at_unix().unwrap_or(0)
    }

    /// The offered release must be listed with the same release id, version
    /// and SHA-256 of the offered manifest bytes.
    pub fn check_offer(
        &self,
        release_id: &str,
        version: &str,
        manifest: &[u8],
    ) -> Result<(), HeadError> {
        let digest = sha256_hex(manifest);
        self.head
            .releases
            .iter()
            .any(|listed| {
                listed.release_id == release_id
                    && listed.version == version
                    && listed.manifest_sha256 == digest
            })
            .then_some(())
            .ok_or(HeadError::OfferNotInHead)
    }
}

/// Sorted, de-duplicated key ids of the pinned freshness keys.
pub fn key_set(keys: &[TrustedKey]) -> Vec<String> {
    let mut ids: Vec<String> = keys.iter().map(|key| key.key_id().to_owned()).collect();
    ids.sort();
    ids.dedup();
    ids
}

/// Checks the envelope's signatures against `keys` only: at least one
/// signature by one of them must verify; signatures by other keys and ones
/// that do not verify are ignored. Returns the key ids that verified.
/// Also enforces the size cap (before any signature work).
pub fn verify_head_signatures(
    envelope: &HeadEnvelope,
    keys: &[TrustedKey],
) -> Result<Vec<String>, HeadError> {
    if envelope.signatures.is_empty() || envelope.signatures.len() > HEAD_MAX_SIGNATURES {
        return Err(HeadError::BadEnvelope);
    }
    let candidates: Vec<(&TrustedKey, &HeadSignature)> = envelope
        .signatures
        .iter()
        .filter_map(|signature| {
            keys.iter()
                .find(|key| key.key_id() == signature.key_id)
                .map(|key| (key, signature))
        })
        .collect();
    if candidates.is_empty() {
        return Err(HeadError::UntrustedKey);
    }
    if envelope.document.len() > HEAD_MAX_BYTES {
        return Err(HeadError::TooLarge);
    }
    let verified: Vec<String> = candidates
        .into_iter()
        .filter(|(key, signature)| {
            verify_signature(
                key.public_key_bytes(),
                &envelope.document,
                &signature.signature,
            )
            .is_ok()
        })
        .map(|(key, _)| key.key_id().to_owned())
        .collect();
    if verified.is_empty() {
        Err(HeadError::SignatureInvalid)
    } else {
        Ok(verified)
    }
}

/// Verifies a head in the order of ADR 0021: signature by a pinned
/// freshness key, size, canonical bytes and schema, application and channel,
/// sequence against the floor, then expiry against `max(clock, time floor)`.
pub fn verify_head(
    envelope: &HeadEnvelope,
    context: &HeadContext<'_>,
) -> Result<VerifiedHead, HeadError> {
    let keys = key_set(context.freshness_keys);
    let floor = context
        .floor
        .filter(|floor| floor.key_set == keys && floor.channel == context.channel);
    let fixed_now = context
        .system_now_unix
        .max(floor.map_or(0, |floor| floor.time_floor));

    verify_head_signatures(envelope, context.freshness_keys)?;
    let head = parse_head(&envelope.document)?;
    if head.application_id != context.application_id {
        return Err(HeadError::WrongApplication);
    }
    if head.channel != context.channel {
        return Err(HeadError::WrongChannel);
    }
    let digest = sha256_hex(&envelope.document);
    if let Some(floor) = floor {
        if head.sequence < floor.sequence {
            return Err(HeadError::SequenceLower);
        }
        if head.sequence == floor.sequence && digest != floor.document_sha256 {
            return Err(HeadError::Equivocation);
        }
    }
    let (issued, expires) = match (head.issued_at_unix(), head.expires_at_unix()) {
        (Some(issued), Some(expires)) => (issued, expires),
        _ => return Err(HeadError::BadField),
    };
    if fixed_now >= expires {
        return Err(HeadError::Expired);
    }
    let advance = issued.min(
        context
            .system_now_unix
            .saturating_add(TIME_FLOOR_MAX_AHEAD_SECONDS),
    );
    let new_floor = HeadFloor {
        key_set: keys,
        channel: context.channel.to_owned(),
        sequence: head.sequence,
        document_sha256: digest.clone(),
        time_floor: floor.map_or(0, |floor| floor.time_floor).max(advance),
    };
    Ok(VerifiedHead {
        head,
        digest,
        new_floor,
        fixed_now,
    })
}

const HEAD_FIELDS: [&str; 7] = [
    "applicationId",
    "channel",
    "expiresAt",
    "issuedAt",
    "releases",
    "schema",
    "sequence",
];
const RELEASE_FIELDS: [&str; 3] = ["manifestSha256", "releaseId", "version"];

fn exact_keys(object: &serde_json::Map<String, Value>, keys: &[&str]) -> bool {
    object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key))
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(byte),
        })
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Lowercase letters, digits and inner hyphens, 2 to 63 characters.
fn is_slug(value: &str) -> bool {
    let bytes = value.as_bytes();
    let edge = |byte: &u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    (2..=63).contains(&bytes.len())
        && bytes.first().is_some_and(edge)
        && bytes.last().is_some_and(edge)
        && bytes.iter().all(|byte| edge(byte) || *byte == b'-')
}

fn is_version(value: &str) -> bool {
    semver::Version::parse(value).is_ok()
}

/// Parses head bytes: canonical v1 JSON, then the schema string, the exact
/// fields and their limits. Does not check signatures, identity, sequence or
/// expiry against a clock.
pub fn parse_head(bytes: &[u8]) -> Result<HeadV1, HeadError> {
    if bytes.len() > HEAD_MAX_BYTES {
        return Err(HeadError::TooLarge);
    }
    let value = canonical_value(bytes).map_err(|problem| match problem {
        CanonicalProblem::NotJson => HeadError::NotJson,
        CanonicalProblem::OutsideDomain => HeadError::BadField,
        CanonicalProblem::NonCanonical => HeadError::NonCanonical,
    })?;
    let object = value.as_object().ok_or(HeadError::NotJson)?;
    if object.get("schema").and_then(Value::as_str) != Some(HEAD_SCHEMA_V1) {
        return Err(HeadError::Schema);
    }
    if !exact_keys(object, &HEAD_FIELDS) {
        return Err(HeadError::UnknownOrMissingField);
    }
    let text = |name: &str| object.get(name).and_then(Value::as_str);
    let (Some(application_id), Some(channel), Some(issued_at), Some(expires_at)) = (
        text("applicationId"),
        text("channel"),
        text("issuedAt"),
        text("expiresAt"),
    ) else {
        return Err(HeadError::BadField);
    };
    let sequence = object.get("sequence").and_then(Value::as_u64);
    let releases = object.get("releases").and_then(Value::as_array);
    let issued = parse_rfc3339(issued_at);
    let expires = parse_rfc3339(expires_at);
    let (Some(sequence), Some(releases), Some(issued), Some(expires)) =
        (sequence, releases, issued, expires)
    else {
        return Err(HeadError::BadField);
    };
    if !is_uuid(application_id) || !is_slug(channel) || !(1..=MAX_SAFE_INTEGER).contains(&sequence)
    {
        return Err(HeadError::BadField);
    }
    if releases.len() > HEAD_MAX_RELEASES {
        return Err(HeadError::TooManyReleases);
    }
    let mut parsed = Vec::with_capacity(releases.len());
    for item in releases {
        let release = item
            .as_object()
            .filter(|release| exact_keys(release, &RELEASE_FIELDS))
            .ok_or(HeadError::BadField)?;
        let field = |name: &str| release.get(name).and_then(Value::as_str);
        let (Some(manifest_sha256), Some(release_id), Some(version)) = (
            field("manifestSha256"),
            field("releaseId"),
            field("version"),
        ) else {
            return Err(HeadError::BadField);
        };
        if !is_sha256_hex(manifest_sha256) || !is_uuid(release_id) || !is_version(version) {
            return Err(HeadError::BadField);
        }
        parsed.push(HeadRelease {
            manifest_sha256: manifest_sha256.to_owned(),
            release_id: release_id.to_owned(),
            version: version.to_owned(),
        });
    }
    if !parsed
        .windows(2)
        .all(|pair| pair[0].release_id < pair[1].release_id)
    {
        return Err(HeadError::UnsortedOrDuplicateReleases);
    }
    if expires <= issued {
        return Err(HeadError::ExpiryNotAfterIssue);
    }
    if expires - issued > HEAD_MAX_VALIDITY_SECONDS {
        return Err(HeadError::ValidityTooLong);
    }
    Ok(HeadV1 {
        application_id: application_id.to_owned(),
        channel: channel.to_owned(),
        expires_at: expires_at.to_owned(),
        issued_at: issued_at.to_owned(),
        releases: parsed,
        schema: HEAD_SCHEMA_V1.to_owned(),
        sequence,
    })
}

/// Canonical bytes of a head (releases sorted by `releaseId`), checked by
/// [`parse_head`] so tooling never signs a head clients would reject.
pub fn canonical_head_bytes(head: &HeadV1) -> Result<Vec<u8>, HeadError> {
    let mut sorted = head.clone();
    sorted
        .releases
        .sort_by(|a, b| a.release_id.cmp(&b.release_id));
    let value = serde_json::to_value(&sorted).map_err(|_| HeadError::BadField)?;
    let bytes = canonical_bytes(&value).ok_or(HeadError::BadField)?;
    parse_head(&bytes)?;
    Ok(bytes)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Parses `YYYY-MM-DDTHH:MM:SSZ` (UTC, second precision) into Unix seconds;
/// anything else, including out-of-range fields and instants before 1970,
/// is `None`.
pub fn parse_rfc3339(value: &str) -> Option<u64> {
    let bytes = value.as_bytes();
    if bytes.len() != 20 {
        return None;
    }
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = &bytes[range];
        part.iter().all(u8::is_ascii_digit).then(|| {
            part.iter()
                .fold(0_i64, |acc, byte| acc * 10 + i64::from(byte - b'0'))
        })
    };
    let separators = [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'Z'),
    ];
    if !separators
        .iter()
        .all(|(index, byte)| bytes[*index] == *byte)
    {
        return None;
    }
    let (year, month, day) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    let (hour, minute, second) = (digits(11..13)?, digits(14..16)?, digits(17..19)?);
    if !(1..=12).contains(&month)
        || !(1..=days_in_month(year, month)).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let seconds = days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second;
    u64::try_from(seconds).ok()
}

/// Formats Unix seconds as `YYYY-MM-DDTHH:MM:SSZ`.
pub fn format_rfc3339(unix: u64) -> String {
    let days = i64::try_from(unix / 86_400).unwrap_or(0);
    let seconds = unix % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../../docs/test-vectors/head-v1.json");

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).expect("head vectors are valid JSON")
    }

    fn text<'a>(value: &'a Value, pointer: &str) -> &'a str {
        value
            .pointer(pointer)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing string at {pointer}"))
    }

    fn time(value: &str) -> u64 {
        parse_rfc3339(value).unwrap_or_else(|| panic!("bad vector time {value}"))
    }

    fn key(v: &Value, name: &str) -> TrustedKey {
        TrustedKey::from_base64url(text(v, &format!("/keys/{name}/publicKey"))).expect("key")
    }

    fn signatures(value: &Value) -> Vec<HeadSignature> {
        serde_json::from_value(value.clone()).expect("signatures")
    }

    fn floor(value: &Value) -> Option<HeadFloor> {
        if value.is_null() {
            return None;
        }
        Some(HeadFloor {
            key_set: serde_json::from_value(value["keySet"].clone()).expect("keySet"),
            channel: text(value, "/channel").to_owned(),
            sequence: value["sequence"].as_u64().expect("sequence"),
            document_sha256: text(value, "/documentSha256").to_owned(),
            time_floor: time(text(value, "/timeFloor")),
        })
    }

    /// The whole client verification for one vector: head, then the offer.
    fn run(v: &Value, case: &Value) -> Result<VerifiedHead, HeadError> {
        let wire = WireHeadEnvelope {
            document: text(case, "/document").to_owned(),
            signatures: signatures(&case["signatures"]),
        };
        let envelope = wire.decode()?;
        let pinned: Vec<TrustedKey> = case["pinned"]
            .as_array()
            .expect("pinned")
            .iter()
            .map(|name| key(v, name.as_str().expect("key name")))
            .collect();
        let floor = floor(&case["floor"]);
        let verified = verify_head(
            &envelope,
            &HeadContext {
                application_id: text(v, "/applicationId"),
                channel: text(case, "/channel"),
                freshness_keys: &pinned,
                floor: floor.as_ref(),
                system_now_unix: time(text(case, "/now")),
            },
        )?;
        if !case["offer"].is_null() {
            let manifest = URL_SAFE_NO_PAD
                .decode(text(case, "/offer/manifest"))
                .expect("manifest");
            verified.check_offer(
                text(case, "/offer/releaseId"),
                text(case, "/offer/version"),
                &manifest,
            )?;
        }
        Ok(verified)
    }

    #[test]
    fn derives_every_vector_key_id() {
        let v = vectors();
        for name in ["freshness", "freshnessNext", "release"] {
            assert_eq!(
                key(&v, name).key_id(),
                text(&v, &format!("/keys/{name}/keyId"))
            );
        }
    }

    #[test]
    fn serializes_the_valid_head_to_the_canonical_vector_bytes() {
        let v = vectors();
        let head: HeadV1 = serde_json::from_value(v["valid"]["head"].clone()).expect("head");
        let bytes = URL_SAFE_NO_PAD
            .decode(text(&v, "/valid/canonical"))
            .expect("canonical");
        assert_eq!(canonical_head_bytes(&head), Ok(bytes.clone()));
        assert_eq!(parse_head(&bytes), Ok(head));
        assert_eq!(sha256_hex(&bytes), text(&v, "/valid/digest"));
    }

    #[test]
    fn verifies_every_vector_case() {
        let v = vectors();
        let cases = v["cases"].as_array().expect("cases");
        assert!(cases.len() >= 25);
        for case in cases {
            let name = text(case, "/name");
            let result = run(&v, case);
            let expected = text(case, "/expect");
            match result {
                Ok(verified) => {
                    assert_eq!(expected, "ok", "vector {name} passed");
                    let new_floor = floor(&case["newFloor"]).expect("ok vectors have newFloor");
                    assert_eq!(verified.new_floor(), &new_floor, "vector {name} floor");
                }
                Err(error) => {
                    assert_eq!(error.code(), expected, "vector {name}: {error:?}");
                    if let Some(detail) = case["detail"].as_str() {
                        assert_eq!(error.detail(), detail, "vector {name}");
                    }
                }
            }
        }
    }

    fn valid_case(v: &Value) -> Value {
        v["cases"]
            .as_array()
            .and_then(|cases| cases.iter().find(|case| case["name"] == "valid"))
            .cloned()
            .expect("valid case")
    }

    #[test]
    fn refuses_bad_envelopes() {
        let v = vectors();
        let case = valid_case(&v);
        let sigs = signatures(&case["signatures"]);
        let document = URL_SAFE_NO_PAD
            .decode(text(&case, "/document"))
            .expect("document");
        let keys = [key(&v, "freshness")];
        let none = HeadEnvelope {
            document: document.clone(),
            signatures: vec![],
        };
        assert_eq!(
            verify_head_signatures(&none, &keys),
            Err(HeadError::BadEnvelope)
        );
        let three = HeadEnvelope {
            document,
            signatures: vec![sigs[0].clone(), sigs[0].clone(), sigs[0].clone()],
        };
        assert_eq!(
            verify_head_signatures(&three, &keys),
            Err(HeadError::BadEnvelope)
        );
        let not_base64 = WireHeadEnvelope {
            document: "not base64!".into(),
            signatures: sigs,
        };
        assert_eq!(not_base64.decode(), Err(HeadError::BadEnvelope));
    }

    #[test]
    fn a_manifest_key_pinned_as_freshness_key_still_needs_head_bytes() {
        // Even a key pinned for both roles by mistake cannot turn a manifest
        // into a head: the schema string differs.
        let v = vectors();
        let case = v["cases"]
            .as_array()
            .and_then(|cases| {
                cases
                    .iter()
                    .find(|case| case["name"] == "manifest_replayed_as_head")
            })
            .expect("case");
        assert_eq!(run(&v, case).map(|_| ()), Err(HeadError::Schema));
    }

    #[test]
    fn floor_from_another_channel_is_discarded() {
        let v = vectors();
        let mut case = valid_case(&v);
        case["floor"] = serde_json::json!({
            "keySet": [text(&v, "/keys/freshness/keyId")],
            "channel": "beta",
            "sequence": 9_007_199_254_740_991_u64,
            "documentSha256": "0".repeat(64),
            "timeFloor": "2027-06-01T00:00:00Z"
        });
        let verified = run(&v, &case).expect("floor of another channel is ignored");
        assert_eq!(verified.new_floor().sequence, 17);
        assert_eq!(verified.fixed_now(), time("2026-12-20T00:00:00Z"));
    }

    #[test]
    fn expiry_is_exclusive_and_the_floor_only_moves_forward() {
        let v = vectors();
        let mut case = valid_case(&v);
        case["now"] = Value::from("2027-01-01T00:00:00Z");
        assert_eq!(run(&v, &case).map(|_| ()), Err(HeadError::Expired));
        case["now"] = Value::from("2026-12-31T23:59:59Z");
        let verified = run(&v, &case).expect("one second left");
        assert_eq!(
            verified.new_floor().time_floor,
            time("2026-12-18T00:00:00Z")
        );

        // A higher time floor already recorded is kept.
        case["floor"] = serde_json::json!({
            "keySet": [text(&v, "/keys/freshness/keyId")],
            "channel": "stable",
            "sequence": 16,
            "documentSha256": "0".repeat(64),
            "timeFloor": "2026-12-25T00:00:00Z"
        });
        case["now"] = Value::from("2026-12-20T00:00:00Z");
        let verified = run(&v, &case).expect("floor below expiry");
        assert_eq!(
            verified.new_floor().time_floor,
            time("2026-12-25T00:00:00Z")
        );
        assert_eq!(verified.fixed_now(), time("2026-12-25T00:00:00Z"));
    }

    #[test]
    fn offers_must_match_id_version_and_digest() {
        let v = vectors();
        let case = valid_case(&v);
        let verified = run(&v, &case).expect("valid");
        let manifest = URL_SAFE_NO_PAD
            .decode(text(&v, "/cases/1/offer/manifest"))
            .expect("manifest");
        let release = text(&v, "/cases/1/offer/releaseId");
        assert_eq!(
            verified.check_offer(release, "1.4.0-beta.2", &manifest),
            Ok(())
        );
        assert_eq!(
            verified.check_offer(release, "1.4.0", &manifest),
            Err(HeadError::OfferNotInHead)
        );
        assert_eq!(
            verified.check_offer(release, "1.4.0-beta.2", b"other bytes"),
            Err(HeadError::OfferNotInHead)
        );
    }

    #[test]
    fn rfc3339_round_trips_and_refuses_other_forms() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_rfc3339("2027-01-01T00:00:00Z"), Some(1_798_761_600));
        assert_eq!(parse_rfc3339("2000-02-29T00:00:00Z"), Some(951_782_400));
        assert_eq!(format_rfc3339(1_798_761_600), "2027-01-01T00:00:00Z");
        for bad in [
            "2027-02-29T00:00:00Z",
            "2027-01-01T24:00:00Z",
            "2027-01-01T00:00:60Z",
            "2027-13-01T00:00:00Z",
            "2027-01-01 00:00:00Z",
            "2027-01-01T00:00:00.000Z",
            "2027-01-01T00:00:00+00:00",
            "1969-12-31T23:59:59Z",
        ] {
            assert_eq!(parse_rfc3339(bad), None, "{bad}");
        }
        for unix in [0, 951_782_400, 1_798_761_600, 4_102_444_799] {
            assert_eq!(parse_rfc3339(&format_rfc3339(unix)), Some(unix));
        }
    }

    #[test]
    fn rejects_malformed_fields() {
        let v = vectors();
        let valid: HeadV1 = serde_json::from_value(v["valid"]["head"].clone()).expect("head");
        let encode = |head: &HeadV1| {
            canonical_bytes(&serde_json::to_value(head).expect("value")).expect("domain")
        };
        let mut bad = valid.clone();
        bad.sequence = 0;
        assert_eq!(parse_head(&encode(&bad)), Err(HeadError::BadField));
        let mut bad = valid.clone();
        bad.channel = "Stable".into();
        assert_eq!(parse_head(&encode(&bad)), Err(HeadError::BadField));
        let mut bad = valid.clone();
        bad.channel = "-stable".into();
        assert_eq!(parse_head(&encode(&bad)), Err(HeadError::BadField));
        let mut bad = valid.clone();
        bad.application_id = bad.application_id.to_uppercase();
        assert_eq!(parse_head(&encode(&bad)), Err(HeadError::BadField));
        let mut bad = valid.clone();
        bad.releases[0].version = "v1.0.0".into();
        assert_eq!(parse_head(&encode(&bad)), Err(HeadError::BadField));
        let mut bad = valid.clone();
        bad.sequence = MAX_SAFE_INTEGER + 1;
        let unsafe_integer = serde_json::to_vec(&bad).expect("json");
        assert_eq!(parse_head(&unsafe_integer), Err(HeadError::BadField));
        assert_eq!(
            parse_head(br#"{"schema":"shipmap.head.v1","sequence":true}"#),
            Err(HeadError::BadField)
        );
        assert_eq!(parse_head(b"[1,2]"), Err(HeadError::NotJson));
        assert_eq!(parse_head(b"{"), Err(HeadError::NotJson));
        let mut empty = valid;
        empty.releases.clear();
        assert!(parse_head(&encode(&empty)).is_ok());
    }
}
