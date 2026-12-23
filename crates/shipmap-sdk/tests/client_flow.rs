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
    // Mocked flows keep the credential in the state file; the OS store has
    // its own env-gated tests (ADR 0017).
    #[cfg(feature = "os-credential-store")]
    {
        config.use_os_credential_store = false;
    }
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

/// The client is blocking; run it off the async runtime that serves the mocks.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(work)
        .await
        .expect("blocking client task")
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
    let (uri, data) = (server.uri(), dir.path().to_path_buf());

    blocking(move || {
        let (client, report) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        assert_eq!(report, LaunchReport::NoPendingUpdate);
        // update_context is synchronous and works before any network call.
        let before = client.update_context();
        assert_eq!(before.installation_id, None);
        assert_eq!(before.version, "1.0.0");
        assert_eq!(before.release_id, None);
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        assert!(client.update_context().installation_id.is_some());
        assert_eq!(offer.version(), &Version::new(2, 0, 0));
        // A second check reuses the stored credential (registration mock expects 1 call).
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::Available(_))
        ));

        let artifact = client.download(&offer, &data).expect("verified download");
        assert_eq!(std::fs::read(artifact.path()).expect("artifact"), ARTIFACT);
        let attempt = client.begin_install(&artifact).expect("attempt recorded");
        drop(client);

        // The installer ran; the application restarts as 2.0.0.
        let (client, report) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(2, 0, 0)))
                .expect("init");
        assert_eq!(
            report,
            LaunchReport::UpdateSucceeded {
                attempt_id: attempt,
                version: "2.0.0".into()
            }
        );
        // The new build can tag its crash reports with the release that installed it.
        let context = client.update_context();
        assert_eq!(context.version, "2.0.0");
        assert_eq!(context.release_id.as_deref(), Some(RELEASE));
        assert!(context.installation_id.is_some());
    })
    .await;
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
    let (uri, data) = (server.uri(), dir.path().to_path_buf());
    blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let result = client.download(&offer, &data);
        assert!(
            matches!(result, Err(SdkError::Update(UpdateError::DigestMismatch))),
            "{result:?}"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&data)
            .expect("dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".msi") || name.ends_with(".partial"))
            .collect();
        assert!(leftovers.is_empty(), "{leftovers:?}");
    })
    .await;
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
    let downgrade_server = MockServer::start().await;
    mock_api(
        &downgrade_server,
        offer_body(&pinned, &pinned, &downgrade_server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let restored = tempfile::tempdir().expect("tempdir");
    // This installation once confirmed 3.0.0 and now runs 2.0.0 (e.g. restored backup).
    std::fs::write(
        restored.path().join("shipmap-state.json"),
        r#"{"highestInstalledVersion":"3.0.0"}"#,
    )
    .expect("state");
    let (uri, downgrade_uri) = (server.uri(), downgrade_server.uri());
    let (data, restored_data) = (dir.path().to_path_buf(), restored.path().to_path_buf());
    blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &pinned, &data, Version::new(1, 0, 0)))
                .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Err(SdkError::Update(UpdateError::UntrustedKey))
        ));
        let (client, _) = ShipmapClient::initialize(config(
            &downgrade_uri,
            &pinned,
            &restored_data,
            Version::new(1, 0, 0),
        ))
        .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Err(SdkError::Update(UpdateError::NotNewer))
        ));
    })
    .await;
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
    let (uri, data) = (server.uri(), dir.path().to_path_buf());
    blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::UpToDate)
        ));
        assert_eq!(
            client.installation_id().as_deref(),
            Some("0f8fad5b-d9cb-469f-a165-70867728950e")
        );
    })
    .await;
}

