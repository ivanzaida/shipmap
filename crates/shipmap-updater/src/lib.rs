//! Shipmap updater primitives.
//!
//! M2 adds signed-manifest verification shared with the API through the
//! ADR 0009 test vectors. Artifact download, digest verification and the
//! platform adapter interfaces arrive in milestone M4. The SDK must never
//! install unverified bytes.

pub mod manifest;

/// The version of this updater crate.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::VERSION;

    #[test]
    fn exposes_a_numeric_crate_version() {
        assert!(VERSION.chars().next().is_some_and(|c| c.is_ascii_digit()));
    }
}
