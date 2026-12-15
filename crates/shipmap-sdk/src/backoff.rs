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

#[cfg(test)]
mod tests {
    use super::*;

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