#[test]
fn startup_never_waits_on_an_unreachable_server() {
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
    // The check fails fast with a network error instead of hanging, and needs
    // no async runtime: this test has none.
    let result = client.check_for_update();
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
    let (uri, data) = (server.uri(), dir.path().to_path_buf());

    let attempt = blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let artifact = client.download(&offer, &data).expect("download");
        let attempt = client.begin_install(&artifact).expect("begin");
        assert_eq!(client.queued_reports(), 3);
        drop(client);

        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(2, 0, 0)))
                .expect("init");
        assert_eq!(client.flush_reports().expect("flush"), 4);
        assert_eq!(client.queued_reports(), 0);
        attempt
    })
    .await;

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
    let quiet = MockServer::start().await;
    mock_reports(&quiet).await;
    mock_api(
        &quiet,
        offer_body(&key, &key, &quiet.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let quiet_dir = tempfile::tempdir().expect("tempdir");
    let (uri, quiet_uri) = (server.uri(), quiet.uri());
    let (data, quiet_data) = (dir.path().to_path_buf(), quiet_dir.path().to_path_buf());

    blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        assert!(client.download(&offer, &data).is_err());
        client.flush_reports().expect("flush");

        let mut opted_out = config(&quiet_uri, &key, &quiet_data, Version::new(1, 0, 0));
        opted_out.report_update_attempts = false;
        let (client, _) = ShipmapClient::initialize(opted_out).expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let artifact = client.download(&offer, &quiet_data).expect("download");
        client.begin_install(&artifact).expect("begin");
        let artifact = client.download(&offer, &quiet_data).expect("download");
        client.begin_install(&artifact).expect("begin again");
        assert_eq!(client.queued_reports(), 0);
        assert_eq!(client.flush_reports().expect("flush"), 0);
    })
    .await;

    let states: Vec<String> = reported_states(&server)
        .await
        .into_iter()
        .map(|(_, s)| s)
        .collect();
    assert_eq!(
        states,
        ["update.download.started", "update.verification.failed"]
    );
    assert!(reported_states(&quiet).await.is_empty());
}

/// The first install does not happen (the installer was refused the file, or
/// the user cancelled it) and the application, still running, downloads the
/// update again: both attempts end.
#[tokio::test]
async fn reports_an_install_that_did_not_happen_when_the_update_is_downloaded_again() {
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
    let (uri, data) = (server.uri(), dir.path().to_path_buf());

    let (first, second) = blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let artifact = client.download(&offer, &data).expect("download");
        let first = client.begin_install(&artifact).expect("begin");
        let artifact = client.download(&offer, &data).expect("download again");
        let second = client.begin_install(&artifact).expect("begin again");
        drop(client);

        let (client, report) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(2, 0, 0)))
                .expect("init");
        assert_eq!(
            report,
            LaunchReport::UpdateSucceeded {
                attempt_id: second.clone(),
                version: "2.0.0".into()
            }
        );
        client.flush_reports().expect("flush");
        (first, second)
    })
    .await;

    assert_ne!(first, second);
    let states = reported_states(&server).await;
    let of = |attempt: &str| {
        states
            .iter()
            .filter(|(id, _)| id == attempt)
            .map(|(_, state)| state.as_str())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        of(&first),
        [
            "update.download.started",
            "update.download.completed",
            "update.install.started",
            "update.install.failed"
        ]
    );
    assert_eq!(
        of(&second),
        [
            "update.download.started",
            "update.download.completed",
            "update.install.started",
            "update.install.succeeded"
        ]
    );
}

/// A second press of "Install" is no failure: health gates count those.
#[tokio::test]
async fn starting_the_same_install_again_continues_its_attempt() {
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
    let (uri, data) = (server.uri(), dir.path().to_path_buf());

    let attempt = blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let artifact = client.download(&offer, &data).expect("download");
        let attempt = client.begin_install(&artifact).expect("begin");
        assert_eq!(client.begin_install(&artifact).expect("again"), attempt);
        drop(client);

        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(2, 0, 0)))
                .expect("init");
        client.flush_reports().expect("flush");
        attempt
    })
    .await;

    let states = reported_states(&server).await;
    assert!(states.iter().all(|(id, _)| *id == attempt));
    assert!(states
        .iter()
        .all(|(_, state)| state != "update.install.failed"));
}

const ENROLLMENT_TOKEN: &str =
    "sme_0f8fad5bd9cb469fa16570867728950e_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

async fn registration_requests(server: &MockServer) -> Vec<serde_json::Value> {
    server
        .received_requests()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|request| request.url.path() == "/v1/client/installations")
        .map(|request| serde_json::from_slice(&request.body).expect("json body"))
        .collect()
}

