#![cfg(windows)]
//! The Windows path against the real Windows Installer (issue #1): two small
//! per-user MSI packages are built with WiX 5 and updated through
//! `WindowsMsiAdapter`, quietly and with the progress bar, with the next
//! launch reporting the attempt as installed or failed.
//!
//! Needs WiX 5 (`dotnet tool install --global wix --version 5.0.2`) on PATH,
//! a non-elevated process, and `TEST_WINDOWS_MSI=1`. Without the variable the
//! five installer tests return at once (both fixture tests always run). The
//! tests use fixed product names and take turns in this process;
//! do not run two copies of this suite at once.
//!
//! Every installation gets a log path of its own. An installation counts as
//! finished when its `msiexec` verbose log ends; its exit code is the last
//! `MainEngineThread is returning N` line of the client in that log, and only
//! 0 is accepted (3010, success with a restart pending, is a failure here).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use semver::Version;
use serde_json::json;
use sha2::{Digest, Sha256};
use shipmap_sdk::{
    InstallError, LaunchReport, MsiUi, PlatformAdapter, ShipmapClient, ShipmapConfig, Target,
    TrustedKey, UpdateCheck, VerifiedArtifact, WindowsMsiAdapter,
};
use shipmap_updater::manifest::{canonical_manifest_bytes, ManifestArtifact, ManifestV1};
use shipmap_updater::{download_verified, verify_offer, UntrustedOffer, VerificationPolicy};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};
use wiremock::matchers::{header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const APP: &str = "6f1c2a3e-8b4d-4c5e-9f60-718293a4b5c6";
const RELEASE: &str = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CREDENTIAL: &str =
    "smi_0f8fad5bd9cb469fa16570867728950e_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const LOG_END: &str = "=== Verbose logging stopped:";

/// Products install into the same per-user tree and Windows Installer runs
/// one transaction at a time, so the tests take turns.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn enabled() -> bool {
    std::env::var("TEST_WINDOWS_MSI").as_deref() == Ok("1")
}

async fn lock_serial() -> tokio::sync::MutexGuard<'static, ()> {
    SERIAL.lock().await
}

fn system32() -> PathBuf {
    PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into()))
        .join("System32")
}

fn powershell_path() -> PathBuf {
    system32()
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

/// Runs Windows PowerShell and returns its standard output, or what went
/// wrong. Values reach the script through environment variables, so nothing
/// is quoted into it.
fn powershell_run(script: &str, envs: &[(&str, String)]) -> Result<String, String> {
    let mut command = Command::new(powershell_path());
    command
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            script,
        ])
        .stdin(Stdio::null());
    for (name, value) in envs {
        command.env(name, value);
    }
    let output = command
        .output()
        .map_err(|error| format!("powershell did not run: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "powershell failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Like [`powershell_run`], but a failure stops the test.
fn run_powershell(script: &str, envs: &[(&str, String)]) -> String {
    powershell_run(script, envs).unwrap_or_else(|error| panic!("{error}"))
}

/// The tests must run without administrator rights: the token's
/// Administrators group (`S-1-5-32-544`) must be absent or marked "deny
/// only". A standard user has such a token, and so does this user's token
/// after UAC split it. The Windows CI job runs the suite as a temporary
/// standard local account; `runas /trustlevel` does not work for this
/// (`msiexec` returns 1625 under its restricted token), and on a runner with
/// UAC off a scheduled task with `/rl LIMITED` still gets the administrator's
/// token.
fn assert_without_administrator() {
    let groups = Command::new(system32().join("whoami.exe"))
        .args(["/groups", "/fo", "csv", "/nh"])
        .output()
        .expect("whoami runs");
    assert!(groups.status.success(), "whoami failed: {groups:?}");
    let text = String::from_utf8_lossy(&groups.stdout);
    let enabled_admin = text.lines().any(|line| {
        line.contains("S-1-5-32-544")
            && !line.to_ascii_lowercase().contains("deny only")
            && !line.contains("Group used for deny only")
    });
    assert!(
        !enabled_admin,
        "run the Windows MSI tests without an administrator; whoami listed: {text}"
    );
}

fn require_wix() {
    let probe = Command::new("wix.exe").arg("--version").output();
    assert!(
        matches!(&probe, Ok(output) if output.status.success()),
        "WiX 5 is needed (dotnet tool install --global wix --version 5.0.2) and wix.exe must be on PATH"
    );
}

struct Product {
    name: &'static str,
    upgrade_code: &'static str,
    folder: &'static str,
}

/// `%LOCALAPPDATA%` when it is an absolute path. Cleanup deletes directories
/// below it, so a relative or missing value must never be used.
fn local_app_data() -> Option<PathBuf> {
    let path = PathBuf::from(std::env::var_os("LOCALAPPDATA")?);
    (!path.as_os_str().is_empty() && path.is_absolute()).then_some(path)
}

impl Product {
    fn install_dir_with(&self, base: &Path) -> PathBuf {
        base.join("Programs").join(self.folder)
    }

    fn install_dir(&self) -> PathBuf {
        let base =
            local_app_data().unwrap_or_else(|| panic!("%LOCALAPPDATA% must be an absolute path"));
        self.install_dir_with(&base)
    }
}

const UPGRADE: Product = Product {
    name: "Shipmap Msi Test Upgrade",
    upgrade_code: "11111111-2222-4333-8444-555566667777",
    folder: "Shipmap Msi Test Äpp",
};

const PASSIVE: Product = Product {
    name: "Shipmap Msi Test Passive",
    upgrade_code: "22222222-3333-4444-8555-666677778888",
    folder: "Shipmap Msi Test Äpp Öl",
};

const FAILED: Product = Product {
    name: "Shipmap Msi Test Failed",
    upgrade_code: "33333333-4444-4555-8666-777788889999",
    folder: "Shipmap Msi Failed Äpp",
};

const BUSY: Product = Product {
    name: "Shipmap Msi Test Busy",
    upgrade_code: "44444444-5555-4666-8777-88889999AAAA",
    folder: "Shipmap Msi Busy Äpp",
};

const BUSY_PASSIVE: Product = Product {
    name: "Shipmap Msi Test Busy Passive",
    upgrade_code: "77777777-8888-4999-8AAA-BBBBCCCCDDDD",
    folder: "Shipmap Msi Busy Passive Äpp",
};

const WAIT: Product = Product {
    name: "Shipmap Msi Test Wait",
    upgrade_code: "55555555-6666-4777-8888-9999AAAABBBB",
    folder: "Shipmap Msi Wait Äpp",
};

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn target() -> Target {
    Target {
        platform: "windows".into(),
        arch: "x86_64".into(),
        package_type: "msi".into(),
    }
}

const INSTALLED_PRODUCTS_SCRIPT: &str = r#"
$name = $env:SHIPMAP_MSI_NAME
foreach ($hive in 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall','HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall') {
  Get-ChildItem $hive -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if ($p.DisplayName -eq $name) { Write-Output ("{0}|{1}" -f $_.PSChildName, $p.DisplayVersion) }
  }
}
"#;

fn parse_installed(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let (code, version) = line.trim().split_once('|')?;
            Some((code.to_owned(), version.to_owned()))
        })
        .collect()
}

