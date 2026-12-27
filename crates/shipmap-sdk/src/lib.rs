//! Shipmap client SDK.
//!
//! Registers the installation, checks for updates, verifies every offer
//! against keys pinned in the application and downloads artifacts that are
//! verified before an installer ever sees them. Construction performs no
//! network I/O and every call has timeouts, so Shipmap availability never
//! blocks application startup. The crate is independent of any UI framework.

pub mod backoff;
mod client;
pub mod cohort;
mod config;
mod context;
mod credential;
mod error;
mod freshness;
pub mod state;
mod time;

pub use client::{LaunchReport, ReleaseHistoryEntry, ShipmapClient, UpdateCheck, UpdateOffer};
pub use config::{EnrollmentToken, ShipmapConfig};
pub use context::UpdateContext;
pub use credential::CredentialStorage;
pub use error::SdkError;
pub use freshness::{FreshnessFailure, FreshnessPolicy, FreshnessResult, FreshnessStatus};
pub use shipmap_updater::{
    InstallError, LinuxAppImageAdapter, LinuxPackageAdapter, LinuxTarballAdapter,
    MacAppBundleAdapter, MacPkgAdapter, MsiUi, PlatformAdapter, Target, TrustedKey,
    VerifiedArtifact, WindowsMsiAdapter,
};

/// The version of this SDK crate, reported to the server as `sdkVersion`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Keeps the README's example compiling.
#[cfg(doctest)]
#[doc = include_str!("../README.md")]
struct Readme;

#[cfg(test)]
mod tests {
    use super::VERSION;

    #[test]
    fn exposes_a_numeric_crate_version() {
        assert!(VERSION.chars().next().is_some_and(|c| c.is_ascii_digit()));
    }
}