#[tokio::test]
async fn backs_off_after_a_refused_registration_across_restarts() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    Mock::given(method("POST"))
        .and(path("/v1/client/installations"))
        .respond_with(
            ResponseTemplate::new(429)
                .insert_header("Retry-After", "120")
                .set_body_json(json!({
                    "code": "registration_quota_exceeded",
                    "message": "x",
                    "requestId": "r"
                })),
        )
        .mount(&server)
        .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (uri, data) = (server.uri(), dir.path().to_path_buf());
    let (uri2, data2, key2) = (uri.clone(), data.clone(), key.clone());

    blocking(move || {
        let (client, report) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("startup is unaffected");
        assert_eq!(report, LaunchReport::NoPendingUpdate);
        let error = client.check_for_update().expect_err("deferred");
        let wait = error.retry_after().expect("a retry time");
        assert!(matches!(error, SdkError::RegistrationDeferred { .. }));
        assert!(
            wait >= Duration::from_secs(120) && wait <= Duration::from_secs(150),
            "{wait:?}"
        );
        // Further calls fail fast without asking the server again.
        assert!(matches!(
            client.check_for_update(),
            Err(SdkError::RegistrationDeferred { .. })
        ));
        assert_eq!(client.flush_reports().ok(), Some(0));
        drop(client);
        // A restart remembers the deferral.
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Err(SdkError::RegistrationDeferred { .. })
        ));
    })
    .await;
    assert_eq!(registration_requests(&server).await.len(), 1);

    // Once the time has passed, registration is tried again and succeeds.
    let mut state = shipmap_sdk::state::load(&data2).expect("state");
    assert_eq!(state.registration_refusals, 1);
    state.registration_retry_at_unix = Some(1);
    shipmap_sdk::state::save(&data2, &state).expect("save");
    server.reset().await;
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
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "status": "up_to_date" })))
        .mount(&server)
        .await;
    let data3 = data2.clone();
    blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri2, &key2, &data2, Version::new(1, 0, 0)))
                .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::UpToDate)
        ));
    })
    .await;
    let state = shipmap_sdk::state::load(&data3).expect("state");
    assert_eq!(state.registration_retry_at_unix, None);
    assert_eq!(state.registration_refusals, 0);
}

#[tokio::test]
async fn ignores_a_deferral_beyond_the_cap() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_api(&server, json!({ "status": "up_to_date" }), ARTIFACT).await;
    let dir = tempfile::tempdir().expect("tempdir");
    // Written under a clock far in the future.
    std::fs::write(
        dir.path().join("shipmap-state.json"),
        r#"{"credential":null,"installationId":null,"registrationRetryAtUnix":99999999999,"registrationRefusals":4}"#,
    )
    .expect("state");
    let (uri, data) = (server.uri(), dir.path().to_path_buf());
    blocking(move || {
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::UpToDate)
        ));
    })
    .await;
}

#[tokio::test]
async fn sends_the_enrollment_token_only_at_registration() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_api(&server, json!({ "status": "up_to_date" }), ARTIFACT).await;
    let dir = tempfile::tempdir().expect("tempdir");
    let (uri, data) = (server.uri(), dir.path().to_path_buf());
    blocking(move || {
        let mut config = config(&uri, &key, &data, Version::new(1, 0, 0));
        config.enrollment_token = Some(ENROLLMENT_TOKEN.into());
        assert!(!format!("{config:?}").contains(ENROLLMENT_TOKEN));
        let (client, _) = ShipmapClient::initialize(config).expect("init");
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::UpToDate)
        ));
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::UpToDate)
        ));
    })
    .await;
    let registrations = registration_requests(&server).await;
    assert_eq!(registrations.len(), 1);
    assert_eq!(registrations[0]["enrollmentToken"], ENROLLMENT_TOKEN);
    for request in server.received_requests().await.unwrap_or_default() {
        if request.url.path() != "/v1/client/installations" {
            let text = String::from_utf8_lossy(&request.body).into_owned();
            assert!(!text.contains(ENROLLMENT_TOKEN), "{}", request.url);
        }
    }
    let state = std::fs::read_to_string(dir.path().join("shipmap-state.json")).expect("state");
    assert!(!state.contains(ENROLLMENT_TOKEN));
}

