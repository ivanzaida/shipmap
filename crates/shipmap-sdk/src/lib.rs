//! Shipmap client SDK.
//!
//! M3 adds the rollout cohort function shared with the server through test
//! vectors. Installation registration, update checks, verification and
//! update-attempt reporting arrive in milestone M4; this crate must remain
//! independent of any UI framework.

pub mod cohort;

/// The version of this SDK crate.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::VERSION;

    #[test]
    fn exposes_a_numeric_crate_version() {
        assert!(VERSION.chars().next().is_some_and(|c| c.is_ascii_digit()));
    }
}
