//! Bounded, verified artifact download.
//!
//! The artifact is streamed into a freshly created file (never following an
//! existing path), hashed while it arrives, aborted as soon as it exceeds the
//! signed size, and only renamed to its final name after size and SHA-256
//! match the signed manifest. A [`VerifiedArtifact`] can only be produced
//! here, so installers cannot receive unverified bytes.

use crate::error::UpdateError;
use crate::verify::VerifiedOffer;
use semver::Version;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

/// An artifact whose bytes on disk matched the signed manifest when written.
#[derive(Debug)]
pub struct VerifiedArtifact {
    path: PathBuf,
    release_id: String,
    version: Version,
    package_type: String,
    size: u64,
    sha256: String,
}

impl VerifiedArtifact {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn release_id(&self) -> &str {
        &self.release_id
    }
    pub fn version(&self) -> &Version {
        &self.version
    }
    pub fn package_type(&self) -> &str {
        &self.package_type
    }
    /// The signed SHA-256 (lowercase hex), for installers that verify a copy
    /// of their own, such as the Linux package adapter's root helper.
    pub(crate) fn sha256(&self) -> &str {
        &self.sha256
    }

    /// Re-hashes the file right before installation, so a file replaced on
    /// disk after download is never handed to an installer.
    pub fn reverify(&self) -> Result<(), UpdateError> {
        self.stream_verified(&mut std::io::sink())
    }

    /// Writes the file's bytes to `destination` while hashing them, and
    /// fails unless exactly the signed size and SHA-256 went through. The
    /// caller must discard what it received when this fails: the mismatch is
    /// only known after the last byte.
    pub(crate) fn stream_verified(&self, destination: &mut impl Write) -> Result<(), UpdateError> {
        let metadata = fs::symlink_metadata(&self.path)?;
        if !metadata.is_file() {
            return Err(UpdateError::UnsafeDirectory);
        }
        if metadata.len() != self.size {
            return Err(UpdateError::SizeMismatch);
        }
        let mut file = File::open(&self.path)?;
        let mut hasher = Sha256::new();
        let mut buffer = vec![0_u8; 64 * 1024];
        let mut total: u64 = 0;
        loop {
            let read = file.read(&mut buffer)?;
            if read == 0 {
                break;
            }
            let chunk = buffer.get(..read).ok_or(UpdateError::SizeMismatch)?;
            total = total.saturating_add(read as u64);
            if total > self.size {
                return Err(UpdateError::SizeMismatch);
            }
            hasher.update(chunk);
            destination.write_all(chunk)?;
        }
        destination.flush()?;
        if total != self.size {
            return Err(UpdateError::SizeMismatch);
        }
        if hex(&hasher.finalize()) != self.sha256 {
            return Err(UpdateError::DigestMismatch);
        }
        Ok(())
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn extension(package_type: &str) -> &'static str {
    match package_type {
        "msi" => "msi",
        "msix" => "msix",
        "nsis" => "exe",
        "dmg" => "dmg",
        "pkg" => "pkg",
        "app-tar-gz" | "tar-gz" => "tar.gz",
        "appimage" => "AppImage",
        "deb" => "deb",
        "rpm" => "rpm",
        "zip" => "zip",
        _ => "bin",
    }
}

/// Removes the partial file unless it was successfully renamed.
struct PartialFile {
    path: PathBuf,
    keep: bool,
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Reads a chunk of the response body. A transport failure surfaces as an
/// `io::Error` wrapping the `reqwest::Error`; it is unwrapped so it stays a
/// retryable [`UpdateError::Http`] rather than a local I/O failure.
fn read_chunk(body: &mut impl Read, buffer: &mut [u8]) -> Result<usize, UpdateError> {
    loop {
        match body.read(buffer) {
            Ok(read) => return Ok(read),
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => {
                return Err(match error.into_inner() {
                    Some(inner) => match inner.downcast::<reqwest::Error>() {
                        Ok(transport) => UpdateError::Http(*transport),
                        Err(other) => UpdateError::Io(std::io::Error::other(other)),
                    },
                    None => UpdateError::Io(std::io::Error::other("download read failed")),
                })
            }
        }
    }
}

/// Downloads `url` into `directory` and verifies it against `offer`.
/// Blocking: call it from a plain thread, not from inside an async task.
pub fn download_verified(
    client: &reqwest::blocking::Client,
    url: &str,
    offer: &VerifiedOffer,
    directory: &Path,
) -> Result<VerifiedArtifact, UpdateError> {
    let metadata = fs::symlink_metadata(directory).map_err(|_| UpdateError::UnsafeDirectory)?;
    if !metadata.is_dir() {
        return Err(UpdateError::UnsafeDirectory);
    }
    // The release id was checked against the signed manifest; reject anything
    // that is not a plain UUID so it can never form a path component.
    let release_id = offer.release_id();
    if uuid::Uuid::parse_str(release_id).is_err() {
        return Err(UpdateError::OfferMismatch);
    }
    let expected = offer.artifact();
    let final_path = directory.join(format!(
        "shipmap-{release_id}.{}",
        extension(&expected.package_type)
    ));
    let partial_path = directory.join(format!(".shipmap-{}.partial", uuid::Uuid::new_v4()));

    let mut response = client.get(url).send()?;
    if !response.status().is_success() {
        return Err(UpdateError::HttpStatus(response.status().as_u16()));
    }
    if response
        .content_length()
        .is_some_and(|length| length > expected.size)
    {
        return Err(UpdateError::TooLarge);
    }

    // create_new fails if anything (including a symlink) already exists.
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&partial_path)?;
    let mut partial = PartialFile {
        path: partial_path.clone(),
        keep: false,
    };
    let mut hasher = Sha256::new();
    let mut received: u64 = 0;
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = read_chunk(&mut response, &mut buffer)?;
        if read == 0 {
            break;
        }
        let chunk = buffer.get(..read).ok_or(UpdateError::SizeMismatch)?;
        received = received.saturating_add(read as u64);
        if received > expected.size {
            return Err(UpdateError::TooLarge);
        }
        hasher.update(chunk);
        file.write_all(chunk)?;
    }
    file.sync_all()?;
    drop(file);

