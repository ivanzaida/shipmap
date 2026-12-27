//! Waiting for processes to exit before the Windows installer starts.
//!
//! The workspace forbids `unsafe`, so process existence is read from
//! `tasklist.exe` in the system directory rather than from the Win32 API.
//! Every lookup runs within the time that is left; `timeout` is the deadline
//! for accepting that the processes are gone.

use crate::adapter::InstallError;
use std::time::{Duration, Instant};

/// How often the running processes are looked up while waiting.
const POLL_INTERVAL: Duration = Duration::from_millis(200);
/// How often a running lookup is checked for its result.
#[cfg(windows)]
const LOOKUP_STEP: Duration = Duration::from_millis(10);

/// Waits until none of `pids` is running, for at most `timeout`.
///
/// `timeout` is the deadline for accepting that the processes are gone: the
/// waiting, the process lookups (a lookup that runs too long is ended) and
/// filtering the result count against it, and ending a slow lookup can run
/// slightly past it. Artifact re-verification and starting the installer
/// follow and are not part of it. A zero timeout looks nothing up and reports
/// every listed process as running.
pub(crate) fn wait_for_exit(pids: &[u32], timeout: Duration) -> Result<(), InstallError> {
    if pids.is_empty() {
        return Ok(());
    }
    let started = Instant::now();
    // What is known to be running. Without a usable snapshot every listed
    // process counts as running, so a broken lookup ends in a timeout instead
    // of an installer started too early.
    let mut running: Vec<u32> = pids.to_vec();
    loop {
        let remaining = timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return Err(InstallError::ProcessesRunning {
                pids: running,
                timeout,
            });
        }
        if let Some(snapshot) = running_pids(remaining) {
            let known_running: Vec<u32> = pids
                .iter()
                .copied()
                .filter(|pid| snapshot.contains(pid))
                .collect();
            // A result, even an empty one, counts only when it is there in
            // time; a snapshot that arrives or is filtered after the timeout
            // cannot be a reason to start the installer.
            if started.elapsed() >= timeout {
                return Err(InstallError::ProcessesRunning {
                    pids: running,
                    timeout,
                });
            }
            running = known_running;
            if running.is_empty() {
                return Ok(());
            }
        }
        let left = timeout.saturating_sub(started.elapsed());
        if left.is_zero() {
            return Err(InstallError::ProcessesRunning {
                pids: running,
                timeout,
            });
        }
        std::thread::sleep(POLL_INTERVAL.min(left));
    }
}

/// The running process ids, read within `budget` from now. `None` when
/// `tasklist` does not finish in time or fails, when its output cannot be
/// read completely, or when it does not look like a process list of this
/// user (see [`parse_tasklist`]).
#[cfg(windows)]
fn running_pids(budget: Duration) -> Option<Vec<u32>> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let lookup_started = Instant::now();
    let mut child = Command::new(crate::adapter::system_tool("tasklist.exe"))
        .args(["/NH", "/FO", "CSV"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = match std::thread::Builder::new()
        .name("tasklist-reader".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes)
        }) {
        Ok(reader) => reader,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
    };
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let elapsed = lookup_started.elapsed();
                if elapsed >= budget {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(LOOKUP_STEP.min(budget - elapsed));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    // A read error leaves an incomplete list: refuse the whole snapshot.
    let bytes = reader.join().ok()?.ok()?;
    if !status?.success() || lookup_started.elapsed() >= budget {
        return None;
    }
    parse_tasklist(&String::from_utf8_lossy(&bytes), std::process::id())
}

/// Only called on Windows: the MSI adapter refuses other systems before it
/// waits.
#[cfg(not(windows))]
fn running_pids(_budget: Duration) -> Option<Vec<u32>> {
    Some(Vec::new())
}

