//! Where the installation credential is kept (ADR 0017).
//!
//! By default the credential lives in the app-scoped state file (ADR 0010).
//! With the `os-credential-store` feature it is kept in the OS credential
//! store instead, keyed by application and installation ID, and the state
//! file holds only the installation ID. Every store failure falls back to the
//! state file: Shipmap never stops the host application from starting or
//! updating because a keychain is locked or missing. The credential itself is
//! never logged, formatted into an error or reported.

use std::sync::{Mutex, PoisonError};

/// Where the installation credential is kept, as reported by
/// [`ShipmapClient::credential_storage`](crate::ShipmapClient::credential_storage).
/// Never contains the credential.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum CredentialStorage {
    /// In the app-scoped state file: the `os-credential-store` feature is
    /// off or disabled in the configuration.
    StateFile,
    /// The OS credential store has not been needed yet in this process. It
    /// is first consulted when the SDK needs the credential (an update check
    /// or a report flush), never during `initialize`.
    Pending,
    /// In the OS credential store; the state file holds no credential.
    OsStore,
    /// The OS credential store failed, so the credential stays in (or was
    /// written to) the state file and the SDK keeps working. The store is
    /// not touched again in this process and is retried on the next launch,
    /// which moves the credential into it if it works by then. `reason`
    /// describes the store failure and never contains the credential.
    StateFileFallback { reason: String },
}

/// A store failure, described without the credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StoreFailure(pub(crate) String);

/// A secret store keyed by installation ID. The real implementation is the
/// OS credential store; tests use an in-memory fake.
pub(crate) trait SecretStore: Send + Sync {
    fn read(&self, installation_id: &str) -> Result<Option<String>, StoreFailure>;
    fn write(&self, installation_id: &str, credential: &str) -> Result<(), StoreFailure>;
    /// Deleting an entry that does not exist succeeds.
    fn delete(&self, installation_id: &str) -> Result<(), StoreFailure>;
}

/// The optional secret store plus where the credential ended up in this
/// process. Store I/O never happens under the client's state lock.
pub(crate) struct Credentials {
    store: Option<Box<dyn SecretStore>>,
    storage: Mutex<CredentialStorage>,
}

impl Credentials {
    pub(crate) fn new(store: Option<Box<dyn SecretStore>>) -> Self {
        let storage = if store.is_some() {
            CredentialStorage::Pending
        } else {
            CredentialStorage::StateFile
        };
        Self {
            store,
            storage: Mutex::new(storage),
        }
    }

    pub(crate) fn storage(&self) -> CredentialStorage {
        self.storage
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    fn set_storage(&self, storage: CredentialStorage) {
        *self.storage.lock().unwrap_or_else(PoisonError::into_inner) = storage;
    }

    /// The store, unless there is none or it already failed in this process.
    fn usable_store(&self) -> Option<&dyn SecretStore> {
        let store = self.store.as_deref()?;
        match self.storage() {
            CredentialStorage::StateFileFallback { .. } => None,
            _ => Some(store),
        }
    }

    fn fall_back(&self, failure: StoreFailure) {
        self.set_storage(CredentialStorage::StateFileFallback { reason: failure.0 });
    }

    /// Puts the credential into the store. `true` means the store holds it
    /// and the state file must not; `false` means it stays in the file.
    pub(crate) fn put(&self, installation_id: &str, credential: &str) -> bool {
        let Some(store) = self.usable_store() else {
            return false;
        };
        match store.write(installation_id, credential) {
            Ok(()) => {
                self.set_storage(CredentialStorage::OsStore);
                true
            }
            Err(failure) => {
                self.fall_back(failure);
                false
            }
        }
    }

    /// Reads the credential for a known installation. `None` means there is
    /// no usable credential (no store, a failed store or no entry), so the
    /// installation registers again and keeps the new credential wherever
    /// `put` can put it.
    pub(crate) fn get(&self, installation_id: &str) -> Option<String> {
        let store = self.usable_store()?;
        match store.read(installation_id) {
            Ok(credential) => {
                self.set_storage(CredentialStorage::OsStore);
                credential
            }
            Err(failure) => {
                self.fall_back(failure);
                None
            }
        }
    }

    /// Best-effort removal of a credential the server no longer accepts. A
    /// failure is ignored: the entry only names an installation that no
    /// longer authenticates.
    pub(crate) fn forget(&self, installation_id: &str) {
        if let Some(store) = self.usable_store() {
            let _ = store.delete(installation_id);
        }
    }
}

#[cfg(feature = "os-credential-store")]
pub(crate) use os::OsSecretStore;

#[cfg(feature = "os-credential-store")]
mod os {
    use super::{SecretStore, StoreFailure};
    use keyring_core::api::CredentialStore;
    use keyring_core::{Entry, Error};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, PoisonError};

