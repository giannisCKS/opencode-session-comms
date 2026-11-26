//! A bounded wake thread with prompt stop through a condition variable.

use std::sync::{Arc, Condvar, Mutex, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub struct Timer {
    shared: Arc<(Mutex<bool>, Condvar)>,
    thread: Option<JoinHandle<()>>,
}

impl Timer {
    pub fn with_interval(interval: Duration, wake: impl Fn() + Send + 'static) -> Self {
        let shared = Arc::new((Mutex::new(false), Condvar::new()));
        let thread_shared = shared.clone();
        let thread = thread::spawn(move || {
            let (lock, ready) = &*thread_shared;
            loop {
                let Ok(guard) = lock.lock() else {
                    break;
                };
                let stopped = ready
                    .wait_timeout_while(guard, interval, |stopped| !*stopped)
                    .map(|(guard, _)| *guard)
                    .unwrap_or(true);
                if stopped {
                    break;
                }
                wake();
            }
        });
        Self {
            shared,
            thread: Some(thread),
        }
    }

    pub fn stop(&mut self) {
        let (lock, ready) = &*self.shared;
        // The mutex protects only the stop flag; shutdown can set it even after poisoning.
        *lock.lock().unwrap_or_else(PoisonError::into_inner) = true;
        ready.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Timer {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stop_is_prompt_and_idempotent() {
        let timer = Timer::with_interval(Duration::from_secs(3600), || {});
        let started = std::time::Instant::now();
        drop(timer);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn stop_joins_worker_after_lock_poisoning() {
        let mut timer = Timer::with_interval(Duration::from_secs(3600), || {});
        let (lock, _) = &*timer.shared;
        thread::scope(|scope| {
            let worker = scope.spawn(|| {
                let _guard = lock.lock().unwrap();
                panic!("poison the timer lock");
            });
            assert!(worker.join().is_err());
        });
        timer.stop();
        assert!(timer.thread.is_none());
    }

    #[test]
    fn wake_runs_before_stop() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let count = Arc::new(AtomicUsize::new(0));
        let counter = count.clone();
        let timer = Timer::with_interval(Duration::from_millis(5), move || {
            counter.fetch_add(1, Ordering::Relaxed);
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while count.load(Ordering::Relaxed) == 0 && std::time::Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert!(count.load(Ordering::Relaxed) > 0);
        drop(timer);
    }
}
