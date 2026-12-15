//! Shipmap client SDK.
//!
//! M0 establishes the crate boundary. Installation registration, update checks,
//! verification and telemetry arrive in milestone M4; this crate must remain
//! independent of any UI framework.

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