    /// Windows Credential Manager, macOS login Keychain or Linux Secret
    /// Service, through `keyring-core` and the platform store crates. The
    /// platform store is created on first use (on Linux that opens a D-Bus
    /// connection), never in `initialize`, and never installed as the
    /// process-wide default store, so it cannot interfere with a host
    /// application's own keyring use.
    pub(crate) struct OsSecretStore {
        service: String,
        store: Mutex<Option<Arc<CredentialStore>>>,
    }

    impl OsSecretStore {
        pub(crate) fn new(application_id: &str) -> Self {
            Self {
                service: format!("shipmap:{application_id}"),
                store: Mutex::new(None),
            }
        }

        fn entry(&self, installation_id: &str) -> Result<Entry, StoreFailure> {
            let store = {
                let mut cached = self.store.lock().unwrap_or_else(PoisonError::into_inner);
                match cached.as_ref() {
                    Some(store) => Arc::clone(store),
                    None => {
                        let store = platform_store().map_err(|e| describe(&e))?;
                        *cached = Some(Arc::clone(&store));
                        store
                    }
                }
            };
            // Windows: keep the credential on this machine instead of the
            // default roaming ("Enterprise") persistence. Other stores take
            // no modifiers.
            let modifiers: HashMap<&str, &str> = if cfg!(windows) {
                HashMap::from([("persistence", "Local")])
            } else {
                HashMap::new()
            };
            Entry::new_in_store_with_modifiers(&store, &self.service, installation_id, &modifiers)
                .map_err(|e| describe(&e))
        }
    }

    impl SecretStore for OsSecretStore {
        fn read(&self, installation_id: &str) -> Result<Option<String>, StoreFailure> {
            match self.entry(installation_id)?.get_password() {
                Ok(credential) => Ok(Some(credential)),
                Err(Error::NoEntry) => Ok(None),
                Err(error) => Err(describe(&error)),
            }
        }

        fn write(&self, installation_id: &str, credential: &str) -> Result<(), StoreFailure> {
            self.entry(installation_id)?
                .set_password(credential)
                .map_err(|e| describe(&e))
        }

