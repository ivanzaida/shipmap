# shipmap-updater

What [`shipmap-sdk`](https://crates.io/crates/shipmap-sdk) is built on: the
signed manifest and channel head formats of
[Shipmap](https://github.com/ivanzaida/shipmap), verified downloads, and the
installer adapters for Windows, macOS and Linux.

Apps use `shipmap-sdk`, which re-exports the types they need. The two are
released together, and each version of the SDK takes exactly its own version of
this crate.

## Windows MSI packages

`WindowsMsiAdapter` updates an application with an MSI package: it re-verifies
the file, then starts `%SystemRoot%\System32\msiexec.exe /i <file>
/passive|/quiet /norestart REBOOT=ReallySuppress /l*v <log>` and returns. A
package that works with this has to be built for it:

- **Per-user scope**, `Scope="perUser"`: then neither the first install nor an
  update needs an administrator. A per-machine package makes `msiexec` show a
  UAC prompt, which `/quiet` and `/passive` cannot ask for.
- **One `UpgradeCode`** for the whole life of the application, a higher product
  version in every package, and `<MajorUpgrade>` with
  `Schedule="afterInstallExecute"`. With the default schedule
  (`afterInstallValidate`) Windows Installer removes the old version before
  the new installation's transaction starts; if the new installation then
  fails, the old version is gone and nothing is rolled back. With
  `afterInstallExecute` a failed upgrade restored the old files, the old
  registry values and the single entry under installed apps in the test
  package. The usual WiX component rules still apply: component GUIDs stay
  the same between versions, and files a later version drops belong to
  components of their own, so that removing the old product removes them.
- **Start the new version afterwards, also with `/quiet`.** The application
  closes itself so the installer can replace its files; a custom action after
  `InstallFinalize` (as in
  [`examples/demo-app/package/windows.wxs`](../../examples/demo-app/package/windows.wxs))
  opens the new version again, and must do so when the user chose the silent
  install as well. Otherwise a quiet update leaves the user with nothing
  running.
- **One package per version and target**, with the release version as its
  `Version`: the SDK compares the running version with the offer and reports
  the attempt on the next launch.

[`examples/demo-app/package/windows.wxs`](../../examples/demo-app/package/windows.wxs)
is a complete example.

### While the update runs

- The application exits right after `WindowsMsiAdapter::install` returns.
  In testing, ordinary programs that held a file the package replaces —
  including a windowed program that refused to shut down — were closed by
  Windows Installer's Restart Manager, with `/quiet` as well as `/passive`,
  and the update then finished with only the new files. `/norestart` and
  `REBOOT=ReallySuppress` keep the installer from restarting Windows. Restart
  Manager can still fail to close a holder, for example a service or a
  process in another session; Windows Installer then falls back to its own
  handling, which can mean files are replaced at the next restart (exit code
  3010, a pending file rename). The adapter starts `msiexec` detached and
  never sees that exit code: stop every process known to hold the files
  before installing (or wait for it with `install_waiting_for`), and keep
  services and other holders that cannot be stopped out of the files a
  package replaces.
- Background processes of the application can be waited for:
  `WindowsMsiAdapter::install_waiting_for(&artifact, &[pid, …], timeout)`
  — the host stops them (or asks them to stop) and passes their process ids;
  the adapter starts `msiexec` only after all of them have exited. `timeout`
  is the deadline for accepting that they are gone: the waiting and the
  process lookups count against it (a lookup that runs too long is ended),
  and artifact re-verification and starting the installer follow it. If one
  is still running after the timeout, nothing is installed and the call
  returns
  `InstallError::ProcessesRunning`; the next launch reports the attempt as
  failed. The calling process must not be in the list (it exits after the
  call returns).
- `MsiUi::Passive` shows only a progress bar and no Cancel button;
  `MsiUi::Quiet` shows nothing. A package that fails makes Windows Installer
  roll the transaction back; in the test packages the previous version's
  files, registry values and installed-apps entry stayed in place (error
  1603). A cancelled install (error 1602, which these UI levels offer no way
  to trigger) takes the same rollback path and was not exercised.

### When the new version does not start

Windows Installer rolls back an installation that fails, but not a version
that installs and then crashes at its start. Shipmap does not watch the first
launch and never offers an older version; this stays the application's job:
confirm the first start in the application (for example a delayed "healthy"
marker and a recovery path of its own), or react with the rollout health gates
and revocation on the server side and publish a fixed release. The decision is
recorded in ADR 0010.

## License

MIT. It covers this crate and `shipmap-sdk`, not the rest of the Shipmap
repository.