    if received != expected.size {
        return Err(UpdateError::SizeMismatch);
    }
    let sha256 = hex(&hasher.finalize());
    if sha256 != expected.sha256 {
        return Err(UpdateError::DigestMismatch);
    }

    if fs::symlink_metadata(&final_path).is_ok() {
        fs::remove_file(&final_path)?;
    }
    fs::rename(&partial_path, &final_path)?;
    partial.keep = true;

    Ok(VerifiedArtifact {
        path: final_path,
        release_id: release_id.to_owned(),
        version: offer.version().clone(),
        package_type: expected.package_type.clone(),
        size: expected.size,
        sha256,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn artifact(dir: &Path, bytes: &[u8]) -> VerifiedArtifact {
        let path = dir.join("shipmap-x.AppImage");
        fs::write(&path, bytes).expect("artifact");
        VerifiedArtifact {
            path,
            release_id: "x".into(),
            version: Version::new(2, 0, 0),
            package_type: "appimage".into(),
            size: bytes.len() as u64,
            sha256: hex(&Sha256::digest(bytes)),
        }
    }

    #[test]
    fn streams_exactly_the_verified_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let artifact = artifact(dir.path(), b"verified bytes");
        let mut copy = Vec::new();
        artifact.stream_verified(&mut copy).expect("intact");
        assert_eq!(copy, b"verified bytes");
    }

    #[test]
    fn reports_bytes_changed_after_download() {
        let dir = tempfile::tempdir().expect("tempdir");
        let artifact = artifact(dir.path(), b"verified bytes");
        fs::write(artifact.path(), b"verified bytez").expect("tamper");
        assert!(matches!(
            artifact.stream_verified(&mut Vec::new()),
            Err(UpdateError::DigestMismatch)
        ));
        fs::write(artifact.path(), b"verified").expect("truncate");
        assert!(matches!(
            artifact.stream_verified(&mut Vec::new()),
            Err(UpdateError::SizeMismatch)
        ));
    }
}