/// Process ids from `tasklist /NH /FO CSV`: one quoted CSV line of five
/// fields per process, the second field being the id. A snapshot with a line
/// that does not look like that, or without this process itself in it, is
/// refused as a whole; so an error message in any language never passes for
/// an empty process list.
#[cfg(windows)]
fn parse_tasklist(text: &str, own_pid: u32) -> Option<Vec<u32>> {
    let mut pids = Vec::new();
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let fields: Vec<&str> = line.strip_prefix('"')?.split("\",\"").collect();
        if fields.len() != 5 || !fields[4].ends_with('"') {
            return None;
        }
        pids.push(fields[1].parse::<u32>().ok()?);
    }
    if pids.is_empty() || !pids.contains(&own_pid) {
        return None;
    }
    Some(pids)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[test]
    fn reads_process_ids_from_a_complete_tasklist_snapshot() {
        let text = "\"System Idle Process\",\"0\",\"Services\",\"0\",\"8 K\"\r\n\
                    \"notepad.exe\",\"4321\",\"Console\",\"1\",\"12 345 K\"\r\n\
                    \"shipmap.exe\",\"4322\",\"Console\",\"1\",\"9 000 K\"\r\n";
        assert_eq!(parse_tasklist(text, 4322), Some(vec![0, 4321, 4322]));
    }

    #[test]
    fn refuses_snapshots_with_odd_lines_or_without_this_process() {
        let good = "\"a.exe\",\"10\",\"Console\",\"1\",\"1 K\"\r\n\
                    \"shipmap.exe\",\"11\",\"Console\",\"1\",\"1 K\"\r\n";
        // Another process's list, an error message of any language, a broken
        // row and an empty answer are all refused.
        assert_eq!(parse_tasklist(good, 999), None);
        assert_eq!(
            parse_tasklist(
                "INFO: No tasks are running which match the criteria.\r\n",
                11
            ),
            None
        );
        assert_eq!(
            parse_tasklist(
                "\"a.exe\",\"10\",\"Console\",\"1\",\"1 K\"\r\nbroken line\r\n\"shipmap.exe\",\"11\",\"Console\",\"1\",\"1 K\"\r\n",
                11
            ),
            None
        );
        assert_eq!(
            parse_tasklist("\"a.exe\",\"ten\",\"Console\",\"1\",\"1 K\"\r\n", 10),
            None
        );
        assert_eq!(parse_tasklist("", 11), None);
    }

    fn sleeper(seconds: u8) -> std::process::Child {
        // ping on loopback is a portable sleeper that needs no input.
        Command::new(crate::adapter::system_tool("cmd.exe"))
            .args(["/C", "ping", "-n", &seconds.to_string(), "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("sleeper")
    }

    #[test]
    fn waits_until_a_process_exits_and_returns_at_once_for_a_gone_one() {
        let mut child = sleeper(3);
        let started = Instant::now();
        wait_for_exit(&[child.id()], Duration::from_secs(30)).expect("waited");
        assert!(started.elapsed() >= Duration::from_millis(500));
        let _ = child.wait();
        let started = Instant::now();
        wait_for_exit(&[child.id()], Duration::from_secs(10)).expect("already gone");
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn reports_processes_that_are_still_running_at_the_timeout() {
        let mut child = sleeper(30);
        let started = Instant::now();
        let result = wait_for_exit(&[child.id()], Duration::from_millis(500));
        assert!(
            matches!(
                result,
                Err(InstallError::ProcessesRunning { ref pids, .. }) if pids == &[child.id()]
            ),
            "{result:?}"
        );
        assert!(started.elapsed() >= Duration::from_millis(500));
        assert!(started.elapsed() < Duration::from_secs(10));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn a_zero_timeout_looks_nothing_up_and_bounds_a_short_one() {
        assert!(wait_for_exit(&[], Duration::ZERO).is_ok());
        let own = std::process::id();
        let result = wait_for_exit(&[own], Duration::ZERO);
        assert!(
            matches!(result, Err(InstallError::ProcessesRunning { ref pids, .. }) if pids == &[own]),
            "{result:?}"
        );
        // Even a process that is already gone cannot be shown to be gone
        // without time to look.
        let mut child = sleeper(2);
        let gone = child.id();
        let _ = child.kill();
        let _ = child.wait();
        assert!(matches!(
            wait_for_exit(&[gone], Duration::from_millis(1)),
            Err(InstallError::ProcessesRunning { .. })
        ));
    }
}