/// (product code, display version) of every installed-products entry with
/// this name, in the per-user and the machine-wide uninstall keys.
fn installed_products(name: &str) -> Vec<(String, String)> {
    parse_installed(&run_powershell(
        INSTALLED_PRODUCTS_SCRIPT,
        &[("SHIPMAP_MSI_NAME", name.to_owned())],
    ))
}

/// The same list for cleanup paths, which must not stop the test on an
/// error: `None` when the list could not be read.
fn installed_products_quiet(name: &str) -> Option<Vec<(String, String)>> {
    let text = powershell_run(
        INSTALLED_PRODUCTS_SCRIPT,
        &[("SHIPMAP_MSI_NAME", name.to_owned())],
    )
    .ok()?;
    Some(parse_installed(&text))
}

/// Removes the test product below the validated `dir`, best effort, and
/// never panics: it runs while a test unwinds as well.
fn try_uninstall_quiet(name: &str, dir: &Path) {
    if let Some(entries) = installed_products_quiet(name) {
        for (code, _) in entries {
            let _ = Command::new(system32().join("msiexec.exe"))
                .args(["/x", &code, "/quiet", "/norestart"])
                .status();
        }
    }
    let _ = fs::remove_dir_all(dir);
}

/// Removes a test product at the start and the end of a test, also when an
/// assertion fails. A leftover that cannot be removed at the start fails the
/// test; at the end it is removed best effort. The directory is resolved
/// once, from a validated `%LOCALAPPDATA%`, and stored here for cleanup.
struct ProductGuard {
    product: &'static Product,
    dir: PathBuf,
}

impl ProductGuard {
    fn clean(product: &'static Product) -> Self {
        let base =
            local_app_data().unwrap_or_else(|| panic!("%LOCALAPPDATA% must be an absolute path"));
        let dir = product.install_dir_with(&base);
        for (code, _) in installed_products(product.name) {
            let status = Command::new(system32().join("msiexec.exe"))
                .args(["/x", &code, "/quiet", "/norestart"])
                .status()
                .expect("msiexec runs");
            assert!(
                status.success(),
                "uninstalling a leftover {code} failed: {status}"
            );
        }
        match fs::remove_dir_all(&dir) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => panic!("removing the leftover {} failed: {error}", dir.display()),
        }
        Self { product, dir }
    }
}

impl Drop for ProductGuard {
    fn drop(&mut self) {
        try_uninstall_quiet(self.product.name, &self.dir);
    }
}

