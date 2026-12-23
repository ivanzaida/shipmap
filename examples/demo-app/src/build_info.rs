//! What this build was made with. The server, the application and the trusted
//! keys are fixed when the app is compiled and never come from the server
//! (ADR 0010).

use shipmap_sdk::{Target, TrustedKey};
use std::path::PathBuf;

pub const ENDPOINT: Option<&str> = option_env!("SHIPMAP_ENDPOINT");
pub const APP_ID: Option<&str> = option_env!("SHIPMAP_APP_ID");
const PUBLIC_KEY: Option<&str> = option_env!("SHIPMAP_PUBLIC_KEY");
const FRESHNESS_KEY: Option<&str> = option_env!("SHIPMAP_FRESHNESS_KEY");

/// The version this build says it is: `DEMO_VERSION` at build time, so two
/// versions can be packaged from the same sources.
pub const VERSION: &str = match option_env!("DEMO_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};

/// The key releases are signed with.
pub fn release_key() -> Result<TrustedKey, String> {
    parse_key("SHIPMAP_PUBLIC_KEY", PUBLIC_KEY)
}

/// The key channel heads are signed with (ADR 0021), when the build has one.
pub fn freshness_key() -> Result<Option<TrustedKey>, String> {
    match FRESHNESS_KEY {
        None | Some("") => Ok(None),
        key => parse_key("SHIPMAP_FRESHNESS_KEY", key).map(Some),
    }
}

fn parse_key(name: &str, value: Option<&str>) -> Result<TrustedKey, String> {
    let value = value.ok_or_else(|| format!("Built without {name}."))?;
    TrustedKey::from_base64url(value).map_err(|error| format!("{name}: {error}"))
}

/// The package this build is updated with: an MSI on Windows and a zipped
/// `.app` on macOS.
pub fn target() -> Target {
    let (platform, package_type) = if cfg!(target_os = "macos") {
        ("macos", "zip")
    } else {
        ("windows", "msi")
    };
    Target {
        platform: platform.into(),
        arch: std::env::consts::ARCH.into(),
        package_type: package_type.into(),
    }
}

/// Where the installation's identity, the options, downloads and logs are
/// kept. `SHIPMAP_DEMO_DATA_DIR` moves it, to run a second installation
/// beside the first.
pub fn data_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("SHIPMAP_DEMO_DATA_DIR") {
        return dir.into();
    }
    let base = if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
        })
    } else {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    };
    base.unwrap_or_else(std::env::temp_dir).join("shipmap-demo")
}
