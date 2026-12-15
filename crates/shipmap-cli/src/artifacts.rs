//! Local artifact handling: digests are always computed from the publisher's
//! own files, never taken from the server.

use crate::error::CliError;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalArtifact {
    pub platform: String,
    pub arch: String,
    pub package_type: String,
    pub path: PathBuf,
}

/// Parses `<platform>/<arch>/<packageType>=<file>`.
pub fn parse_artifact_spec(spec: &str) -> Result<LocalArtifact, CliError> {
    let usage = || {
        CliError::Usage(format!(
            "invalid --artifact {spec:?}; expected <platform>/<arch>/<packageType>=<file>"
        ))
    };
    let (target, file) = spec.split_once('=').ok_or_else(usage)?;
    let mut parts = target.split('/');
    let (Some(platform), Some(arch), Some(package_type), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(usage());
    };
    if file.is_empty() || [platform, arch, package_type].iter().any(|p| p.is_empty()) {
        return Err(usage());
    }
    Ok(LocalArtifact {
        platform: platform.to_owned(),
        arch: arch.to_owned(),
        package_type: package_type.to_owned(),
        path: PathBuf::from(file),
    })
}

/// Streams the file and returns (size, lowercase hex SHA-256).
pub fn digest_file(path: &Path) -> Result<(u64, String), CliError> {
    let mut file = std::fs::File::open(path)
        .map_err(|e| CliError::Local(format!("cannot read {}: {e}", path.display())))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0_u8; 256 * 1024];
    let mut size: u64 = 0;
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hasher.update(&buffer[..read]);
    }
    Ok((
        size,
        hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect(),
    ))
}

/// RFC 3339 UTC timestamp with second precision for `unix` seconds
/// (Howard Hinnant's days-to-civil algorithm).
pub fn format_utc(unix: u64) -> String {
    let days = i64::try_from(unix / 86_400).unwrap_or(0);
    let seconds = unix % 86_400;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        seconds / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_artifact_specs() {
        let parsed = parse_artifact_spec("windows/x86_64/msi=dist/app.msi").expect("valid");
        assert_eq!(parsed.platform, "windows");
        assert_eq!(parsed.package_type, "msi");
        assert_eq!(parsed.path, PathBuf::from("dist/app.msi"));
        for bad in [
            "windows/x86_64=a",
            "windows/x86_64/msi",
            "a/b/c/d=x",
            "windows//msi=x",
            "windows/x86_64/msi=",
        ] {
            assert!(parse_artifact_spec(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn formats_utc_timestamps() {
        assert_eq!(format_utc(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_utc(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_utc(1_797_292_800), "2026-12-15T00:00:00Z");
        assert_eq!(format_utc(1_797_336_061), "2026-12-15T12:01:01Z");
    }

    #[test]
    fn digests_files_locally() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("a.msi");
        std::fs::write(&path, b"abc").expect("write");
        assert_eq!(
            digest_file(&path).expect("digest"),
            (
                3,
                "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad".into()
            )
        );
    }
}