#[tokio::test]
async fn refuses_api_responses_larger_than_the_limit() {
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_api(
        &server,
        offer_body(&key, &key, &server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    // Registration is expected once per server.
    let tight_server = MockServer::start().await;
    mock_api(
        &tight_server,
        offer_body(&key, &key, &tight_server.uri(), "2.0.0"),
        ARTIFACT,
    )
    .await;
    let dir = tempfile::tempdir().expect("tempdir");
    let small = tempfile::tempdir().expect("tempdir");
    let (uri, tight_uri, data, small_data) = (
        server.uri(),
        tight_server.uri(),
        dir.path().to_path_buf(),
        small.path().to_path_buf(),
    );
    blocking(move || {
        // The default limit (1 MiB) leaves room for Shipmap's answers.
        let (client, _) =
            ShipmapClient::initialize(config(&uri, &key, &data, Version::new(1, 0, 0)))
                .expect("init");
        assert!(matches!(
            client.check_for_update(),
            Ok(UpdateCheck::Available(_))
        ));
        // The registration answer (about 200 bytes) exceeds a 64-byte limit.
        let mut tight = config(&tight_uri, &key, &small_data, Version::new(1, 0, 0));
        tight.max_response_size = 64;
        let (client, _) = ShipmapClient::initialize(tight).expect("init");
        assert!(matches!(
            client.check_for_update(),
            Err(SdkError::ResponseTooLarge { limit: 64 })
        ));
    })
    .await;
}

/// A server that streams an endless body without a length is cut off at the
/// limit instead of being buffered until the request timeout.
#[tokio::test]
async fn stops_reading_an_unbounded_response_at_the_limit() {
    use std::io::{Read as _, Write as _};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let uri = format!("http://{}", listener.local_addr().expect("addr"));
    let streamer = std::thread::spawn(move || {
        let (mut socket, _) = listener.accept().expect("accept");
        let mut request = [0_u8; 4096];
        let _ = socket.read(&mut request);
        let _ = socket.write_all(
            b"HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ntransfer-encoding: chunked\r\n\r\n",
        );
        let chunk = [b' '; 16 * 1024];
        let mut sent = 0_usize;
        // Far more than the limit; the client hangs up long before the end.
        while sent < 64 * 1024 * 1024 {
            let header = format!("{:x}\r\n", chunk.len());
            if socket.write_all(header.as_bytes()).is_err()
                || socket.write_all(&chunk).is_err()
                || socket.write_all(b"\r\n").is_err()
            {
                break;
            }
            sent += chunk.len();
        }
        sent
    });
    let key = SigningKey::from_bytes(&[7; 32]);
    let dir = tempfile::tempdir().expect("tempdir");
    let data = dir.path().to_path_buf();
    let started = Instant::now();
    let result = blocking(move || {
        let mut config = config(&uri, &key, &data, Version::new(1, 0, 0));
        config.max_response_size = 32 * 1024;
        let (client, _) = ShipmapClient::initialize(config).expect("init");
        client.check_for_update()
    })
    .await;
    assert!(matches!(
        result,
        Err(SdkError::ResponseTooLarge { limit: 32768 })
    ));
    assert!(started.elapsed() < Duration::from_secs(3));
    let sent = tokio::task::spawn_blocking(move || streamer.join().expect("streamer"))
        .await
        .expect("join");
    assert!(sent < 64 * 1024 * 1024, "the client kept reading");
}

// Metadata freshness (ADR 0021) ---------------------------------------------

mod freshness {
    use super::*;
    use shipmap_sdk::{FreshnessFailure, FreshnessPolicy, FreshnessResult};
    use shipmap_updater::head::{canonical_head_bytes, format_rfc3339, HeadRelease, HeadV1};
    use std::sync::{Arc, Mutex};

    const CHANNEL: &str = "stable";
    const DAY: u64 = 86_400;

    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after 1970")
            .as_secs()
    }

    fn release_key() -> SigningKey {
        SigningKey::from_bytes(&[7; 32])
    }

    fn freshness_key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn fresh_config(
        endpoint: &str,
        data_dir: &std::path::Path,
        policy: FreshnessPolicy,
        freshness: &SigningKey,
    ) -> ShipmapConfig {
        let mut config = config(endpoint, &release_key(), data_dir, Version::new(1, 0, 0));
        config.channel = Some(CHANNEL.into());
        config.freshness = policy;
        config.freshness_keys = vec![TrustedKey::from_bytes(freshness.verifying_key().to_bytes())];
        config
    }

    /// The manifest bytes an offer body carries.
    fn manifest_of(offer: &serde_json::Value) -> Vec<u8> {
        URL_SAFE_NO_PAD
            .decode(offer["manifest"].as_str().expect("manifest"))
            .expect("base64url")
    }

    fn listing(offer: &serde_json::Value) -> HeadRelease {
        HeadRelease {
            manifest_sha256: sha256_hex(&manifest_of(offer)),
            release_id: RELEASE.into(),
            version: offer["version"].as_str().expect("version").into(),
        }
    }

    struct Head {
        sequence: u64,
        issued: u64,
        expires: u64,
        channel: &'static str,
        releases: Vec<HeadRelease>,
    }

    impl Head {
        fn fresh(sequence: u64, releases: Vec<HeadRelease>) -> Self {
            let issued = now() - 3600;
            Self {
                sequence,
                issued,
                expires: issued + 14 * DAY,
                channel: CHANNEL,
                releases,
            }
        }

        fn signed(&self, signer: &SigningKey) -> serde_json::Value {
            let document = canonical_head_bytes(&HeadV1 {
                application_id: APP.into(),
                channel: self.channel.into(),
                expires_at: format_rfc3339(self.expires),
                issued_at: format_rfc3339(self.issued),
                releases: self.releases.clone(),
                schema: "shipmap.head.v1".into(),
                sequence: self.sequence,
            })
            .expect("canonical head");
            json!({
                "document": URL_SAFE_NO_PAD.encode(&document),
                "signatures": [{
                    "keyId": TrustedKey::from_bytes(signer.verifying_key().to_bytes()).key_id(),
                    "signature": URL_SAFE_NO_PAD.encode(signer.sign(&document).to_bytes()),
                }],
            })
        }
    }

    fn with_head(mut body: serde_json::Value, head: serde_json::Value) -> serde_json::Value {
        body["head"] = head;
        body
    }

    /// An update-check answer the test changes between checks.
    #[derive(Clone)]
    struct Answer(Arc<Mutex<serde_json::Value>>);

    impl Answer {
        fn set(&self, body: serde_json::Value) {
            *self.0.lock().expect("answer lock") = body;
        }
    }

    impl wiremock::Respond for Answer {
        fn respond(&self, _: &wiremock::Request) -> ResponseTemplate {
            ResponseTemplate::new(200).set_body_json(self.0.lock().expect("answer lock").clone())
        }
    }

    async fn mock_switchable(server: &MockServer) -> Answer {
        let answer = Answer(Arc::new(Mutex::new(json!({ "status": "up_to_date" }))));
        Mock::given(method("POST"))
            .and(path("/v1/client/installations"))
            .respond_with(ResponseTemplate::new(201).set_body_json(json!({
                "installationId": "0f8fad5b-d9cb-469f-a165-70867728950e",
                "credential": CREDENTIAL,
                "channel": { "id": "11111111-1111-4111-8111-111111111111", "slug": CHANNEL }
            })))
            .mount(server)
            .await;
        Mock::given(method("POST"))
            .and(path("/v1/client/updates/check"))
            .respond_with(answer.clone())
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
            .respond_with(ResponseTemplate::new(200).set_body_bytes(ARTIFACT.to_vec()))
            .mount(server)
            .await;
        answer
    }

    fn stale(check: Result<UpdateCheck, SdkError>) -> FreshnessFailure {
        match check.expect("check") {
            UpdateCheck::MetadataStale { reason } => reason,
            other => panic!("expected stale metadata, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn enforce_installs_an_offer_listed_in_a_fresh_head() {
        let server = MockServer::start().await;
        let answer = mock_switchable(&server).await;
        let offer = offer_body(&release_key(), &release_key(), &server.uri(), "2.0.0");
        let freshness = freshness_key(21);
        answer.set(with_head(
            offer.clone(),
            Head::fresh(5, vec![listing(&offer)]).signed(&freshness),
        ));
        let dir = tempfile::tempdir().expect("tempdir");
        let (uri, data) = (server.uri(), dir.path().to_path_buf());
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Enforce,
                &freshness,
            ))
            .expect("init");
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::NotChecked
            );
            let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
                panic!("expected an offer");
            };
            let artifact = client.download(&offer, &data).expect("verified download");
            assert_eq!(std::fs::read(artifact.path()).expect("artifact"), ARTIFACT);

            let status = client.freshness_status();
            assert!(matches!(
                status.last_result,
                FreshnessResult::Verified { sequence: 5, .. }
            ));
            assert_eq!(status.floor_sequence, Some(5));
            assert_eq!(status.days_since_last_valid_head, Some(0));
            assert!(status.newer_version_in_head);
            // The floor is in the state file, written atomically with the rest.
            let saved = shipmap_sdk::state::load(&data).expect("state");
            assert_eq!(saved.head_floor.map(|floor| floor.sequence), Some(5));
            assert_eq!(saved.head_seen_channel.as_deref(), Some(CHANNEL));
        })
        .await;
    }

    #[tokio::test]
    async fn enforce_refuses_missing_expired_unlisted_foreign_and_older_heads() {
        let server = MockServer::start().await;
        let answer = mock_switchable(&server).await;
        let offer = offer_body(&release_key(), &release_key(), &server.uri(), "2.0.0");
        let freshness = freshness_key(21);
        let dir = tempfile::tempdir().expect("tempdir");
        let (uri, data) = (server.uri(), dir.path().to_path_buf());
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Enforce,
                &freshness,
            ))
            .expect("init");
            let listed = vec![listing(&offer)];

            // No head at all: neither the offer nor "up to date" is trusted.
            answer.set(offer.clone());
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadMissing
            );
            answer.set(json!({ "status": "up_to_date" }));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadMissing
            );
            answer.set(json!({ "status": "current_release_revoked" }));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadMissing
            );

            // Expired.
            let mut expired = Head::fresh(5, listed.clone());
            expired.issued = now() - 20 * DAY;
            expired.expires = now() - DAY;
            answer.set(with_head(offer.clone(), expired.signed(&freshness)));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadExpired
            );

            // A validly signed offer the head does not list.
            answer.set(with_head(
                offer.clone(),
                Head::fresh(5, vec![]).signed(&freshness),
            ));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::OfferNotInHead
            );

            // Signed by the release key (role confusion) or for another channel.
            answer.set(with_head(
                offer.clone(),
                Head::fresh(5, listed.clone()).signed(&release_key()),
            ));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadInvalid
            );
            let mut beta = Head::fresh(5, listed.clone());
            beta.channel = "beta";
            answer.set(with_head(offer.clone(), beta.signed(&freshness)));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadInvalid
            );
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::Failed(FreshnessFailure::HeadInvalid)
            );

            // Nothing failing above moved the floor; a valid head does.
            answer.set(with_head(
                json!({ "status": "up_to_date" }),
                Head::fresh(9, listed.clone()).signed(&freshness),
            ));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            // An older head is then a rollback, even if it lists the offer.
            answer.set(with_head(
                offer.clone(),
                Head::fresh(8, listed.clone()).signed(&freshness),
            ));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadRollback
            );
            // A different document with the same sequence is equivocation.
            answer.set(with_head(
                offer.clone(),
                Head::fresh(9, vec![]).signed(&freshness),
            ));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadRollback
            );
            assert_eq!(client.freshness_status().floor_sequence, Some(9));
        })
        .await;
    }

    #[tokio::test]
    async fn monitor_records_but_never_blocks_and_ratchets_on_a_seen_head() {
        let server = MockServer::start().await;
        let answer = mock_switchable(&server).await;
        let offer = offer_body(&release_key(), &release_key(), &server.uri(), "2.0.0");
        let freshness = freshness_key(21);
        let dir = tempfile::tempdir().expect("tempdir");
        let (uri, data) = (server.uri(), dir.path().to_path_buf());
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Monitor,
                &freshness,
            ))
            .expect("init");

            // Before the publisher signs heads: nothing to check, nothing blocked.
            answer.set(offer.clone());
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::Available(_))
            ));
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::NotPresent
            );

            // An unlisted offer is still offered, but recorded.
            answer.set(with_head(
                offer.clone(),
                Head::fresh(3, vec![]).signed(&freshness),
            ));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::Available(_))
            ));
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::Failed(FreshnessFailure::OfferNotInHead)
            );

            answer.set(with_head(
                json!({ "status": "up_to_date" }),
                Head::fresh(3, vec![]).signed(&freshness),
            ));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            assert!(matches!(
                client.freshness_status().last_result,
                FreshnessResult::Verified { sequence: 3, .. }
            ));
            assert!(!client.freshness_status().newer_version_in_head);

            // Once a head was seen, omitting it is recorded as missing.
            answer.set(json!({ "status": "up_to_date" }));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::Failed(FreshnessFailure::HeadMissing)
            );
        })
        .await;

        // The ratchet survives a restart.
        let (uri, data) = (server.uri(), dir.path().to_path_buf());
        let freshness = freshness_key(21);
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Monitor,
                &freshness,
            ))
            .expect("init");
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::Failed(FreshnessFailure::HeadMissing)
            );
        })
        .await;
    }

    #[tokio::test]
    async fn the_floor_survives_restarts_and_resets_when_freshness_keys_change() {
        let server = MockServer::start().await;
        let answer = mock_switchable(&server).await;
        let old_key = freshness_key(21);
        let new_key = freshness_key(22);
        let dir = tempfile::tempdir().expect("tempdir");
        let up_to_date = || json!({ "status": "up_to_date" });

        // A (stolen) key fast-forwards the sequence.
        answer.set(with_head(
            up_to_date(),
            Head::fresh(1_000_000, vec![]).signed(&old_key),
        ));
        let (uri, data, signer) = (server.uri(), dir.path().to_path_buf(), old_key.clone());
        let check = answer.clone();
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Enforce,
                &signer,
            ))
            .expect("init");
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            drop(client);

            // Restart with the same pins: the legitimate low sequence is refused.
            check.set(with_head(
                up_to_date(),
                Head::fresh(4, vec![]).signed(&signer),
            ));
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Enforce,
                &signer,
            ))
            .expect("init");
            assert_eq!(client.freshness_status().floor_sequence, Some(1_000_000));
            assert_eq!(
                stale(client.check_for_update()),
                FreshnessFailure::HeadRollback
            );
        })
        .await;

        // A build pinning the replacement key discards that floor.
        answer.set(with_head(
            up_to_date(),
            Head::fresh(4, vec![]).signed(&new_key),
        ));
        let (uri, data) = (server.uri(), dir.path().to_path_buf());
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(fresh_config(
                &uri,
                &data,
                FreshnessPolicy::Enforce,
                &new_key,
            ))
            .expect("init");
            assert_eq!(client.freshness_status().floor_sequence, None);
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            assert_eq!(client.freshness_status().floor_sequence, Some(4));
        })
        .await;
    }

    #[tokio::test]
    async fn off_ignores_heads_so_answers_carrying_them_still_work() {
        // The current SDK with freshness off stands in for SDKs that predate
        // ADR 0021: an added `head` field, even a malformed one, changes nothing.
        let server = MockServer::start().await;
        let answer = mock_switchable(&server).await;
        let offer = offer_body(&release_key(), &release_key(), &server.uri(), "2.0.0");
        let dir = tempfile::tempdir().expect("tempdir");
        let (uri, data) = (server.uri(), dir.path().to_path_buf());
        blocking(move || {
            let (client, _) = ShipmapClient::initialize(config(
                &uri,
                &release_key(),
                &data,
                Version::new(1, 0, 0),
            ))
            .expect("init");
            answer.set(with_head(
                offer.clone(),
                Head::fresh(1, vec![listing(&offer)]).signed(&freshness_key(21)),
            ));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::Available(_))
            ));
            answer.set(with_head(offer, json!({ "document": 5, "extra": true })));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::Available(_))
            ));
            answer.set(with_head(
                json!({ "status": "up_to_date" }),
                json!("garbage"),
            ));
            assert!(matches!(
                client.check_for_update(),
                Ok(UpdateCheck::UpToDate)
            ));
            assert_eq!(
                client.freshness_status().last_result,
                FreshnessResult::NotChecked
            );
        })
        .await;
    }

    #[test]
    fn a_freshness_policy_needs_a_pinned_channel_and_separate_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        let freshness = freshness_key(21);
        let base = fresh_config(
            "https://updates.example.com",
            dir.path(),
            FreshnessPolicy::Enforce,
            &freshness,
        );
        assert!(ShipmapClient::initialize(base.clone()).is_ok());

        let mut no_channel = base.clone();
        no_channel.channel = None;
        assert!(matches!(
            ShipmapClient::initialize(no_channel.clone()),
            Err(SdkError::InvalidConfig(_))
        ));
        no_channel.freshness = FreshnessPolicy::Monitor;
        assert!(matches!(
            ShipmapClient::initialize(no_channel.clone()),
            Err(SdkError::InvalidConfig(_))
        ));
        no_channel.freshness = FreshnessPolicy::Off;
        assert!(ShipmapClient::initialize(no_channel).is_ok());

        let mut no_keys = base.clone();
        no_keys.freshness_keys.clear();
        assert!(matches!(
            ShipmapClient::initialize(no_keys),
            Err(SdkError::InvalidConfig(_))
        ));

        let mut shared = base;
        shared.freshness_keys.push(TrustedKey::from_bytes(
            release_key().verifying_key().to_bytes(),
        ));
        assert!(matches!(
            ShipmapClient::initialize(shared),
            Err(SdkError::InvalidConfig(_))
        ));
    }
}
