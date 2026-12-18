//! Errors for update verification, download and installation.

use crate::head::HeadError;
use crate::manifest::ManifestError;

/// Why an update offer or artifact was rejected. Every variant means the bytes
/// must not be installed.
#[derive(Debug, thiserror::Error)]
pub enum UpdateError {
    #[error("the offer is signed by a key that is not pinned in the application")]
    UntrustedKey,
    #[error("manifest verification failed: {0:?}")]
    Manifest(ManifestError),
    /// The channel head refused the offer (ADR 0021).
    #[error("channel head check failed: {0}")]
    Head(HeadError),
    #[error("the manifest is for another application")]
    WrongApplication,
    #[error("the manifest does not match the offered release or version")]
    OfferMismatch,
    #[error("the manifest has no artifact for this platform target")]
    TargetMissing,
    #[error("the offered version is not newer than the installed version")]
    NotNewer,
    #[error("the offered version is not valid SemVer")]
    InvalidVersion,
    #[error("the artifact is larger than the allowed maximum")]
    TooLarge,
    #[error("the downloaded artifact size does not match the signed manifest")]
    SizeMismatch,
    #[error("the downloaded artifact SHA-256 does not match the signed manifest")]
    DigestMismatch,
    #[error("the download directory is missing, not a directory or a symbolic link")]
    UnsafeDirectory,
    #[error("download failed: {0}")]
    Http(#[from] reqwest::Error),
    #[error("download returned HTTP status {0}")]
    HttpStatus(u16),
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
}

impl From<HeadError> for UpdateError {
    fn from(error: HeadError) -> Self {
        UpdateError::Head(error)
    }
}

impl From<ManifestError> for UpdateError {
    fn from(error: ManifestError) -> Self {
        UpdateError::Manifest(error)
    }
}
