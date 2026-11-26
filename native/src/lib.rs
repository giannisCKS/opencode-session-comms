//! Live presence for OpenCode Session Comms as a native ABI 1.4 plugin.
//!
//! The plugin reports the loaded instance and its current session through the
//! host's authenticated fetch. It never reads credentials and registers no UI.

mod presence;
mod timer;

use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use opencode_plugin_abi::{Setup, export_plugin};

use presence::Presence;
use timer::Timer;

/// The host has no route-change callback. A short wake observes the route and
/// enforces the request timeout; heartbeats stay at 15 seconds.
const TICK_INTERVAL: Duration = Duration::from_millis(100);

fn setup(setup: &mut Setup) -> Result<(), String> {
    let state = Rc::new(RefCell::new(Presence::new()));
    let timer: Rc<RefCell<Option<Timer>>> = Rc::new(RefCell::new(None));

    if let Some(waker) = setup.waker() {
        *timer.borrow_mut() = Some(Timer::with_interval(TICK_INTERVAL, move || waker.wake()));
    }

    setup.on_reply({
        let state = state.clone();
        move |host, request_id, result| {
            if let Ok(mut state) = state.try_borrow_mut() {
                state.on_reply(host, request_id, result, Instant::now());
            }
        }
    });

    setup.on_wake({
        let state = state.clone();
        move |host| {
            if let Ok(mut state) = state.try_borrow_mut() {
                state.tick(host, Instant::now());
            }
        }
    });

    setup.on_dispose({
        let state = state.clone();
        let timer = timer.clone();
        move |host| {
            if let Ok(mut state) = state.try_borrow_mut() {
                state.dispose(host, Instant::now());
            }
            if let Ok(mut timer) = timer.try_borrow_mut()
                && let Some(mut timer) = timer.take()
            {
                timer.stop();
            }
        }
    });

    state.borrow_mut().tick(setup.host(), Instant::now());
    Ok(())
}

export_plugin!("opencode-session-comms-presence", setup);
