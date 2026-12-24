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
    backoff::next_poll_delay, InstallError, LaunchReport, LinuxAppImageAdapter,
    MacAppBundleAdapter, MsiUi, PlatformAdapter, ShipmapClient, ShipmapConfig, Target, TrustedKey,
    UpdateCheck, VerifiedArtifact, WindowsMsiAdapter,
};
use std::path::Path;
use std::time::Duration;

/// Failed installs of a release after which this application stops installing
/// it on its own. Installing closes the application, so without a limit a user
/// who declines the installer's permission prompt loses it after every launch.
const MAX_FAILED_INSTALLS: u32 = 2;

/// The package this build installs: an MSI on Windows, a zipped `.app` on
/// macOS and an AppImage on Linux.
fn target() -> Target {
    let (platform, package_type) = if cfg!(target_os = "macos") {
        ("macos", "zip")
    } else if cfg!(target_os = "linux") {
        ("linux", "appimage")
    } else {
        ("windows", "msi")
    };
    Target {
        platform: platform.into(),
        arch: std::env::consts::ARCH.into(),
        package_type: package_type.into(),
    }
}

/// Hands the verified artifact to the platform's installer adapter.
fn install(artifact: &VerifiedArtifact, data_dir: &Path) -> Result<(), InstallError> {
    if cfg!(target_os = "macos") {
        // Swaps the bundle once this process exits, then relaunches it.
        MacAppBundleAdapter::for_current_app()?.install(artifact)
    } else if cfg!(target_os = "linux") {
        // Replaces the AppImage named by $APPIMAGE once this process exits,
        // then starts the new one.
        LinuxAppImageAdapter::for_current_app()?.install(artifact)
    } else {
        WindowsMsiAdapter {
            ui: MsiUi::Passive,
            log_path: data_dir.join("install.log"),
        }
        .install(artifact)
    }
}

/// The key is pinned at build time; it never comes from the server.
fn pinned_keys() -> Result<Vec<TrustedKey>, Box<dyn std::error::Error>> {
    let encoded = std::env::var("SHIPMAP_PUBLIC_KEY")?;
    Ok(vec![TrustedKey::from_base64url(&encoded)?])
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = std::env::temp_dir().join("shipmap-integration-example");
    let mut config = ShipmapConfig::new(
        std::env::var("SHIPMAP_ENDPOINT").unwrap_or_else(|_| "https://updates.example.com".into()),
        std::env::var("SHIPMAP_APP_ID").unwrap_or_default(),
        Version::parse(env!("CARGO_PKG_VERSION"))?,
        target(),
        pinned_keys()?,
        &data_dir,
    );
    // Name the build's channel instead of leaving the choice to the server
    // (ADR 0021). It is sent only at registration.
    config.channel = Some("stable".into());

    // No network I/O here.
    let (client, report) = ShipmapClient::initialize(config)?;
    if let LaunchReport::UpdateFailed { target_version, .. } = &report {
        eprintln!("previous update to {target_version} did not complete");
    }

    let _updater = std::thread::spawn(move || {
        let mut failures = 0;
        loop {
            match client.check_for_update() {
                Ok(UpdateCheck::Available(offer))
                    if offer.failed_installs() >= MAX_FAILED_INSTALLS =>
                {
                    // A real application would keep running, show the update
                    // and install it when the user asks. A newer release
                    // starts at zero again.
                    println!(
                        "update {} failed to install {} times; leaving it to the user",
                        offer.version(),
                        offer.failed_installs()
                    );
                    // Not signed: show them as text, never as HTML, and
                    // without characters that control a terminal.
                    if let Some(notes) = offer.notes() {
                        let is_text = |c: &char| *c == '\n' || !c.is_control();
                        println!("{}", notes.chars().filter(is_text).collect::<String>());
                    }
                    failures = 0;
                }
                Ok(UpdateCheck::Available(offer)) => {
                    match client.download(&offer, &data_dir) {
                        Ok(artifact) => {
                            if client.begin_install(&artifact).is_ok()
                                && install(&artifact, &data_dir).is_ok()
                            {
                                // A real application would now exit so the
                                // installer can replace its files.
                                return;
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
