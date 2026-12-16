//! Minimal integration of the Shipmap SDK into a desktop application.
//!
//! Startup only loads local state; the update check runs on a plain
//! background thread with timeouts and backoff (no async runtime needed), so a slow or unreachable Shipmap server never
//! delays the application. Run with:
//!
//! ```text
//! SHIPMAP_ENDPOINT=https://updates.example.com SHIPMAP_APP_ID=<uuid> \
//! SHIPMAP_PUBLIC_KEY=<base64url> cargo run -p shipmap-sdk --example integration
//! ```

use semver::Version;
use shipmap_sdk::{
    backoff::next_poll_delay, LaunchReport, MsiUi, PlatformAdapter, ShipmapClient, ShipmapConfig,
    Target, TrustedKey, UpdateCheck, WindowsMsiAdapter,
};
use std::time::Duration;

/// The key is pinned at build time; it never comes from the server.
fn pinned_keys() -> Result<Vec<TrustedKey>, Box<dyn std::error::Error>> {
    let encoded = std::env::var("SHIPMAP_PUBLIC_KEY")?;
    Ok(vec![TrustedKey::from_base64url(&encoded)?])
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = std::env::temp_dir().join("shipmap-integration-example");
    let config = ShipmapConfig::new(
        std::env::var("SHIPMAP_ENDPOINT").unwrap_or_else(|_| "https://updates.example.com".into()),
        std::env::var("SHIPMAP_APP_ID").unwrap_or_default(),
        Version::parse(env!("CARGO_PKG_VERSION"))?,
        Target {
            platform: "windows".into(),
            arch: "x86_64".into(),
            package_type: "msi".into(),
        },
        pinned_keys()?,
        &data_dir,
    );

    // No network I/O here.
    let (client, report) = ShipmapClient::initialize(config)?;
    if let LaunchReport::UpdateFailed { target_version, .. } = &report {
        eprintln!("previous update to {target_version} did not complete");
    }

    let _updater = std::thread::spawn(move || {
        let mut failures = 0;
        loop {
            match client.check_for_update() {
                Ok(UpdateCheck::Available(offer)) => {
                    match client.download(&offer, &data_dir) {
                        Ok(artifact) => {
                            if client.begin_install(&artifact).is_ok() {
                                let adapter = WindowsMsiAdapter {
                                    ui: MsiUi::Passive,
                                    log_path: data_dir.join("install.log"),
                                };
                                if adapter.install(&artifact).is_ok() {
                                    // A real application would now exit so the
                                    // installer can replace its files.
                                    return;
                                }
                            }
                        }
                        Err(error) => eprintln!("update rejected: {error}"),
                    }
                    failures = 0;
                }
                Ok(_) => failures = 0,
                Err(error) => {
                    eprintln!("update check failed: {error}");
                    failures += 1;
                }
            }
            std::thread::sleep(next_poll_delay(
                Duration::from_secs(15 * 60),
                Duration::from_secs(6 * 60 * 60),
                failures,
            ));
        }
    });

    println!("application started; update checks run in the background");
    // ... the application's own work happens here; the update thread ends
    // with the process.
    Ok(())
}
