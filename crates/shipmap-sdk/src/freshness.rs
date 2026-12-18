//! Metadata freshness (ADR 0021): what the application build decides about
//! signed channel heads, and what the last check found.

use shipmap_updater::HeadError;

/// How the SDK treats the channel's signed head. Fixed in the application
/// build; never taken from the server.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum FreshnessPolicy {
    /// Heads are ignored; behavior is unchanged from before ADR 0021.
    #[default]
    Off,
    /// Heads are verified and the result recorded (see
    /// [`crate::ShipmapClient::freshness_status`]); nothing is ever blocked.
    Monitor,
    /// Every check needs a valid head: offers outside it, and any answer
    /// without a valid head, become [`crate::UpdateCheck::MetadataStale`].
    Enforce,
}

/// Why the channel head was not accepted, as one of the bounded codes of
/// ADR 0021.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FreshnessFailure {
    /// The server sent no head although one is required, or one was seen
    /// before for this channel.
    HeadMissing,
    /// The head expired (by `max(system clock, time floor)`). A clock set far
    /// ahead also ends here: the application may suggest checking the date
    /// and time.
    HeadExpired,
    /// The head is older than one already seen, or a different head with the
    /// same sequence was seen (replay or equivocation).
    HeadRollback,
    /// The head is not validly signed by a pinned freshness key, or is
    /// malformed, or names another application or channel.
    HeadInvalid,
    /// The offered release is not listed in the channel head.
    OfferNotInHead,
}

impl FreshnessFailure {
    /// `head_missing`, `head_expired`, `head_rollback`, `head_invalid` or
    /// `offer_not_in_head`.
    pub fn code(&self) -> &'static str {
        match self {
            Self::HeadMissing => "head_missing",
            Self::HeadExpired => "head_expired",
            Self::HeadRollback => "head_rollback",
            Self::HeadInvalid => "head_invalid",
            Self::OfferNotInHead => "offer_not_in_head",
        }
    }
}

impl From<HeadError> for FreshnessFailure {
    fn from(error: HeadError) -> Self {
        match error.code() {
            "head_missing" => Self::HeadMissing,
            "head_expired" => Self::HeadExpired,
            "head_rollback" => Self::HeadRollback,
            "offer_not_in_head" => Self::OfferNotInHead,
            _ => Self::HeadInvalid,
        }
    }
}

impl std::fmt::Display for FreshnessFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

/// The outcome of the most recent head check in this process.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FreshnessResult {
    /// No update check ran yet with a policy other than `Off`.
    NotChecked,
    /// No head was sent and none was ever seen for this channel (monitor
    /// mode before the publisher started signing heads).
    NotPresent,
    Verified {
        sequence: u64,
        expires_at_unix: u64,
    },
    Failed(FreshnessFailure),
}

/// Local freshness state for the application's own UI. Informational only:
/// the SDK has already applied the policy.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FreshnessStatus {
    pub policy: FreshnessPolicy,
    pub last_result: FreshnessResult,
    /// Sequence of the newest head accepted for the pinned key set and
    /// channel.
    pub floor_sequence: Option<u64>,
    /// The time floor (Unix seconds) the expiry check never goes below.
    pub time_floor_unix: Option<u64>,
    /// Whole days since a valid head was last accepted.
    pub days_since_last_valid_head: Option<u64>,
    /// The last valid head lists a version newer than the one running. A lag
    /// signal, not a security decision: staged rollouts make it legitimate.
    pub newer_version_in_head: bool,
}
