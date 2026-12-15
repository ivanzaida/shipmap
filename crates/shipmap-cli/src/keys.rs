//! Publisher signing keys. Private keys stay on the publisher's machine or CI
//! secret store; they are never sent to Shipmap or printed (ADR 0004).

use crate::error::CliError;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use shipmap_updater::TrustedKey;
use std::io::Write;
use std::path::Path;

pub struct PublisherKey {
    signing: SigningKey,
}

impl PublisherKey {
    pub fn generate() -> Result<Self, CliError> {
        let mut seed = [0_u8; 32];
        getrandom::getrandom(&mut seed)
            .map_err(|e| CliError::Local(format!("no OS randomness: {e}")))?;
        Ok(Self {
            signing: SigningKey::from_bytes(&seed),
        })
    }

    /// Reads an unpadded base64url 32-byte seed (the format `key generate` writes).
    pub fn load(path: &Path) -> Result<Self, CliError> {
        let text = std::fs::read_to_string(path).map_err(|e| {
            CliError::Local(format!("cannot read signing key {}: {e}", path.display()))
        })?;
        let seed: [u8; 32] = URL_SAFE_NO_PAD
            .decode(text.trim())
            .ok()
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or_else(|| {
                CliError::Local("signing key file is not a base64url 32-byte seed".into())
            })?;
        Ok(Self {
            signing: SigningKey::from_bytes(&seed),
        })
    }

    /// Writes the seed to a new file (never overwrites), owner-only on Unix.
    pub fn save_new(&self, path: &Path) -> Result<(), CliError> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(path)
            .map_err(|e| CliError::Local(format!("cannot create {}: {e}", path.display())))?;
        file.write_all(URL_SAFE_NO_PAD.encode(self.signing.to_bytes()).as_bytes())?;
        file.write_all(b"\n")?;
        file.sync_all()?;
        Ok(())
    }

    pub fn public_key(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.signing.verifying_key().to_bytes())
    }

    pub fn key_id(&self) -> String {
        TrustedKey::from_bytes(self.signing.verifying_key().to_bytes())
            .key_id()
            .to_owned()
    }

    pub fn sign(&self, bytes: &[u8]) -> String {
        URL_SAFE_NO_PAD.encode(self.signing.sign(bytes).to_bytes())
    }
}
