//! Negative-path tests: unverified or mismatching bytes never become a
//! `VerifiedArtifact`, and a tampered file is caught before install.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use semver::Version;
use sha2::{Digest, Sha256};
use shipmap_updater::manifest::{canonical_manifest_bytes, ManifestArtifact, ManifestV1};
use shipmap_updater::{
    download_verified, verify_offer, InstallError, MacAppBundleAdapter, MacPkgAdapter, MsiUi,
    PlatformAdapter, Target, TrustedKey, UntrustedOffer, UpdateError, VerificationPolicy,
    WindowsMsiAdapter,
};
use std::path::Path;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const APP: &str = "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6";
const RELEASE: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";

fn signing_key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

fn trusted(key: &SigningKey) -> TrustedKey {
    TrustedKey::from_bytes(key.verifying_key().to_bytes())
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn target() -> Target {
    target_for("windows", "msi")
}

fn target_for(platform: &str, package_type: &str) -> Target {
    Target {
        platform: platform.into(),
        arch: "x86_64".into(),
        package_type: package_type.into(),
    }
}

fn manifest(version: &str, artifact: &[u8]) -> ManifestV1 {
    manifest_for(version, artifact, &target())
}

fn manifest_for(version: &str, artifact: &[u8], target: &Target) -> ManifestV1 {
    ManifestV1 {
        schema: "shipmap.manifest.v1".into(),
        application_id: APP.into(),
        release_id: RELEASE.into(),
        version: version.into(),
        issued_at: "2026-12-15T10:00:00Z".into(),
        artifacts: vec![ManifestArtifact {
            platform: target.platform.clone(),
            arch: target.arch.clone(),
            package_type: target.package_type.clone(),
            size: artifact.len() as u64,
            sha256: sha256_hex(artifact),
        }],
    }
}

fn offer(key: &SigningKey, manifest: &ManifestV1) -> UntrustedOffer {
    let bytes = canonical_manifest_bytes(manifest).expect("canonical manifest");
    let signature = URL_SAFE_NO_PAD.encode(key.sign(&bytes).to_bytes());
    UntrustedOffer {
        release_id: manifest.release_id.clone(),
        version: manifest.version.clone(),
        manifest: bytes,
        signature,
        key_id: trusted(key).key_id().to_owned(),
    }
}

fn policy<'a>(
    keys: &'a [TrustedKey],
    target: &'a Target,
    installed: &'a Version,
) -> VerificationPolicy<'a> {
    VerificationPolicy {
        application_id: APP,
        target,
        trusted_keys: keys,
        installed_version: installed,
        max_artifact_size: 1024 * 1024,
    }
}

const ARTIFACT: &[u8] = b"genuine installer bytes for version 2.0.0";

#[test]
fn accepts_a_correctly_signed_newer_offer_for_this_target() {
    let key = signing_key(1);
    let keys = [trusted(&key)];
    let (t, installed) = (target(), Version::new(1, 0, 0));
    let verified = verify_offer(
        &offer(&key, &manifest("2.0.0", ARTIFACT)),
        &policy(&keys, &t, &installed),
    )
    .expect("valid offer");
    assert_eq!(verified.version(), &Version::new(2, 0, 0));
    assert_eq!(verified.artifact().sha256, sha256_hex(ARTIFACT));
}

#[test]
fn rejects_keys_that_are_not_pinned_even_if_the_signature_is_valid() {
    let attacker = signing_key(9);
    let keys = [trusted(&signing_key(1))];
    let (t, installed) = (target(), Version::new(1, 0, 0));
    let result = verify_offer(
        &offer(&attacker, &manifest("2.0.0", ARTIFACT)),
        &policy(&keys, &t, &installed),
    );
    assert!(matches!(result, Err(UpdateError::UntrustedKey)));

    // Claiming a pinned key id does not help an attacker's signature.
    let mut forged = offer(&attacker, &manifest("2.0.0", ARTIFACT));
    forged.key_id = keys[0].key_id().to_owned();
    assert!(matches!(
        verify_offer(&forged, &policy(&keys, &t, &installed)),
        Err(UpdateError::Manifest(_))
    ));
}

#[test]
fn rejects_tampered_manifest_bytes() {
    let key = signing_key(1);
    let keys = [trusted(&key)];
    let (t, installed) = (target(), Version::new(1, 0, 0));
    let mut tampered = offer(&key, &manifest("2.0.0", ARTIFACT));
    let evil = canonical_manifest_bytes(&manifest("2.0.0", b"malware")).expect("canonical");
    tampered.manifest = evil;
    assert!(matches!(
        verify_offer(&tampered, &policy(&keys, &t, &installed)),
        Err(UpdateError::Manifest(_))
    ));
}

