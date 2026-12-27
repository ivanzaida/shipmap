//! Shipmap updater primitives.
//!
//! Verifies signed update offers against keys pinned in the application
//! (ADR 0004/0009), downloads artifacts with size and SHA-256 verification,
//! and hands only verified artifacts to platform installer adapters. The SDK
//! must never install unverified bytes.

pub mod adapter;
pub mod download;
pub mod error;
pub mod head;
pub mod linux;
pub mod macos;
pub mod manifest;
mod process;
pub mod verify;
mod wait;

pub use adapter::{InstallError, MsiUi, PlatformAdapter, WindowsMsiAdapter, PROCESS_WAIT_SECONDS};
pub use download::{download_verified, VerifiedArtifact};
pub use error::UpdateError;
pub use head::{
    verify_head, HeadContext, HeadEnvelope, HeadError, HeadFloor, HeadSignature, VerifiedHead,
    WireHeadEnvelope,
};
pub use linux::{LinuxAppImageAdapter, LinuxPackageAdapter, LinuxTarballAdapter};
pub use macos::{MacAppBundleAdapter, MacPkgAdapter};
pub use verify::{
    verify_offer, Target, TrustedKey, UntrustedOffer, VerificationPolicy, VerifiedOffer,
};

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
