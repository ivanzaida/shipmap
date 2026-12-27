# shipmap-sdk

The Rust client of [Shipmap](https://github.com/ivanzaida/shipmap), a
self-hosted service that rolls out updates to desktop apps. It registers the
installation, asks for an update, verifies it against keys built into your app
and downloads it, for Windows, macOS and Linux. It has no UI and does not need
an async runtime.

- **Nothing unverified reaches an installer.** An offer must be signed by a key
  pinned in the app, be for this app and platform, and be newer than anything
  installed before. The download must match the signed size and SHA-256, and is
  checked again right before the installer starts.
- **Startup never waits.** `initialize` does no network I/O, and every request
  has a timeout.
- **Installers:** MSI on Windows; `.app` in a zip or tarball, and `pkg`, on
  macOS; AppImage, tarball, deb and rpm on Linux.

You need a Shipmap server and a published release:
[how to publish one](https://github.com/ivanzaida/shipmap#publishing-a-release-m2).

```toml
[dependencies]
shipmap-sdk = "0.2"
semver = "1"
```

The calls block, so make them on a thread of your own, never inside an async
task:

```rust,no_run
use semver::Version;
use shipmap_sdk::{
    MsiUi, PlatformAdapter, ShipmapClient, ShipmapConfig, Target, TrustedKey, UpdateCheck,
    WindowsMsiAdapter,
};

fn update() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = std::env::temp_dir().join("my-app");
    let mut config = ShipmapConfig::new(
        "https://updates.example.com",
        "00000000-0000-0000-0000-000000000000", // the application's ID
        Version::parse(env!("CARGO_PKG_VERSION"))?,
        Target {
            platform: "windows".into(),
            arch: std::env::consts::ARCH.into(),
            package_type: "msi".into(),
        },
        // Pinned in the app; never take keys from the server.
        vec![TrustedKey::from_base64url("<the key of `shipmap key generate`>")?],
        &data_dir,
    );
    config.channel = Some("stable".into());

    // Also says whether the previous launch's update succeeded.
    let (client, _previous_update) = ShipmapClient::initialize(config)?;
    if let UpdateCheck::Available(offer) = client.check_for_update()? {
        if offer.failed_installs() >= 2 {
            // The user may be declining the installer's prompt. Leave the next
            // try to them, or the app closes itself after every launch.
            return Ok(());
        }
        let artifact = client.download(&offer, &data_dir)?;
        client.begin_install(&artifact)?;
        WindowsMsiAdapter {
            ui: MsiUi::Passive,
            log_path: data_dir.join("install.log"),
        }
        .install(&artifact)?;
        // Exit now, so that the installer can replace the app.
    }
    Ok(())
}
```

[`integration.rs`](https://github.com/ivanzaida/shipmap/blob/main/crates/shipmap-sdk/examples/integration.rs)
does this for all three systems with background checks, and
[`demo-app`](https://github.com/ivanzaida/shipmap/tree/main/examples/demo-app)
is a whole app.

On Windows the application exits right after `WindowsMsiAdapter::install`
returns. Background processes that may hold files can be waited for:
`WindowsMsiAdapter::install_waiting_for(&artifact, &[pid, …], timeout)` starts
`msiexec` only after they have exited and installs nothing if they do not.
What an MSI package needs for this (per-user scope, `MajorUpgrade` with
`Schedule="afterInstallExecute"`, opening the new version afterwards also in
a quiet install) is in the
[`shipmap-updater` README](https://crates.io/crates/shipmap-updater).

## What changed

Version 0.2 brings `msiexec` started by its absolute path in the system
directory, without ever restarting Windows, and
`WindowsMsiAdapter::install_waiting_for` to wait for the application's
background processes before the installer starts. `InstallError` gained the
variants `WaitForOwnProcess` and `ProcessesRunning` for it; exhaustive matches
on it need a wildcard now.

`offer.published_at()` returns the publication time in UTC. `offer.history()`
lists the offered release and skipped versions, newest first, each with
`version`, `published_at` and `notes` (possibly empty). `offer.history_truncated()`
indicates omitted older versions. Older servers give `None`, an empty slice and
`false` respectively. Treat all fields as unsigned text for display only.
Never use them to decide what to install.

`offer.notes()` carries the release notes you wrote.
Give Shipmap the text when the release is created; after publishing it is
fixed. They are not signed, so show them without HTML, scripts or remote
images. It takes a Shipmap server that sends notes; without them the answer is
`None`.

## Features

| Feature               | Default | What                                                                                                                               |
| --------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `os-credential-store` | no      | Keep the installation's credential in Windows Credential Manager, the macOS Keychain or the Linux Secret Service instead of a file |

## Privacy

The SDK reports only how updates went: downloaded, verified, installed or
failed. `report_update_attempts = false` turns that off. It sends no usage data
and no crash reports.

## License

MIT. It covers this crate and `shipmap-updater`, not the rest of the Shipmap
repository.