#[test]
fn rejects_other_applications_mismatched_offers_downgrades_and_missing_targets() {
    let key = signing_key(1);
    let keys = [trusted(&key)];
    let t = target();
    let installed = Version::new(2, 0, 0);

    let mut other_app = manifest("3.0.0", ARTIFACT);
    other_app.application_id = "00000000-0000-4000-8000-000000000000".into();
    assert!(matches!(
        verify_offer(&offer(&key, &other_app), &policy(&keys, &t, &installed)),
        Err(UpdateError::WrongApplication)
    ));

    let mut mismatched = offer(&key, &manifest("3.0.0", ARTIFACT));
    mismatched.version = "4.0.0".into();
    assert!(matches!(
        verify_offer(&mismatched, &policy(&keys, &t, &installed)),
        Err(UpdateError::OfferMismatch)
    ));

    for version in ["2.0.0", "2.0.0+other", "1.9.9", "2.0.0-rc.1"] {
        assert!(matches!(
            verify_offer(
                &offer(&key, &manifest(version, ARTIFACT)),
                &policy(&keys, &t, &installed)
            ),
            Err(UpdateError::NotNewer)
        ));
    }

    let mac = Target {
        platform: "macos".into(),
        arch: "aarch64".into(),
        package_type: "dmg".into(),
    };
    assert!(matches!(
        verify_offer(
            &offer(&key, &manifest("3.0.0", ARTIFACT)),
            &policy(&keys, &mac, &Version::new(1, 0, 0))
        ),
        Err(UpdateError::TargetMissing)
    ));
}

#[test]
fn rejects_artifacts_larger_than_the_local_maximum() {
    let key = signing_key(1);
    let keys = [trusted(&key)];
    let (t, installed) = (target(), Version::new(1, 0, 0));
    let mut strict = policy(&keys, &t, &installed);
    strict.max_artifact_size = 4;
    assert!(matches!(
        verify_offer(&offer(&key, &manifest("2.0.0", ARTIFACT)), &strict),
        Err(UpdateError::TooLarge)
    ));
}

async fn serve(body: Vec<u8>, status: u16) -> MockServer {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/artifact"))
        .respond_with(ResponseTemplate::new(status).set_body_bytes(body))
        .mount(&server)
        .await;
    server
}

fn verified_offer_for(target: &Target) -> shipmap_updater::VerifiedOffer {
    let key = signing_key(1);
    let keys = [trusted(&key)];
    let installed = Version::new(1, 0, 0);
    verify_offer(
        &offer(&key, &manifest_for("2.0.0", ARTIFACT, target)),
        &policy(&keys, target, &installed),
    )
    .expect("valid")
}

/// The download is blocking; run it off the runtime that serves the mock.
async fn download(
    url: String,
    directory: std::path::PathBuf,
) -> Result<shipmap_updater::VerifiedArtifact, UpdateError> {
    download_for(url, directory, target()).await
}

async fn download_for(
    url: String,
    directory: std::path::PathBuf,
    target: Target,
) -> Result<shipmap_updater::VerifiedArtifact, UpdateError> {
    tokio::task::spawn_blocking(move || {
        download_verified(
            &reqwest::blocking::Client::new(),
            &url,
            &verified_offer_for(&target),
            &directory,
        )
    })
    .await
    .expect("blocking download")
}