fn registered_version(name: &str) -> Option<String> {
    let output = Command::new(system32().join("reg.exe"))
        .args(["query", &format!(r"HKCU\Software\{name}"), "/v", "Version"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    text.lines().find_map(|line| {
        let at = line.find("REG_SZ")?;
        Some(line[at + "REG_SZ".len()..].trim().to_owned())
    })
}

fn files_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap_or_else(|error| panic!("{} is readable: {error}", dir.display()))
        .filter_map(|entry| {
            entry
                .ok()
                .map(|e| e.file_name().to_string_lossy().into_owned())
        })
        .collect();
    names.sort();
    names
}

fn assert_no_reboot_pending(product: &Product) {
    let dir = product.install_dir();
    assert!(dir.is_dir(), "{} exists", dir.display());
    for name in files_in(&dir) {
        assert!(
            !name.ends_with(".rbf"),
            "a file awaits replacement at reboot: {name}"
        );
    }
    let script = r#"
$folder = $env:SHIPMAP_MSI_FOLDER
$ops = @((Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager' -Name PendingFileRenameOperations -ErrorAction SilentlyContinue).PendingFileRenameOperations | Where-Object { $_ -like "*$folder*" })
Write-Output ("pending=" + $ops.Count)
"#;
    let output = run_powershell(script, &[("SHIPMAP_MSI_FOLDER", product.folder.to_owned())]);
    assert!(
        output.trim() == "pending=0",
        "{} files are scheduled for replacement on the next restart ({output})",
        product.name
    );
}

/// msiexec writes its verbose log as UTF-16LE. A missing or partial file
/// reads as empty text.
fn log_text(path: &Path) -> String {
    let Ok(raw) = fs::read(path) else {
        return String::new();
    };
    let units: Vec<u16> = raw
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

/// The exit code the installer client ended with, from its verbose log: the
/// last `MainEngineThread is returning N` line of the client (`MSI (c)`),
/// written before the closing line of the log. 0 is success, 3010 would mean
/// a restart is required to finish, 1603 a failure.
fn installer_exit_code(log: &str) -> Option<i64> {
    let line = log
        .lines()
        .rev()
        .find(|line| line.contains("MSI (c)") && line.contains("MainEngineThread is returning "))?;
    let (_, tail) = line.split_once("MainEngineThread is returning ")?;
    tail.trim().parse().ok()
}

/// Waits until msiexec's verbose log ends and a client exit code is there,
/// and returns the very text that satisfied the condition.
fn wait_for_log_end(adapter: &WindowsMsiAdapter) -> String {
    let mut seen = String::new();
    wait_until("msiexec finished (its verbose log ends)", || {
        seen = log_text(&adapter.log_path);
        seen.contains(LOG_END) && installer_exit_code(&seen).is_some()
    });
    seen
}

/// The files, the registered version and the single entry under installed
/// apps of a version that is in place.
fn assert_installed(product: &Product, version: &str) {
    let dir = product.install_dir();
    assert_eq!(
        files_in(&dir),
        ["app.txt", "readme.txt"],
        "{}: files of {version}",
        product.name
    );
    assert_eq!(
        fs::read_to_string(dir.join("app.txt")).expect("app.txt"),
        format!("version {version}")
    );
    assert_eq!(
        fs::read_to_string(dir.join("readme.txt")).expect("readme.txt"),
        format!("readme of {version}")
    );
    assert_eq!(
        registered_version(product.name).as_deref(),
        Some(version),
        "{}: registry version",
        product.name
    );
    let entries = installed_products(product.name);
    assert_eq!(
        entries.len(),
        1,
        "{}: one entry under installed apps, got {entries:?}",
        product.name
    );
    assert_eq!(
        entries[0].1, version,
        "{}: installed apps version",
        product.name
    );
    assert_no_reboot_pending(product);
}

/// Polls until `condition` holds.
fn wait_until(what: &str, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(120);
    while !condition() {
        assert!(Instant::now() < deadline, "timed out waiting until {what}");
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Whether `version` is in place right now: the files written by the
/// package, the value under HKCU and one entry under installed apps.
fn installed_now(product: &Product, version: &str) -> bool {
    let app = fs::read_to_string(product.install_dir().join("app.txt")).ok();
    if app.as_deref() != Some(format!("version {version}").as_str()) {
        return false;
    }
    if registered_version(product.name).as_deref() != Some(version) {
        return false;
    }
    let entries = installed_products(product.name);
    entries.len() == 1 && entries[0].1 == version
}

fn wait_until_installed(product: &Product, version: &str) {
    wait_until(&format!("{} is {version}", product.name), || {
        installed_now(product, version)
    });
}

/// A copy of `adapter` whose log path is used by no earlier installation, so
/// a finished old log can never be taken for the end of a new run.
fn adapter_with_fresh_log(adapter: &WindowsMsiAdapter) -> WindowsMsiAdapter {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let mut fresh = adapter.clone();
    let name = adapter
        .log_path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "install.log".into());
    fresh.log_path = adapter
        .log_path
        .with_file_name(format!("{name}-{}-{n}.log", std::process::id()));
    fresh
}

/// Starts the installer on a log of its own and waits for that log to end.
fn start_and_wait(
    adapter: &WindowsMsiAdapter,
    artifact: &VerifiedArtifact,
) -> (WindowsMsiAdapter, String) {
    let fresh = adapter_with_fresh_log(adapter);
    fresh.install(artifact).expect("the adapter starts msiexec");
    let log = wait_for_log_end(&fresh);
    (fresh, log)
}

/// Installs `artifact` on a fresh log, requires exit code 0 and returns the
/// adapter that was used (with its log path) and the log text.
fn install_through(
    adapter: &WindowsMsiAdapter,
    artifact: &VerifiedArtifact,
    product: &Product,
    version: &str,
) -> (WindowsMsiAdapter, String) {
    let (used, log) = start_and_wait(adapter, artifact);
    assert_eq!(
        installer_exit_code(&log),
        Some(0),
        "{}: msiexec did not end with success (3010 would mean a restart is required); log tail:\n{}",
        product.name,
        log_tail(&log, 30000)
    );
    wait_until_installed(product, version);
    (used, log)
}

/// The last `chars` characters of `text`, for failure messages.
fn log_tail(text: &str, chars: usize) -> String {
    let tail: Vec<char> = {
        let mut tail: Vec<char> = text.chars().rev().take(chars).collect();
        tail.reverse();
        tail
    };
    tail.into_iter().collect()
}

/// Escapes text for use in a double-quoted XML attribute value.
fn xml_escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            other => escaped.push(other),
        }
    }
    escaped
}

/// Builds a per-user MSI like `examples/demo-app/package/windows.wxs`: user
/// scope, `MajorUpgrade` scheduled so that a failed install rolls back to
/// the old version, files and a version value under HKCU. A failing package
/// has a deferred action that fails after the files are copied.
fn build_msi(work: &Path, product: &Product, version: &str, failing: bool) -> Vec<u8> {
    let build = work.join(format!(
        "build-{}-{version}",
        product.name.replace(' ', "-")
    ));
    let payload = build.join("payload");
    fs::create_dir_all(&payload).expect("payload dir");
    fs::write(payload.join("app.txt"), format!("version {version}")).expect("app.txt");
    fs::write(payload.join("readme.txt"), format!("readme of {version}")).expect("readme.txt");
    let payload = xml_escape(&payload.display().to_string().replace('/', "\\"));
    let action = if failing {
        // The files are in place for a few seconds before the action fails,
        // so the test can see that the install started before it rolls back.
        r#"    <CustomAction Id="Fail" Directory="INSTALLFOLDER" ExeCommand="cmd.exe /c ping -n 4 127.0.0.1 &amp; exit 1" Execute="deferred" Return="check" Impersonate="yes" />
    <InstallExecuteSequence>
      <Custom Action="Fail" After="InstallFiles" Condition="1" />
    </InstallExecuteSequence>
"#
    } else {
        ""
    };
    let (name, upgrade_code, folder) = (product.name, product.upgrade_code, product.folder);
    let wxs = format!(
        r#"<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="{name}" Manufacturer="Shipmap" Version="{version}" UpgradeCode="{upgrade_code}" Scope="perUser">
    <MajorUpgrade DowngradeErrorMessage="A newer version is already installed." Schedule="afterInstallExecute" />
    <MediaTemplate EmbedCab="yes" />
    <StandardDirectory Id="LocalAppDataFolder">
      <Directory Id="ProgramsFolder" Name="Programs">
        <Directory Id="INSTALLFOLDER" Name="{folder}" />
      </Directory>
    </StandardDirectory>
    <Component Id="App" Directory="INSTALLFOLDER" Guid="{upgrade_code}">
      <File Id="AppTxt" Name="app.txt" Source="{payload}\app.txt" />
      <File Id="ReadmeTxt" Name="readme.txt" Source="{payload}\readme.txt" />
      <RegistryValue Root="HKCU" Key="Software\{name}" Name="Version" Type="string" Value="{version}" KeyPath="yes" />
      <RemoveFolder Id="RemoveInstallFolder" Directory="INSTALLFOLDER" On="uninstall" />
      <RemoveRegistryKey Id="RemoveInstallKey" Root="HKCU" Key="Software\{name}" Action="removeOnUninstall" />
    </Component>
{action}  </Package>
</Wix>
"#
    );
    let wxs_path = build.join("package.wxs");
    fs::write(&wxs_path, wxs).expect("wxs");
    let msi = build.join(format!("{}-{version}.msi", product.name.replace(' ', "-")));
    let output = Command::new("wix.exe")
        .args(["build", "-arch", "x64", "-intermediatefolder"])
        .arg(build.join("obj"))
        .args(["-pdbtype", "none", "-o"])
        .arg(&msi)
        .arg(&wxs_path)
        .output()
        .expect("wix.exe runs");
    assert!(
        output.status.success(),
        "wix build failed for {} {version}:\n{}\n{}",
        product.name,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    fs::read(&msi).expect("msi bytes")
}

fn msiexec_adapter(work: &Path, ui: MsiUi) -> WindowsMsiAdapter {
    let logs = work.join("logs тест");
    fs::create_dir_all(&logs).expect("log dir");
    WindowsMsiAdapter {
        ui,
        log_path: logs.join("install log ё.log"),
    }
}

/// A `VerifiedArtifact` holding `bytes`: served once over loopback HTTP,
/// verified against a manifest signed with a test key.
async fn verified(work: &Path, bytes: &[u8], version: &str) -> VerifiedArtifact {
    let server = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/artifact"))
        .respond_with(ResponseTemplate::new(200).set_body_bytes(bytes.to_vec()))
        .mount(&server)
        .await;
    let key = SigningKey::from_bytes(&[7; 32]);
    let signed = canonical_manifest_bytes(&ManifestV1 {
        schema: "shipmap.manifest.v1".into(),
        application_id: APP.into(),
        release_id: RELEASE.into(),
        version: version.into(),
        issued_at: "2026-12-15T10:00:00Z".into(),
        artifacts: vec![ManifestArtifact {
            platform: "windows".into(),
            arch: "x86_64".into(),
            package_type: "msi".into(),
            size: bytes.len() as u64,
            sha256: sha256_hex(bytes),
        }],
    })
    .expect("canonical manifest");
    let untrusted = UntrustedOffer {
        release_id: RELEASE.into(),
        version: version.into(),
        signature: URL_SAFE_NO_PAD.encode(key.sign(&signed).to_bytes()),
        manifest: signed,
        key_id: TrustedKey::from_bytes(key.verifying_key().to_bytes())
            .key_id()
            .to_owned(),
    };
    let trusted = [TrustedKey::from_bytes(key.verifying_key().to_bytes())];
    let target = target();
    let installed = Version::new(0, 0, 1);
    let policy = VerificationPolicy {
        application_id: APP,
        target: &target,
        trusted_keys: &trusted,
        installed_version: &installed,
        max_artifact_size: 512 * 1024 * 1024,
        head: None,
    };
    let offer = verify_offer(&untrusted, &policy).expect("verified offer");
    let url = format!("{}/artifact", server.uri());
    let dir = work.join(format!("downloads-{version}"));
    fs::create_dir_all(&dir).expect("download dir");
    tokio::task::spawn_blocking(move || {
        download_verified(&reqwest::blocking::Client::new(), &url, &offer, &dir)
    })
    .await
    .expect("blocking download")
    .expect("verified download")
}

fn config(endpoint: &str, key: &SigningKey, data_dir: &Path, version: Version) -> ShipmapConfig {
    let mut config = ShipmapConfig::new(
        endpoint,
        APP,
        version,
        target(),
        vec![TrustedKey::from_bytes(key.verifying_key().to_bytes())],
        data_dir,
    );
    config.allow_insecure_loopback = true;
    config.request_timeout = Duration::from_secs(5);
    #[cfg(feature = "os-credential-store")]
    {
        config.use_os_credential_store = false;
    }
    config
}

fn offer_body(key: &SigningKey, server: &str, version: &str, artifact: &[u8]) -> serde_json::Value {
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
            size: artifact.len() as u64,
            sha256: sha256_hex(artifact),
        }],
    })
    .expect("canonical");
    json!({
        "status": "update_available",
        "releaseId": RELEASE,
        "rolloutId": null,
        "version": version,
        "manifest": URL_SAFE_NO_PAD.encode(&manifest),
        "signature": URL_SAFE_NO_PAD.encode(key.sign(&manifest).to_bytes()),
        "keyId": TrustedKey::from_bytes(key.verifying_key().to_bytes()).key_id(),
        "artifact": { "platform": "windows", "arch": "x86_64", "packageType": "msi", "size": artifact.len(), "sha256": sha256_hex(artifact) },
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
    Mock::given(method("POST"))
        .and(path("/v1/client/update-attempts"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "accepted": 8, "duplicates": 0, "rejected": [], "reportingDisabled": false
        })))
        .mount(server)
        .await;
}

