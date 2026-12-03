use crate::error::{AppError, Result};
use chrono::{NaiveDateTime, Utc};
use std::{
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::Duration,
};
use tokio::{
    sync::{Mutex, MutexGuard, Notify},
    time::{sleep_until, Instant},
};

pub const MAX_RETRIES: u32 = 3;
const MIN_INTERVAL: Duration = Duration::from_millis(250);
const MIN_RETRY_DELAY: Duration = Duration::from_secs(1);
const MAX_RETRY_DELAY: Duration = Duration::from_secs(60);
const HIT_THRESHOLD: usize = 3;

pub struct RateLimiter {
    next_request: Mutex<Instant>,
    pub rate_limit_hits: AtomicUsize,
    pub cancel_flag: AtomicBool,
    wake_cancelled: Notify,
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self {
            next_request: Mutex::new(Instant::now()),
            rate_limit_hits: AtomicUsize::new(0),
            cancel_flag: AtomicBool::new(false),
            wake_cancelled: Notify::new(),
        }
    }
}

impl RateLimiter {
    pub fn cancel(&self) {
        self.cancel_flag.store(true, Ordering::Relaxed);
        self.wake_cancelled.notify_waiters();
    }

    pub fn reset_cancel(&self) {
        self.cancel_flag.store(false, Ordering::Relaxed);
    }

    pub fn reset_hits(&self) {
        self.rate_limit_hits.store(0, Ordering::Relaxed);
    }

    pub fn check(&self, batch: bool) -> Result<()> {
        if batch {
            if self.cancel_flag.load(Ordering::Relaxed) {
                return Err(AppError::Cancelled);
            }
            if self.rate_limit_hits.load(Ordering::Relaxed) >= HIT_THRESHOLD {
                return Err(AppError::PausedRateLimit);
            }
        }
        Ok(())
    }

    pub async fn acquire(&self, batch: bool) -> Result<MutexGuard<'_, Instant>> {
        let cancelled = self.wake_cancelled.notified();
        tokio::pin!(cancelled);
        cancelled.as_mut().enable();
        self.check(batch)?;
        let slot = async {
            let mut next = self.next_request.lock().await;
            self.check(batch)?;
            sleep_until(*next).await;
            self.check(batch)?;
            *next = Instant::now() + MIN_INTERVAL;
            Ok(next)
        };
        tokio::select! {
            result = slot => result,
            _ = &mut cancelled, if batch => Err(AppError::Cancelled),
        }
    }

    pub fn register_429(&self, batch: bool) -> Result<()> {
        self.rate_limit_hits.fetch_add(1, Ordering::Relaxed);
        self.check(batch)
    }
}

pub fn retry_delay(retry_after: Option<&str>, attempt: u32) -> Duration {
    if let Some(value) = retry_after.map(str::trim) {
        if let Ok(seconds) = value.parse::<u64>() {
            return Duration::from_secs(seconds).clamp(MIN_RETRY_DELAY, MAX_RETRY_DELAY);
        }
        if let Ok(date) = NaiveDateTime::parse_from_str(value, "%a, %d %b %Y %H:%M:%S GMT") {
            let delta = (date.and_utc() - Utc::now()).to_std().unwrap_or_default();
            return delta.clamp(MIN_RETRY_DELAY, MAX_RETRY_DELAY);
        }
    }
    Duration::from_secs(1 << attempt.min(MAX_RETRIES)).clamp(MIN_RETRY_DELAY, MAX_RETRY_DELAY)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cooldown_circuit_breaker_cancel_and_manual_queries() {
        assert_eq!(
            (0..4)
                .map(|n| retry_delay(None, n).as_secs())
                .collect::<Vec<_>>(),
            [1, 2, 4, 8]
        );
        assert_eq!(retry_delay(Some("0"), 0).as_secs(), 1);
        assert_eq!(retry_delay(Some("13"), 2).as_secs(), 13);
        assert_eq!(retry_delay(Some("3600"), 0).as_secs(), 60);
        assert_eq!(
            retry_delay(Some("Wed, 01 Jan 2020 00:00:00 GMT"), 1),
            Duration::from_secs(1)
        );
        let limiter = RateLimiter::default();
        let first_slot = limiter.acquire(true).await.unwrap();
        assert!(*first_slot > Instant::now());
        drop(first_slot);
        assert!(limiter.register_429(true).is_ok());
        assert!(limiter.register_429(true).is_ok());
        assert!(matches!(
            limiter.register_429(true),
            Err(AppError::PausedRateLimit)
        ));
        assert!(matches!(
            limiter.check(true),
            Err(AppError::PausedRateLimit)
        ));
        assert!(limiter.check(false).is_ok());
        limiter.reset_hits();
        assert!(limiter.check(true).is_ok());
        let wait = limiter.acquire(true);
        tokio::pin!(wait);
        assert!(futures_util::poll!(&mut wait).is_pending());
        limiter.cancel();
        assert!(matches!(wait.await, Err(AppError::Cancelled)));
        limiter.reset_cancel();
        assert!(limiter.check(true).is_ok());
    }
}
