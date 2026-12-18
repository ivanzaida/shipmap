//! Polling schedule with exponential backoff and jitter, so a fleet of
//! clients never synchronizes its update checks.

use std::time::Duration;

/// Delay before the next check: `base * 2^failures`, capped at `max`, then
/// jittered uniformly into `[delay / 2, delay]`.
pub fn next_poll_delay(base: Duration, max: Duration, consecutive_failures: u32) -> Duration {
    let factor = 1_u32
        .checked_shl(consecutive_failures.min(16))
        .unwrap_or(u32::MAX);
    let delay = base.saturating_mul(factor).min(max);
    let mut random = [0_u8; 4];
    let fraction = if getrandom::getrandom(&mut random).is_ok() {
        f64::from(u32::from_le_bytes(random)) / f64::from(u32::MAX)
    } else {
        1.0
    };
    let half = delay / 2;
    half + half.mul_f64(fraction)
}

/// Longest a refused registration is ever deferred; a stored retry time
/// further away (e.g. after a clock change) is ignored.
pub const MAX_REGISTRATION_DEFERRAL: Duration = Duration::from_secs(30 * 60 * 60);

/// Delay after the server refused a registration with 429 (ADR 0016): the
/// server's `Retry-After` (clamped to one minute .. one day) plus up to 25 %
/// jitter so refused clients do not return together when the window resets,
/// or exponential backoff from 5 minutes to 6 hours without it.
pub fn registration_retry_delay(retry_after: Option<Duration>, refusals: u32) -> Duration {
    match retry_after {
        Some(server) => {
            let base = server.clamp(Duration::from_secs(60), Duration::from_secs(86_400));
            base + base.mul_f64(random_fraction() / 4.0)
        }
        None => next_poll_delay(
            Duration::from_secs(300),
            Duration::from_secs(6 * 60 * 60),
            refusals.saturating_sub(1),
        ),
    }
}

fn random_fraction() -> f64 {
    let mut random = [0_u8; 4];
    if getrandom::getrandom(&mut random).is_ok() {
        f64::from(u32::from_le_bytes(random)) / f64::from(u32::MAX)
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registration_delay_honors_retry_after_with_bounded_jitter() {
        for _ in 0..50 {
            let delay = registration_retry_delay(Some(Duration::from_secs(600)), 1);
            assert!(delay >= Duration::from_secs(600), "{delay:?}");
            assert!(delay <= Duration::from_secs(750), "{delay:?}");
        }
        // Clamped both ways, and never beyond the deferral cap.
        assert!(registration_retry_delay(Some(Duration::ZERO), 1) >= Duration::from_secs(60));
        let longest = registration_retry_delay(Some(Duration::from_secs(10 * 86_400)), 1);
        assert!(longest <= MAX_REGISTRATION_DEFERRAL, "{longest:?}");
    }

    #[test]
    fn registration_delay_backs_off_without_retry_after() {
        let first = registration_retry_delay(None, 1);
        assert!(first >= Duration::from_secs(150) && first <= Duration::from_secs(300));
        let later = registration_retry_delay(None, 30);
        assert!(later <= Duration::from_secs(6 * 60 * 60));
        assert!(later >= Duration::from_secs(3 * 60 * 60));
    }

    #[test]
    fn grows_exponentially_stays_capped_and_jitters_into_the_upper_half() {
        let base = Duration::from_secs(60);
        let max = Duration::from_secs(3600);
        for failures in 0..40 {
            let ceiling = base.saturating_mul(1 << failures.min(16)).min(max);
            let delay = next_poll_delay(base, max, failures);
            assert!(
                delay <= ceiling && delay >= ceiling / 2,
                "{failures}: {delay:?}"
            );
        }
    }
}