async fn reported_states(server: &MockServer) -> Vec<(String, String, String)> {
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
                report["errorCode"].as_str().unwrap_or_default().to_owned(),
            ));
        }
    }
    states
}

/// A child process that is killed and reaped when this guard is dropped, also
/// while a test unwinds.
struct ChildGuard(Option<std::process::Child>);

impl ChildGuard {
    fn new(child: std::process::Child) -> Self {
        Self(Some(child))
    }

    fn child(&mut self) -> &mut std::process::Child {
        self.0.as_mut().expect("the child is present")
    }

    fn try_wait(&mut self) -> std::io::Result<Option<std::process::ExitStatus>> {
        self.child().try_wait()
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(child) = self.0.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

/// A PowerShell process that keeps `file` open with read sharing only (a
/// writer cannot replace it). It writes a ready file once the lock is held
/// and then waits until the test releases it, its maximum time passes (which
/// it records in an expired file; a test must never accept that as the end),
/// or Windows Installer's Restart Manager closes it.
struct Holder {
    child: ChildGuard,
    pid: u32,
    release: PathBuf,
    expired: PathBuf,
}

impl Holder {
    fn start(work: &Path, tag: &str, file: &Path, max_seconds: u32) -> Self {
        use std::os::windows::process::CommandExt;
        // Its own (hidden) console: Restart Manager closes this process
        // while the update runs, and that must not reach the test's console.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let ready = work.join(format!("holder-{tag}.ready"));
        let release = work.join(format!("holder-{tag}.release"));
        let expired = work.join(format!("holder-{tag}.expired"));
        for old in [&ready, &release, &expired] {
            let _ = fs::remove_file(old);
        }
        let script = r#"
$ErrorActionPreference = 'Stop'
$f = [System.IO.File]::Open($env:SHIPMAP_HOLD_FILE, 'Open', 'Read', 'Read')
try {
  Set-Content -LiteralPath $env:SHIPMAP_HOLD_READY -Value 'locked' -NoNewline
  $deadline = (Get-Date).AddSeconds([int]$env:SHIPMAP_HOLD_SECONDS)
  while ($true) {
    if (Test-Path -LiteralPath $env:SHIPMAP_HOLD_RELEASE) { break }
    if ((Get-Date) -ge $deadline) {
      Set-Content -LiteralPath $env:SHIPMAP_HOLD_EXPIRED -Value 'expired' -NoNewline
      break
    }
    Start-Sleep -Milliseconds 50
  }
} finally {
  $f.Close()
}
"#;
        let spawned = Command::new(powershell_path())
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-Command",
                script,
            ])
            .env("SHIPMAP_HOLD_FILE", file)
            .env("SHIPMAP_HOLD_READY", &ready)
            .env("SHIPMAP_HOLD_RELEASE", &release)
            .env("SHIPMAP_HOLD_EXPIRED", &expired)
            .env("SHIPMAP_HOLD_SECONDS", max_seconds.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .expect("holder starts");
        // The guard exists before the first wait: a failing start still ends
        // the process.
        let mut child = ChildGuard::new(spawned);
        let pid = child.0.as_ref().expect("the child is present").id();
        let deadline = Instant::now() + Duration::from_secs(20);
        while !ready.exists() {
            if let Some(status) = child.try_wait().expect("holder state") {
                use std::io::Read;
                let mut stderr = String::new();
                if let Some(mut pipe) = child.child().stderr.take() {
                    let _ = pipe.read_to_string(&mut stderr);
                }
                panic!("holder {tag} ended before it locked the file ({status}): {stderr}");
            }
            assert!(
                Instant::now() < deadline,
                "holder {tag} did not lock the file in time"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
        Self {
            child,
            pid,
            release,
            expired,
        }
    }

    fn pid(&self) -> u32 {
        self.pid
    }

    fn release(&self) {
        let _ = fs::write(&self.release, "go");
    }

    /// Whether the test has released the holder.
    fn was_released(&self) -> bool {
        self.release.exists()
    }

    fn release_when_released(&self) -> thread::JoinHandle<()> {
        let release = self.release.clone();
        thread::spawn(move || {
            thread::sleep(Duration::from_millis(1500));
            let _ = fs::write(release, "go");
        })
    }

    /// Whether the process ended within `within`.
    fn ended_within(&mut self, within: Duration) -> bool {
        let deadline = Instant::now() + within;
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return true,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                _ => return false,
            }
        }
    }

    /// Whether the holder ended because its own time limit passed instead of
    /// being released or closed by Restart Manager.
    fn expired_naturally(&self) -> bool {
        self.expired.exists()
    }
}

#[test]
fn xml_escape_keeps_attribute_values_well_formed() {
    assert_eq!(
        xml_escape(r#"C:\Temp\a & b <c> "d" 'e'\app.txt"#),
        r"C:\Temp\a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos;\app.txt"
    );
    assert_eq!(xml_escape(r"C:\plain\path"), r"C:\plain\path");
}

#[test]
fn installer_exit_code_reads_the_client_result_only() {
    let success = "MSI (s) (60:2C) [18:01:53:801]: MainEngineThread is returning 0\r\n\
                   MSI (c) (74:18) [18:01:53:809]: MainEngineThread is returning 0\r\n\
                   === Verbose logging stopped: 12/27/2026  18:01:53 ===\r\n";
    assert_eq!(installer_exit_code(success), Some(0));
    let restart = "MSI (c) (74:18) [18:01:53:809]: MainEngineThread is returning 3010\r\n";
    assert_eq!(installer_exit_code(restart), Some(3010));
    let failed = "MSI (s) (60:2C) [18:01:53:801]: MainEngineThread is returning 1603\r\n\
                  MSI (c) (74:18) [18:01:53:809]: MainEngineThread is returning 1603\r\n\
                  === Verbose logging stopped: 12/27/2026  18:01:53 ===\r\n";
    assert_eq!(installer_exit_code(failed), Some(1603));
    // A server line alone, or no result at all, is not the client's result.
    assert_eq!(
        installer_exit_code("MSI (s) (60:2C) [18:01:53:801]: MainEngineThread is returning 0\r\n"),
        None
    );
    assert_eq!(
        installer_exit_code("=== Verbose logging stopped: now ===\r\n"),
        None
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn updates_quietly_and_the_next_launch_reports_it_installed() {
    if !enabled() {
        eprintln!("skipping: set TEST_WINDOWS_MSI=1 to run against the real Windows Installer");
        return;
    }
    let _serial = lock_serial().await;
    assert_without_administrator();
    require_wix();
    let work = tempfile::Builder::new()
        .prefix("shipmap msi quiet ")
        .tempdir()
        .expect("tempdir");
    let product = &UPGRADE;
    let _cleanup = ProductGuard::clean(product);

    let first = build_msi(work.path(), product, "1.0.0", false);
    let second = build_msi(work.path(), product, "2.0.0", false);
    let adapter = msiexec_adapter(work.path(), MsiUi::Quiet);
    let artifact_v1 = verified(work.path(), &first, "1.0.0").await;
    install_through(&adapter, &artifact_v1, product, "1.0.0");
    assert_installed(product, "1.0.0");

    // The installed 1.0.0 updates itself to the 2.0.0 package of the server.
    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_api(
        &server,
        offer_body(&key, &server.uri(), "2.0.0", &second),
        &second,
    )
    .await;
    let uri = server.uri();
    // The state directory has spaces and non-ASCII letters.
    let state = work.path().join("state с пробелами");
    fs::create_dir_all(&state).expect("state dir");
    let adapter_for_install = adapter.clone();
    let attempt = tokio::task::spawn_blocking(move || {
        let (client, report) =
            ShipmapClient::initialize(config(&uri, &key, &state, Version::new(1, 0, 0)))
                .expect("init");
        assert_eq!(report, LaunchReport::NoPendingUpdate);
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let artifact = client.download(&offer, &state).expect("download");
        assert_eq!(
            fs::read(artifact.path()).expect("artifact"),
            second,
            "the downloaded package is the one served"
        );
        let attempt = client.begin_install(&artifact).expect("attempt recorded");
        let (_used, log) = install_through(&adapter_for_install, &artifact, product, "2.0.0");
        assert!(log.contains(product.name), "the log names the product");
        drop(client);

        // The application starts again as 2.0.0.
        let (client, report) =
            ShipmapClient::initialize(config(&uri, &key, &state, Version::new(2, 0, 0)))
                .expect("init");
        assert_eq!(
            report,
            LaunchReport::UpdateSucceeded {
                attempt_id: attempt.clone(),
                version: "2.0.0".into()
            }
        );
        // The install and the confirmation are queued now.
        assert_eq!(client.flush_reports().expect("flush"), 4);
        assert_eq!(client.queued_reports(), 0);
        attempt
    })
    .await
    .expect("blocking sdk work");

    assert_installed(product, "2.0.0");

    let states = reported_states(&server).await;
    assert_eq!(
        states
            .iter()
            .map(|(_, state, _)| state.as_str())
            .collect::<Vec<_>>(),
        [
            "update.download.started",
            "update.download.completed",
            "update.install.started",
            "update.install.succeeded"
        ],
        "{states:?}"
    );
    assert!(states.iter().all(|(id, _, _)| *id == attempt));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn updates_with_the_progress_bar_and_paths_with_spaces_and_non_ascii() {
    if !enabled() {
        eprintln!("skipping: set TEST_WINDOWS_MSI=1 to run against the real Windows Installer");
        return;
    }
    let _serial = lock_serial().await;
    assert_without_administrator();
    require_wix();
    let work = tempfile::Builder::new()
        .prefix("shipmap msi passive ")
        .tempdir()
        .expect("tempdir");
    let product = &PASSIVE;
    let _cleanup = ProductGuard::clean(product);

    let first = build_msi(work.path(), product, "1.0.0", false);
    let second = build_msi(work.path(), product, "2.0.0", false);
    let first_artifact = verified(work.path(), &first, "1.0.0").await;
    let second_artifact = verified(work.path(), &second, "2.0.0").await;
    let adapter = msiexec_adapter(work.path(), MsiUi::Passive);

    install_through(&adapter, &first_artifact, product, "1.0.0");
    assert_installed(product, "1.0.0");
    let (used, log) = install_through(&adapter, &second_artifact, product, "2.0.0");
    assert_installed(product, "2.0.0");
    assert!(log.contains(LOG_END), "the verbose log ended");

    let install_path = product.install_dir().to_string_lossy().into_owned();
    assert!(product.install_dir().is_dir());
    assert!(
        install_path.contains(' ') && install_path.contains('Ä'),
        "the install path has spaces and non-ASCII letters: {install_path}"
    );
    let used_log = used.log_path.to_string_lossy().into_owned();
    assert!(
        used_log.contains(' ') && used_log.contains('ё'),
        "the log path of the installation has spaces and non-ASCII letters: {used_log}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failed_install_keeps_the_old_version_whole_and_reports_it_failed() {
    if !enabled() {
        eprintln!("skipping: set TEST_WINDOWS_MSI=1 to run against the real Windows Installer");
        return;
    }
    let _serial = lock_serial().await;
    assert_without_administrator();
    require_wix();
    let work = tempfile::Builder::new()
        .prefix("shipmap msi failed ")
        .tempdir()
        .expect("tempdir");
    let product = &FAILED;
    let _cleanup = ProductGuard::clean(product);

    let first = build_msi(work.path(), product, "1.0.0", false);
    let failing = build_msi(work.path(), product, "2.0.0", true);
    let adapter = msiexec_adapter(work.path(), MsiUi::Quiet);
    let artifact_v1 = verified(work.path(), &first, "1.0.0").await;
    install_through(&adapter, &artifact_v1, product, "1.0.0");
    assert_installed(product, "1.0.0");

    let server = MockServer::start().await;
    let key = SigningKey::from_bytes(&[7; 32]);
    mock_api(
        &server,
        offer_body(&key, &server.uri(), "2.0.0", &failing),
        &failing,
    )
    .await;
    let uri = server.uri();
    let state = work.path().join("state");
    fs::create_dir_all(&state).expect("state dir");
    let adapter_for_install = adapter.clone();
    let state_for_install = state.clone();
    let attempt = tokio::task::spawn_blocking(move || {
        let (client, _) = ShipmapClient::initialize(config(
            &uri,
            &key,
            &state_for_install,
            Version::new(1, 0, 0),
        ))
        .expect("init");
        let UpdateCheck::Available(offer) = client.check_for_update().expect("check") else {
            panic!("expected an offer");
        };
        let artifact = client
            .download(&offer, &state_for_install)
            .expect("download");
        let attempt = client.begin_install(&artifact).expect("attempt recorded");
        let fresh = adapter_with_fresh_log(&adapter_for_install);
        fresh
            .install(&artifact)
            .expect("the adapter starts msiexec");
        // The new files appear first, the failing action runs, and then
        // Windows Installer rolls everything back.
        wait_until("the failing version wrote its files", || {
            fs::read_to_string(product.install_dir().join("app.txt"))
                .ok()
                .as_deref()
                == Some("version 2.0.0")
        });
        let log = wait_for_log_end(&fresh);
        assert_eq!(
            installer_exit_code(&log),
            Some(1603),
            "the failed upgrade ends with error 1603"
        );
        wait_until_installed(product, "1.0.0");
        drop(client);

        // Still 1.0.0: its next launch reports the attempt as failed.
        let (client, report) = ShipmapClient::initialize(config(
            &uri,
            &key,
            &state_for_install,
            Version::new(1, 0, 0),
        ))
        .expect("init");
        assert_eq!(
            report,
            LaunchReport::UpdateFailed {
                attempt_id: attempt.clone(),
                target_version: "2.0.0".into()
            }
        );
        assert_eq!(client.flush_reports().expect("flush"), 4);
        attempt
    })
    .await
    .expect("blocking sdk work");

    // Windows Installer rolled the failed upgrade back completely.
    assert_installed(product, "1.0.0");
    let states = reported_states(&server).await;
    assert_eq!(
        states
            .iter()
            .map(|(_, state, _)| state.as_str())
            .collect::<Vec<_>>(),
        [
            "update.download.started",
            "update.download.completed",
            "update.install.started",
            "update.install.failed"
        ],
        "{states:?}"
    );
    assert_eq!(states[3].2, "not_installed");
    assert!(states.iter().all(|(id, _, _)| *id == attempt));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_program_kept_open_during_the_update_never_causes_a_reboot_or_mixed_files() {
    if !enabled() {
        eprintln!("skipping: set TEST_WINDOWS_MSI=1 to run against the real Windows Installer");
        return;
    }
    let _serial = lock_serial().await;
    assert_without_administrator();
    require_wix();
    let work = tempfile::Builder::new()
        .prefix("shipmap msi busy ")
        .tempdir()
        .expect("tempdir");

    for (product, ui) in [(&BUSY, MsiUi::Quiet), (&BUSY_PASSIVE, MsiUi::Passive)] {
        let _cleanup = ProductGuard::clean(product);
        let first = build_msi(work.path(), product, "1.0.0", false);
        let second = build_msi(work.path(), product, "2.0.0", false);
        let adapter = msiexec_adapter(work.path(), ui);
        let artifact_v1 = verified(work.path(), &first, "1.0.0").await;
        let artifact_v2 = verified(work.path(), &second, "2.0.0").await;
        install_through(&adapter, &artifact_v1, product, "1.0.0");
        assert_installed(product, "1.0.0");

        // A program keeps a file of the installed version open throughout;
        // its own limit (120 s) lies far beyond what the update may take,
        // and reaching that limit is recorded so the test cannot mistake it
        // for Restart Manager closing the program.
        let mut holder = Holder::start(
            work.path(),
            "busy",
            &product.install_dir().join("app.txt"),
            120,
        );
        assert!(
            !holder.ended_within(Duration::ZERO),
            "the holder runs while the update starts"
        );

        install_through(&adapter, &artifact_v2, product, "2.0.0");

        assert_installed(product, "2.0.0");
        assert!(
            holder.ended_within(Duration::from_secs(10)),
            "the program holding the file was not closed by Restart Manager ({ui:?})"
        );
        assert!(
            !holder.expired_naturally(),
            "the holder ended by its own 120 s limit, not by Restart Manager ({ui:?})"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn waits_for_given_processes_and_gives_up_without_starting_the_installer() {
    if !enabled() {
        eprintln!("skipping: set TEST_WINDOWS_MSI=1 to run against the real Windows Installer");
        return;
    }
    let _serial = lock_serial().await;
    assert_without_administrator();
    require_wix();
    let work = tempfile::Builder::new()
        .prefix("shipmap msi wait ")
        .tempdir()
        .expect("tempdir");
    let product = &WAIT;
    let _cleanup = ProductGuard::clean(product);

    let first = build_msi(work.path(), product, "1.0.0", false);
    let second = build_msi(work.path(), product, "2.0.0", false);
    let third = build_msi(work.path(), product, "3.0.0", false);
    let adapter = msiexec_adapter(work.path(), MsiUi::Quiet);
    let artifact_v1 = verified(work.path(), &first, "1.0.0").await;
    let artifact_v2 = verified(work.path(), &second, "2.0.0").await;
    let artifact_v3 = verified(work.path(), &third, "3.0.0").await;
    install_through(&adapter, &artifact_v1, product, "1.0.0");
    assert_installed(product, "1.0.0");

    // No process to wait for: starts at once.
    let quick = adapter_with_fresh_log(&adapter);
    quick
        .install_waiting_for(&artifact_v2, &[u32::MAX], Duration::from_secs(5))
        .expect("missing process does not hold anything up");
    let log = wait_for_log_end(&quick);
    assert_eq!(installer_exit_code(&log), Some(0));
    wait_until_installed(product, "2.0.0");
    assert_installed(product, "2.0.0");

    // Not itself: that would wait for a process that cannot exit yet.
    assert!(matches!(
        adapter.install_waiting_for(&artifact_v3, &[std::process::id()], Duration::from_secs(5)),
        Err(InstallError::WaitForOwnProcess(_))
    ));
    assert_installed(product, "2.0.0");

    // The helper is released after a moment; the installer starts only then.
    let mut short = Holder::start(
        work.path(),
        "short",
        &product.install_dir().join("app.txt"),
        120,
    );
    let releaser = short.release_when_released();
    let with_log = adapter_with_fresh_log(&adapter);
    with_log
        .install_waiting_for(&artifact_v3, &[short.pid()], Duration::from_secs(60))
        .expect("waits for the helper");
    assert!(
        short.was_released(),
        "the installer started before the helper was released"
    );
    assert!(
        short.ended_within(Duration::ZERO),
        "the installer started before the helper had exited"
    );
    assert_eq!(
        installer_exit_code(&wait_for_log_end(&with_log)),
        Some(0),
        "the installer ran after the helper exited"
    );
    wait_until_installed(product, "3.0.0");
    assert_installed(product, "3.0.0");
    releaser.join().expect("releaser thread");

    // A helper that is not released in time: the installer is not started.
    let long = Holder::start(
        work.path(),
        "long",
        &product.install_dir().join("app.txt"),
        120,
    );
    let untouched_log = work.path().join("logs тест").join("never started.log");
    let careful = WindowsMsiAdapter {
        ui: MsiUi::Quiet,
        log_path: untouched_log.clone(),
    };
    let result =
        careful.install_waiting_for(&artifact_v3, &[long.pid()], Duration::from_millis(600));
    assert!(
        matches!(
            &result,
            Err(InstallError::ProcessesRunning { pids, .. }) if pids == &[long.pid()]
        ),
        "{result:?}"
    );
    std::thread::sleep(Duration::from_millis(1500));
    assert!(
        !untouched_log.exists(),
        "msiexec wrote its log, so it was started"
    );
    assert_installed(product, "3.0.0");
    long.release();
    let mut long = long;
    assert!(long.ended_within(Duration::from_secs(10)));
}
