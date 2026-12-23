# Shipmap Demo

A desktop app for trying everything Shipmap gives to desktop apps by hand, on
Windows and macOS. It uses the [Rust SDK](../../crates/shipmap-sdk) from this
repository and [lurq](https://crates.io/crates/lurq) for its window. It is an
example, not part of the product: it has its own Cargo workspace and lock file.
Its code is under the [MIT license](LICENSE), like the SDK: copy what you need.

## What it can try

| Page         | What                                                                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Update       | Check, download and install as separate steps, with every answer Shipmap can give: up to date, a rollout that has not reached this installation yet, an update, a recovery from a revoked release, no package for this system, an answer that was not trusted |
| Installation | The installation's ID, where its credential is kept, the update reports still to send, the signed head it last accepted, the update context for crash reports (ADR 0011), and starting over as a new installation, also with an enrollment token (ADR 0016)   |
| Options      | The channel, signed channel heads off, monitored or enforced (ADR 0021), update reports on or off (ADR 0006), the system's credential store or the state file (ADR 0017), background checks with backoff, a silent install, and the two drills below          |
| Log          | Every step, kept across the restart of an update                                                                                                                                                                                                              |

The drills are attacks and mistakes the updater has to refuse:

- **Damage the downloaded file** changes a byte after the download was
  verified. Install must fail with "artifact failed re-verification".
- **Trust a stranger's key** pins a key that signed nothing. A check must fail
  with "signed by a key that is not pinned".
- **Allow only 64 KiB** makes every package too large.

Not in the app: the cohort of a staged rollout, which needs a salt only the
server has, and the adapters for `pkg` and Linux packages.

## Build

The server, the application and the trusted keys are compiled in; the app never
takes them from the server. None of them is a secret.

| Setting                 | Value                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------- |
| `SHIPMAP_ENDPOINT`      | Your server, e.g. `https://updates.example.com`                                                   |
| `SHIPMAP_APP_ID`        | The application's ID, from its settings in the dashboard                                          |
| `SHIPMAP_PUBLIC_KEY`    | The public key of `shipmap key generate --out <file>`, registered in the application's settings   |
| `SHIPMAP_FRESHNESS_KEY` | Optional: the public key of a second key, registered with the purpose Freshness, for signed heads |

Make two versions, so that one can update to the other. On Windows (needs WiX:
`dotnet tool install --global wix --version 5.0.2`):

```powershell
./package/windows.ps1 -Version 0.2.0 -Endpoint https://updates.example.com -AppId <id> -PublicKey <key> -FreshnessKey <key>
./package/windows.ps1 -Version 0.3.0 -Endpoint https://updates.example.com -AppId <id> -PublicKey <key> -FreshnessKey <key>
```

On a Mac:

```bash
export SHIPMAP_ENDPOINT=https://updates.example.com SHIPMAP_APP_ID=<id>
export SHIPMAP_PUBLIC_KEY=<key> SHIPMAP_FRESHNESS_KEY=<key>
bash package/macos.sh 0.2.0
bash package/macos.sh 0.3.0
```

The packages land in `dist/`. The MSI installs for the current user, without an
administrator, into `%LOCALAPPDATA%\Programs\Shipmap Demo`. On a Mac, unpack
the zip and move the app to a folder you can write to, such as
`~/Applications`: the updater replaces the bundle where it is. The packages are
not signed with a certificate, so Windows and macOS warn about them when they
come from the internet; `CODESIGN_IDENTITY` signs the Mac bundle.

## Try an update

1. Install 0.2.0 and open it.
2. Publish 0.3.0 and roll it out, with a CI key in `SHIPMAP_API_KEY`:

   ```powershell
   shipmap release create --app <id> --version 0.3.0
   shipmap artifact upload --release <release id> --platform windows --arch x86_64 --type msi dist/shipmap-demo-0.3.0-x64.msi
   shipmap release publish --release <release id> --app <id> --version 0.3.0 --signing-key <file> --artifact windows/x86_64/msi=dist/shipmap-demo-0.3.0-x64.msi
   shipmap rollout start --channel <channel id> --release <release id> --percentage 10000
   ```

   A Mac package is `--platform macos --arch aarch64 --type zip`, and both can
   be in one release.

3. Press **Check for updates**, **Download**, then **Install and restart**. The
   app comes back as 0.3.0 and says "Updated to 0.3.0"; the release's page in
   the dashboard counts the update.

Its state, options, downloads and logs are in `%LOCALAPPDATA%\shipmap-demo`, or
`~/Library/Application Support/shipmap-demo` on a Mac. To run a second
installation beside the first, start the app with `SHIPMAP_DEMO_DATA_DIR` set to
another folder.