fn files_in(directory: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(directory)
        .expect("readable dir")
        .filter_map(|entry| {
            entry
                .ok()
                .map(|e| e.file_name().to_string_lossy().into_owned())
        })
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn downloads_and_verifies_matching_bytes() {
    let server = serve(ARTIFACT.to_vec(), 200).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let artifact = download(
        format!("{}/artifact", server.uri()),
        dir.path().to_path_buf(),
    )
    .await
    .expect("verified download");
    assert_eq!(std::fs::read(artifact.path()).expect("file"), ARTIFACT);
    assert_eq!(files_in(dir.path()), vec![format!("shipmap-{RELEASE}.msi")]);
    artifact.reverify().expect("still intact");
}

#[tokio::test]
async fn corrupted_or_wrong_sized_bytes_never_produce_an_artifact() {
    let mut corrupted = ARTIFACT.to_vec();
    corrupted[0] ^= 0x01;
    let cases: Vec<(Vec<u8>, u16)> = vec![
        (corrupted, 200),
        (ARTIFACT[..ARTIFACT.len() - 1].to_vec(), 200),
        ([ARTIFACT, b"extra"].concat(), 200),
        (ARTIFACT.to_vec(), 404),
    ];
    for (body, status) in cases {
        let server = serve(body, status).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let result = download(
            format!("{}/artifact", server.uri()),
            dir.path().to_path_buf(),
        )
        .await;
        assert!(
            matches!(
                result,
                Err(UpdateError::DigestMismatch
                    | UpdateError::SizeMismatch
                    | UpdateError::TooLarge
                    | UpdateError::HttpStatus(404))
            ),
            "unexpected result: {result:?}"
        );
        assert!(
            files_in(dir.path()).is_empty(),
            "no file may remain after a failed download"
        );
    }
}

#[tokio::test]
async fn refuses_a_missing_download_directory() {
    let server = serve(ARTIFACT.to_vec(), 200).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let missing = dir.path().join("missing");
    let result = download(format!("{}/artifact", server.uri()), missing.clone()).await;
    assert!(matches!(result, Err(UpdateError::UnsafeDirectory)));
}

#[tokio::test]
async fn a_file_replaced_after_download_is_never_installed() {
    let server = serve(ARTIFACT.to_vec(), 200).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let artifact = download(
        format!("{}/artifact", server.uri()),
        dir.path().to_path_buf(),
    )
    .await
    .expect("verified download");
    let mut evil = ARTIFACT.to_vec();
    evil[3] ^= 0x20;
    std::fs::write(artifact.path(), evil).expect("tamper");
    let adapter = WindowsMsiAdapter {
        ui: MsiUi::Passive,
        log_path: dir.path().join("install.log"),
    };
    assert!(matches!(
        adapter.install(&artifact),
        Err(InstallError::Verification(UpdateError::DigestMismatch))
    ));
}

fn bundle_adapter(dir: &Path) -> MacAppBundleAdapter {
    MacAppBundleAdapter {
        app_path: dir.join("Desk.app"),
        wait_for_pid: std::process::id(),
        relaunch: false,
    }
}

#[tokio::test]
async fn macos_adapters_never_install_a_file_replaced_after_download() {
    for package_type in ["zip", "app-tar-gz", "pkg"] {
        let server = serve(ARTIFACT.to_vec(), 200).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let artifact = download_for(
            format!("{}/artifact", server.uri()),
            dir.path().to_path_buf(),
            target_for("macos", package_type),
        )
        .await
        .expect("verified download");
        let mut evil = ARTIFACT.to_vec();
        evil[3] ^= 0x20;
        std::fs::write(artifact.path(), evil).expect("tamper");
        let result = if package_type == "pkg" {
            MacPkgAdapter.install(&artifact)
        } else {
            bundle_adapter(dir.path()).install(&artifact)
        };
        assert!(
            matches!(
                result,
                Err(InstallError::Verification(UpdateError::DigestMismatch))
            ),
            "{package_type}: {result:?}"
        );
        // Nothing was staged next to the installed bundle.
        assert_eq!(
            files_in(dir.path()).len(),
            1,
            "{package_type}: {:?}",
            files_in(dir.path())
        );
    }
}

#[tokio::test]
async fn each_adapter_refuses_package_types_it_does_not_install() {
    let server = serve(ARTIFACT.to_vec(), 200).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let msi = download(
        format!("{}/artifact", server.uri()),
        dir.path().to_path_buf(),
    )
    .await
    .expect("verified download");
    assert!(matches!(
        bundle_adapter(dir.path()).install(&msi),
        Err(InstallError::WrongPackageType { .. })
    ));
    assert!(matches!(
        MacPkgAdapter.install(&msi),
        Err(InstallError::WrongPackageType { .. })
    ));

    let zip = download_for(
        format!("{}/artifact", server.uri()),
        dir.path().to_path_buf(),
        target_for("macos", "zip"),
    )
    .await
    .expect("verified download");
    let msi_adapter = WindowsMsiAdapter {
        ui: MsiUi::Quiet,
        log_path: dir.path().join("install.log"),
    };
    assert!(matches!(
        msi_adapter.install(&zip),
        Err(InstallError::WrongPackageType { .. })
    ));
    assert!(matches!(
        MacPkgAdapter.install(&zip),
        Err(InstallError::WrongPackageType { .. })
    ));
}

#[cfg(not(target_os = "macos"))]
#[tokio::test]
async fn macos_adapters_refuse_to_run_elsewhere() {
    let server = serve(ARTIFACT.to_vec(), 200).await;
    let dir = tempfile::tempdir().expect("tempdir");
    for package_type in ["zip", "pkg"] {
        let artifact = download_for(
            format!("{}/artifact", server.uri()),
            dir.path().to_path_buf(),
            target_for("macos", package_type),
        )
        .await
        .expect("verified download");
        let result = if package_type == "pkg" {
            MacPkgAdapter.install(&artifact)
        } else {
            bundle_adapter(dir.path()).install(&artifact)
        };
        assert!(matches!(result, Err(InstallError::UnsupportedPlatform)));
    }
}

#[test]
fn builds_a_shell_free_msiexec_command() {
    let adapter = WindowsMsiAdapter {
        ui: MsiUi::Quiet,
        log_path: "C:\\logs\\update.log".into(),
    };
    let (program, args) = adapter.command(Path::new("C:\\data\\shipmap-x.msi"));
    assert_eq!(program, "msiexec.exe");
    let args: Vec<String> = args
        .iter()
        .map(|a| a.to_string_lossy().into_owned())
        .collect();
    assert_eq!(
        args,
        [
            "/i",
            "C:\\data\\shipmap-x.msi",
            "/quiet",
            "/norestart",
            "/l*v",
            "C:\\logs\\update.log"
        ]
    );
}