        fn delete(&self, installation_id: &str) -> Result<(), StoreFailure> {
            match self.entry(installation_id)?.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => Ok(()),
                Err(error) => Err(describe(&error)),
            }
        }
    }

    #[cfg(windows)]
    fn platform_store() -> keyring_core::Result<Arc<CredentialStore>> {
        let store: Arc<CredentialStore> = windows_native_keyring_store::Store::new()?;
        Ok(store)
    }

    #[cfg(target_os = "macos")]
    fn platform_store() -> keyring_core::Result<Arc<CredentialStore>> {
        let store: Arc<CredentialStore> = apple_native_keyring_store::keychain::Store::new()?;
        Ok(store)
    }

    #[cfg(all(
        unix,
        not(any(target_os = "macos", target_os = "ios", target_os = "android"))
    ))]
    fn platform_store() -> keyring_core::Result<Arc<CredentialStore>> {
        let store: Arc<CredentialStore> = zbus_secret_service_keyring_store::Store::new()?;
        Ok(store)
    }

    #[cfg(not(any(
        windows,
        target_os = "macos",
        all(
            unix,
            not(any(target_os = "macos", target_os = "ios", target_os = "android"))
        )
    )))]
    fn platform_store() -> keyring_core::Result<Arc<CredentialStore>> {
        Err(Error::NotSupportedByStore(
            "no OS credential store on this platform".into(),
        ))
    }

    /// A bounded description of a store error. Variants that carry secret
    /// bytes (`BadEncoding`, `BadDataFormat`) are never formatted with them.
    fn describe(error: &Error) -> StoreFailure {
        StoreFailure(match error {
            Error::NoStorageAccess(cause) => {
                format!("the OS credential store is not accessible: {cause}")
            }
            Error::PlatformFailure(cause) => format!("the OS credential store failed: {cause}"),
            Error::BadEncoding(_) | Error::BadDataFormat(..) => {
                "the stored credential is malformed".into()
            }
            Error::NoDefaultStore | Error::NotSupportedByStore(_) => {
                "no OS credential store is available".into()
            }
            _ => "the OS credential store rejected the request".into(),
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// Deletes the test entry however the test ends.
        struct Cleanup<'a>(&'a OsSecretStore, String);

        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = self.0.delete(&self.1);
            }
        }

        /// Talks to the real OS store, so it runs only when
        /// `SHIPMAP_TEST_OS_CREDENTIAL_STORE=1` is set.
        #[test]
        fn round_trips_through_the_real_os_store() {
            if std::env::var("SHIPMAP_TEST_OS_CREDENTIAL_STORE").as_deref() != Ok("1") {
                eprintln!("skipped: set SHIPMAP_TEST_OS_CREDENTIAL_STORE=1 to use the OS store");
                return;
            }
            let store = OsSecretStore::new("shipmap-sdk-test");
            let installation = uuid::Uuid::new_v4().to_string();
            let _cleanup = Cleanup(&store, installation.clone());

            assert_eq!(store.read(&installation), Ok(None));
            store.write(&installation, "smi_test_first").expect("write");
            assert_eq!(store.read(&installation), Ok(Some("smi_test_first".into())));
            store
                .write(&installation, "smi_test_second")
                .expect("overwrite");
            assert_eq!(
                store.read(&installation),
                Ok(Some("smi_test_second".into()))
            );
            store.delete(&installation).expect("delete");
            assert_eq!(store.read(&installation), Ok(None));
            store
                .delete(&installation)
                .expect("deleting twice succeeds");
        }
    }
}

#[cfg(test)]
pub(crate) mod fake {
    use super::{SecretStore, StoreFailure};
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex, PoisonError};

    /// In-memory store shared between clients, with switchable failures.
    #[derive(Clone, Default)]
    pub(crate) struct FakeStore {
        pub(crate) entries: Arc<Mutex<HashMap<String, String>>>,
        pub(crate) failing: Arc<Mutex<bool>>,
    }

    impl FakeStore {
        pub(crate) fn failing() -> Self {
            let store = Self::default();
            store.set_failing(true);
            store
        }

        pub(crate) fn set_failing(&self, failing: bool) {
            *self.failing.lock().unwrap_or_else(PoisonError::into_inner) = failing;
        }

        pub(crate) fn get(&self, installation_id: &str) -> Option<String> {
            self.entries
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(installation_id)
                .cloned()
        }

        fn check(&self) -> Result<(), StoreFailure> {
            if *self.failing.lock().unwrap_or_else(PoisonError::into_inner) {
                Err(StoreFailure("the keychain is locked".into()))
            } else {
                Ok(())
            }
        }
    }

    impl SecretStore for FakeStore {
        fn read(&self, installation_id: &str) -> Result<Option<String>, StoreFailure> {
            self.check()?;
            Ok(self.get(installation_id))
        }

        fn write(&self, installation_id: &str, credential: &str) -> Result<(), StoreFailure> {
            self.check()?;
            self.entries
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .insert(installation_id.into(), credential.into());
            Ok(())
        }

        fn delete(&self, installation_id: &str) -> Result<(), StoreFailure> {
            self.check()?;
            self.entries
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .remove(installation_id);
            Ok(())
        }
    }
}
