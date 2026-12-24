# ADR 0017: Optional OS credential store for the installation credential

- **Status:** Accepted
- **Date:** 2026-12-18
- **Refines:** ADR 0010 (client trust and local state)

## Context

HANDOVER §10 asks the SDK to keep installation identity in app-scoped durable
storage, using OS credential storage "when practical". ADR 0010 kept the
installation credential (`smi_…`) in the state file `shipmap-state.json` and
recorded that as a deviation: keychain integration adds native dependencies
to every host application. It left OS credential storage for later, behind
the same state interface.

Some hosts want the credential out of plain files, for example because their
data directory is synced or backed up. Others do not want platform keychain
dependencies or keychain prompts. The SDK must never stop the application
from starting, whatever the keychain does.

## Decision

### An opt-in Cargo feature

`shipmap-sdk` gets the feature `os-credential-store`, off by default. Without
it nothing changes: no new dependencies, and the credential stays in the
state file as in ADR 0010. With it, `ShipmapConfig::use_os_credential_store`
(default `true`) lets the host switch the store off at run time, for example
for a portable mode.

The stores are:

- Windows Credential Manager, with `Local` persistence (this machine only,
  not the roaming `Enterprise` default);
- the macOS login Keychain;
- the Secret Service over D-Bus on Linux and other Unix systems.

The SDK uses `keyring-core` 1.x and the platform store crates
`windows-native-keyring-store`, `apple-native-keyring-store` (`keychain`) and
`zbus-secret-service-keyring-store` (`crypto-rust`, pure Rust, no `libdbus`).
It does not use the all-in-one `keyring` 4.x crate: that crate installs a
process-wide default store, which could clash with a host application's own
keyring use, and its documentation points libraries to `keyring-core` and the
store crates. The SDK creates its own store instance and never sets the
global default. Shipmap code has no `unsafe`; the platform crates contain the
FFI.

### What goes where

- The entry is keyed by service `shipmap:<applicationId>` and user
  `<installationId>`. A credential is therefore read only for the
  installation ID in the state file and can never be paired with the wrong
  installation.
- The state file keeps the installation ID and everything else that is not
  secret. When the store holds the credential, the file holds none: `save`
  leaves it out (`SdkState::credential_in_os_store`, never serialized).
- A new registration is written to the store first. The file then never sees
  the credential. Only if the store write fails does the credential go into
  the file.

### When the store is used

`ShipmapClient::initialize` never touches the store: it stays free of network
and keychain I/O, so a locked keychain or a slow D-Bus cannot delay startup.
The store is first used when the SDK needs the credential, that is the first
update check or report flush, which hosts run on a background thread. On
Linux the D-Bus connection is opened only then.

### Migration

If the state file still holds a credential (written by an SDK without the
feature, or by an earlier fallback), it is written to the store on first use
and the file is then rewritten without it. If the process stops between the
two steps, the next launch repeats the overwrite. The order is store write,
then file rewrite, so the credential is never lost.

### Failure and how it is reported

Any store failure falls back to the state file. Examples are no Secret
Service on a headless Linux, a locked or denied keychain, or a platform
error.

- A failed write leaves the credential in the file, or puts a new
  registration there.
- A failed read means there is no usable credential. The installation
  registers again, and the new credential goes to the file.
- After a failure the store is not touched again in that process, which
  avoids repeated prompts or timeouts. The next launch retries it and moves
  the credential into it if it works by then.
- `ShipmapClient::credential_storage()` reports where the credential is.
  The values are `StateFile` (feature off or disabled), `Pending` (store not
  used yet in this process), `OsStore`, or `StateFileFallback { reason }`. It
  is synchronous and does no I/O. A host that wants to know about a fallback
  calls it after the first update check and logs it. The SDK itself logs
  nothing.

### Credential secrecy

The credential is never logged, put in an error or reported. Store errors are
reduced to a fixed description plus the platform's own error text. Variants
that carry stored bytes (`BadEncoding`, `BadDataFormat`) are described
without them. `keyring-core` logs entry identifiers at debug level, never
secrets. A rejected credential (HTTP 401) is deleted from the store before
the installation registers again. A failed delete is ignored, because that
credential no longer authenticates. A credential replaced by a registration
for another target (ADR 0010, "Registered target") is deleted once the new one
is saved; if it cannot be saved, the old entry stays as an orphan. After a
damaged state file was set aside the installation ID is unknown, so the old
entry stays as an orphan too, as after a failed read.

## Consequences

- With the feature, the credential no longer sits in a plain file that
  backups or folder sync may copy. An attacker who runs code as the same user
  can usually still read it from the store, so the threat model of ADR 0010
  is unchanged in that respect.
- A failed store read creates a new installation record, which also moves
  the installation to a new rollout cohort. The old store entry may remain as
  an orphan: it names an installation that is no longer used, but the server
  still accepts it until that installation is deleted. We prefer this over a
  client that can never update again because its keychain broke.
- Turning the feature off after it was on makes the next launch register
  again, because the file has no credential. Uninstalling the application
  does not remove keychain entries.
- On macOS, a keychain that is locked or asks for consent can show a system
  prompt during the first update check, not at startup. If the user denies
  it, the SDK falls back to the file.
- Hosts with the feature need the platform toolchain those crates need. On
  Windows and macOS they link only system libraries. On Linux the store is
  pure Rust over D-Bus.

## Verification

- Unit tests with an in-memory fake store behind the crate-private
  `SecretStore` trait cover: migration, no credential left in the file
  (including later saves), reading back on the next launch, fallback on
  failed writes and reads, no retry in the same process, migration on the
  next launch, new registrations going to the store, deleting a rejected
  credential and the unchanged behavior without a store.
- Two tests use the real OS store only when
  `SHIPMAP_TEST_OS_CREDENTIAL_STORE=1` is set: a write, read, overwrite and
  delete round trip, and a full migration through the client. They delete
  their entries however they end.

## Alternatives considered

- **The `keyring` 4.x crate (`v1` feature):** rejected because it sets the
  process-wide default store.
- **A public pluggable store trait:** rejected for now as a speculative
  abstraction. The trait stays crate-private and exists for tests.
- **Reading the store in `initialize`:** rejected because it would put
  keychain I/O, and possibly a prompt, on the startup path.
- **No re-registration when the store cannot be read:** rejected because a
  keychain that stays broken would stop updates for good.
- **Turning the store on by default:** rejected because hosts must opt in to
  the extra platform dependencies.
