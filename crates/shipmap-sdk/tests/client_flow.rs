//! SDK behavior against a mocked Shipmap API: the full happy path, verified
//! downloads, rejection of untrusted or corrupted updates, re-registration
//! and startup that never waits on the network.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use semver::Version;
use serde_json::json;
use sha2::{Digest, Sha256};
use shipmap_sdk::{
    LaunchReport, SdkError, ShipmapClient, ShipmapConfig, Target, TrustedKey, UpdateCheck,
};
use shipmap_updater::manifest::{canonical_manifest_bytes, ManifestArtifact, ManifestV1};
use shipmap_updater::UpdateError;
use std::time::{Duration, Instant};
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const APP: &str = "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6";
const RELEASE: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CREDENTIAL: &str =
    "smi_0f8fad5bd9cb469fa16570867728950e_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const ARTIFACT: &[u8] = b"version 2.0.0 installer payload";

fn target() -> Target {
    Target {
        platform: "windows".into(),
        arch: "x86_64".into(),
        package_type: "msi".into(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn config(
    endpoint: &str,
    key: &SigningKey,
    data_dir: &std::path::Path,
    version: Version,
) -> ShipmapConfig {
    let mut config = ShipmapConfig::new(
        endpoint,
        APP,
        version,
        target(),
        vec![TrustedKey::from_bytes(key.verifying_key().to_bytes())],
        data_dir,
    );
    config.allow_insecure_loopback = true;
    config.request_timeout = Duration::from_secs(3);
    config
}

fn offer_body(
    key: &SigningKey,
    signer: &SigningKey,
    server: &str,
    version: &str,
) -> serde_json::Value {
    let manifest = canonical_manifest_bytes(&ManifestV1 {
        schema: "shipmap.manifest.v1".into(),
        application_id: APP.into(),
        release_id: RELEASE.into(),
        version: version.into(),
        issued_at: "2026-12-15T10:00:00Z".into(),
        artifacts: vec![ManifestArtifact {
            platform: "windows".into(),
            arch: "x86_64".into(),
            package_type: "msi".into(),
            size: ARTIFACT.len() as u64,
            sha256: sha256_hex(ARTIFACT),
        }],
    })
    .expect("canonical");
    json!({
        "status": "update_available",
        "releaseId": RELEASE,
        "rolloutId": null,
        "version": version,
        "manifest": URL_SAFE_NO_PAD.encode(&manifest),
        "signature": URL_SAFE_NO_PAD.encode(signer.sign(&manifest).to_bytes()),
        "keyId": TrustedKey::from_bytes(key.verifying_key().to_bytes()).key_id(),
        "artifact": { "platform": "windows", "arch": "x86_64", "packageType": "msi", "size": ARTIFACT.len(), "sha256": sha256_hex(ARTIFACT) },
        "downloadUrl": format!("{server}/download"),
        "downloadUrlExpiresAt": "2026-12-15T10:05:00Z",
        "currentReleaseRevoked": false
    })
}

async fn mock_api(server: &MockServer, check: serde_json::Value, artifact: &[u8]) {
    Mock::given(method("POST"))
        .and(path("/v1/client/installations"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({
            "installationId": "0f8fad5b-d9cb-469f-a165-70867728950e",
            "credential": CREDENTIAL,
            "channel": { "id": "11111111-1111-4111-8111-111111111111", "slug": "stable" }
        })))
        .expect(1)
        .mount(server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/client/updates/check"))
        .and(header(
            "authorization",
            format!("Bearer {CREDENTIAL}").as_str(),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(check))
        .mount(server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/client/updates/authorize"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "authorized": true,
            "releaseId": RELEASE,
            "downloadUrl": format!("{}/download", server.uri()),
            "downloadUrlExpiresAt": "2026-12-15T10:05:00Z"
        })))
        .mount(server)
        .await;
    Mock::given(method("GET"))
        .and(path("/download"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(artifact.to_vec()))
        .mount(server)
        .await;
}

#[tokio::test]
async fn updates_from_v1_to_v2_and_confirms_on_the_next_launch() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_api(
        &server,
        offer_body(&key, &key, &server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");

    let (client, report) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    assert_eq!(report, LaunchReport::NoPendingUpdate);
    let UpdateCheck::Available(offer) = client.check_for_update().await.expect("check") else {
        panic!("expected an offer");
    };
    assert_eq!(offer.version(), &Version::new(2, 0, 0));
    // A second check reuses the stored credential (registration mock expects 1 call).
    assert!(matches!(
        client.check_for_update().await,
        Ok(UpdateCheck::Available(_))
    ));

    let artifact = client
        .download(&offer, dir.path())
        .await
        .expect("verified download");
    assert_eq!(std::fs::read(artifact.path()).expect("artifact"), ARTIFACT);
    let attempt = client
        .begin_install(&artifact)
        .await
        .expect("attempt recorded");
    drop(client);

    // The installer ran; the application restarts as 2.0.0.
    let (_client, report) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(2, 0, 0),
    ))
    .expect("init");
    assert_eq!(
        report,
        LaunchReport::UpdateSucceeded {
            attempt_id: attempt,
            version: "2.0.0".into()
        }
    );
}

#[tokio::test]
async fn never_hands_corrupted_bytes_to_an_installer() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    let mut corrupted = ARTIFACT.to_vec();
    corrupted[5] ^= 0x01;
    mock_api(
        &server,
        offer_body(&key, &key, &server.uri(), "2.0.0"),
        &corrupted,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (client, _) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    let UpdateCheck::Available(offer) = client.check_for_update().await.expect("check") else {
        panic!("expected an offer");
    };
    let result = client.download(&offer, dir.path()).await;
    assert!(
        matches!(result, Err(SdkError::Update(UpdateError::DigestMismatch))),
        "{result:?}"
    );
    let leftovers: Vec<_> = std::fs::read_dir(dir.path())
        .expect("dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|name| name.contains(".msi") || name.ends_with(".partial"))
        .collect();
    assert!(leftovers.is_empty(), "{leftovers:?}");
}

#[tokio::test]
async fn rejects_offers_signed_by_unpinned_keys_and_downgrades() {
    let server = MockServer::start().await;
    let pinned = SigningKey::from_bytes(&[7; 32]);
    let attacker = SigningKey::from_bytes(&[8; 32]);
    mock_api(
        &server,
        offer_body(&attacker, &attacker, &server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (client, _) = ShipmapClient::initialize(config(
        &server.uri(),
        &pinned,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    assert!(matches!(
        client.check_for_update().await,
        Err(SdkError::Update(UpdateError::UntrustedKey))
    ));

    let downgrade_server = MockServer::start().await;
    mock_api(
        &downgrade_server,
        offer_body(&pinned, &pinned, &downgrade_server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    // This installation once confirmed 3.0.0 and now runs 2.0.0 (e.g. restored backup).
    std::fs::write(
        dir.path().join("shipmap-state.json"),
        r#"{"highestInstalledVersion":"3.0.0"}"#,
    )
    .expect("state");
    let (client, _) = ShipmapClient::initialize(config(
        &downgrade_server.uri(),
        &pinned,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    assert!(matches!(
        client.check_for_update().await,
        Err(SdkError::Update(UpdateError::NotNewer))
    ));
}

#[tokio::test]
async fn re_registers_once_when_the_credential_is_rejected() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    Mock::given(method("POST"))
        .and(path("/v1/client/installations"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({
            "installationId": "0f8fad5b-d9cb-469f-a165-70867728950e",
            "credential": CREDENTIAL,
            "channel": { "id": "11111111-1111-4111-8111-111111111111", "slug": "stable" }
        })))
        .expect(1)
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/client/updates/check"))
        .and(header("authorization", "Bearer smi_stale"))
        .respond_with(ResponseTemplate::new(401).set_body_json(
            json!({ "code": "invalid_installation_credential", "message": "x", "requestId": "r" }),
        ))
        .mount(&server)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/client/updates/check"))
        .and(header(
            "authorization",
            format!("Bearer {CREDENTIAL}").as_str(),
        ))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "status": "up_to_date" })))
        .mount(&server)
        .await;
    let dir = tempfile::tempdir().expect("tempdir");
    std::fs::write(
        dir.path().join("shipmap-state.json"),
        r#"{"credential":"smi_stale","installationId":"x"}"#,
    )
    .expect("state");
    let (client, _) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    assert!(matches!(
        client.check_for_update().await,
        Ok(UpdateCheck::UpToDate)
    ));
    assert_eq!(
        client.installation_id().await.as_deref(),
        Some("0f8fad5b-d9cb-469f-a165-70867728950e")
    );
}

#[tokio::test]
async fn startup_never_waits_on_an_unreachable_server() {
    let key = SigningKey::from_bytes(&[7; 32]);
    let dir = tempfile::tempdir().expect("tempdir");
    // Nothing listens on this port; initialization still succeeds instantly.
    let started = Instant::now();
    let (client, report) = ShipmapClient::initialize(config(
        "http://127.0.0.1:9",
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    assert_eq!(report, LaunchReport::NoPendingUpdate);
    assert!(started.elapsed() < Duration::from_millis(500));
    // The check fails fast with a network error instead of hanging.
    let result = client.check_for_update().await;
    assert!(matches!(result, Err(SdkError::Network(_))), "{result:?}");
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn refuses_insecure_endpoints_and_missing_trust() {
    let key = SigningKey::from_bytes(&[7; 32]);
    let dir = tempfile::tempdir().expect("tempdir");
    let mut insecure = config(
        "http://updates.example.com",
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    );
    assert!(matches!(
        ShipmapClient::initialize(insecure.clone()),
        Err(SdkError::InsecureEndpoint)
    ));
    insecure.endpoint = "https://updates.example.com".into();
    insecure.trusted_keys.clear();
    assert!(matches!(
        ShipmapClient::initialize(insecure),
        Err(SdkError::InvalidConfig(_))
    ));
}

async fn reported_states(server: &MockServer) -> Vec<(String, String)> {
    let mut states = Vec::new();
    for request in server.received_requests().await.unwrap_or_default() {
        if request.url.path() != "/v1/client/update-attempts" {
            continue;
        }
        let body: serde_json::Value = serde_json::from_slice(&request.body).expect("json body");
        for report in body["reports"].as_array().cloned().unwrap_or_default() {
            states.push((
                report["attemptId"].as_str().unwrap_or_default().to_owned(),
                report["state"].as_str().unwrap_or_default().to_owned(),
            ));
        }
    }
    states
}

async fn mock_reports(server: &MockServer) {
    Mock::given(method("POST"))
        .and(path("/v1/client/update-attempts"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "accepted": 1, "duplicates": 0, "rejected": [], "reportingDisabled": false
        })))
        .mount(server)
        .await;
}

#[tokio::test]
async fn reports_the_full_attempt_lifecycle_once_with_one_attempt_id() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_reports(&server).await;
    mock_api(
        &server,
        offer_body(&key, &key, &server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");

    let (client, _) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    let UpdateCheck::Available(offer) = client.check_for_update().await.expect("check") else {
        panic!("expected an offer");
    };
    let artifact = client.download(&offer, dir.path()).await.expect("download");
    let attempt = client.begin_install(&artifact).await.expect("begin");
    assert_eq!(client.queued_reports().await, 3);
    drop(client);

    let (client, _) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(2, 0, 0),
    ))
    .expect("init");
    assert_eq!(client.flush_reports().await.expect("flush"), 4);
    assert_eq!(client.queued_reports().await, 0);

    let states = reported_states(&server).await;
    assert_eq!(
        states
            .iter()
            .map(|(_, state)| state.as_str())
            .collect::<Vec<_>>(),
        [
            "update.download.started",
            "update.download.completed",
            "update.install.started",
            "update.install.succeeded"
        ]
    );
    assert!(states.iter().all(|(id, _)| *id == attempt));
}

#[tokio::test]
async fn reports_verification_failures_and_honors_the_opt_out() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_reports(&server).await;
    mock_api(
        &server,
        offer_body(&key, &key, &server.uri(), "2.0.0"),
        b"tampered bytes of same-ish size!",
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (client, _) = ShipmapClient::initialize(config(
        &server.uri(),
        &key,
        dir.path(),
        Version::new(1, 0, 0),
    ))
    .expect("init");
    let UpdateCheck::Available(offer) = client.check_for_update().await.expect("check") else {
        panic!("expected an offer");
    };
    assert!(client.download(&offer, dir.path()).await.is_err());
    client.flush_reports().await.expect("flush");
    let states: Vec<String> = reported_states(&server)
        .await
        .into_iter()
        .map(|(_, s)| s)
        .collect();
    assert_eq!(
        states,
        ["update.download.started", "update.verification.failed"]
    );

    let quiet = MockServer::start().await;
    mock_reports(&quiet).await;
    mock_api(
        &quiet,
        offer_body(&key, &key, &quiet.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let mut opted_out = config(&quiet.uri(), &key, dir.path(), Version::new(1, 0, 0));
    opted_out.report_update_attempts = false;
    let (client, _) = ShipmapClient::initialize(opted_out).expect("init");
    let UpdateCheck::Available(offer) = client.check_for_update().await.expect("check") else {
        panic!("expected an offer");
    };
    let artifact = client.download(&offer, dir.path()).await.expect("download");
    client.begin_install(&artifact).await.expect("begin");
    assert_eq!(client.flush_reports().await.expect("flush"), 0);
    assert!(reported_states(&quiet).await.is_empty());
}
