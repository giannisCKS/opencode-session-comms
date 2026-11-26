//! One in-flight presence request at a time, with heartbeat, route refresh, and
//! bounded retry. The server owns the lease and admits the session.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use opencode_plugin_abi::{Fetch, Host, RequestId, Route};
use serde::Deserialize;
use serde_json::{Map, Value};

pub const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
pub const RETRY_BASE: Duration = Duration::from_secs(1);
pub const RETRY_MAX: Duration = Duration::from_secs(10);

const REGISTER_PATH: &str = "/api/rpc/opencode.session-comms/register";
const HEARTBEAT_PATH: &str = "/api/rpc/opencode.session-comms/heartbeat";
const UNREGISTER_PATH: &str = "/api/rpc/opencode.session-comms/unregister";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Method {
    Register,
    Heartbeat,
    Unregister,
}

impl Method {
    fn path(self) -> &'static str {
        match self {
            Self::Register => REGISTER_PATH,
            Self::Heartbeat => HEARTBEAT_PATH,
            Self::Unregister => UNREGISTER_PATH,
        }
    }
}

struct Pending {
    id: RequestId,
    method: Method,
    started: Instant,
}

#[derive(Deserialize)]
struct Envelope {
    output: Output,
}

#[derive(Deserialize)]
struct Output {
    #[serde(rename = "instanceID")]
    instance_id: String,
    #[serde(rename = "sessionID")]
    session_id: Option<String>,
}

/// The presence scheduler. It lives on the host UI thread and never touches
/// credentials; the host sends the authenticated request to the same server.
pub struct Presence {
    instance_id: String,
    registered: bool,
    session: Option<String>,
    pending: Option<Pending>,
    retry_at: Option<Instant>,
    retry_delay: Duration,
    next_heartbeat: Instant,
    disposed: bool,
}

impl Presence {
    pub fn new() -> Self {
        Self {
            instance_id: new_instance_id(),
            registered: false,
            session: None,
            pending: None,
            retry_at: None,
            retry_delay: RETRY_BASE,
            next_heartbeat: Instant::now(),
            disposed: false,
        }
    }

    #[cfg(test)]
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// Registers, refreshes a changed route, or sends a due heartbeat. A request
    /// that outlives the timeout is forgotten; its late reply then has no match.
    pub fn tick(&mut self, host: &dyn Host, now: Instant) {
        if self.disposed {
            return;
        }
        if let Some(pending) = &self.pending {
            if now.duration_since(pending.started) < REQUEST_TIMEOUT {
                return;
            }
            self.pending = None;
            self.failed(now);
        }
        let desired = route_session(&host.route());
        if !self.registered || desired != self.session {
            if self.retry_ready(now) {
                self.send(Method::Register, desired, host, now);
            }
            return;
        }
        if now >= self.next_heartbeat && self.retry_ready(now) {
            self.send(Method::Heartbeat, desired, host, now);
        }
    }

    pub fn on_reply(
        &mut self,
        _host: &dyn Host,
        request_id: RequestId,
        result: Result<Value, String>,
        now: Instant,
    ) {
        if self.disposed {
            return;
        }
        let Some(pending) = self.pending.take() else {
            return;
        };
        if pending.id != request_id {
            self.pending = Some(pending);
            return;
        }
        match result {
            Ok(value) => match parse_output(value, &self.instance_id) {
                Ok(session) => {
                    self.retry_at = None;
                    self.retry_delay = RETRY_BASE;
                    self.next_heartbeat = now + HEARTBEAT_INTERVAL;
                    if pending.method == Method::Unregister {
                        self.registered = false;
                        self.session = None;
                    } else {
                        self.registered = true;
                        self.session = session;
                    }
                }
                Err(_) => self.failed(now),
            },
            Err(_) => self.failed(now),
        }
    }

    /// Best effort: the host may drop the reply once disposal starts.
    pub fn dispose(&mut self, host: &dyn Host, _now: Instant) {
        if self.disposed {
            return;
        }
        self.disposed = true;
        let should_unregister = self.registered || self.pending.is_some();
        self.pending = None;
        if should_unregister {
            let _ = host.fetch(request(Method::Unregister, &self.instance_id, None));
        }
    }

    fn send(&mut self, method: Method, session: Option<String>, host: &dyn Host, now: Instant) {
        let id = host.fetch(request(method, &self.instance_id, session.as_deref()));
        self.pending = Some(Pending {
            id,
            method,
            started: now,
        });
        self.retry_at = None;
        self.next_heartbeat = now + HEARTBEAT_INTERVAL;
    }

    fn retry_ready(&self, now: Instant) -> bool {
        self.retry_at.is_none_or(|at| now >= at)
    }

    fn failed(&mut self, now: Instant) {
        self.retry_at = Some(now + self.retry_delay);
        self.retry_delay = self.retry_delay.saturating_mul(2).min(RETRY_MAX);
        self.next_heartbeat = now;
    }
}

fn route_session(route: &Route) -> Option<String> {
    match route {
        Route::Session { id } => Some(id.clone()),
        Route::Home | Route::Plugin { .. } => None,
    }
}

fn request(method: Method, instance_id: &str, session: Option<&str>) -> Fetch {
    let mut input = Map::new();
    input.insert(
        "instanceID".to_owned(),
        Value::String(instance_id.to_owned()),
    );
    if let Some(session) = session {
        input.insert("sessionID".to_owned(), Value::String(session.to_owned()));
    }
    Fetch {
        method: "POST".to_owned(),
        path: method.path().to_owned(),
        query: Vec::new(),
        body: Some(serde_json::json!({ "input": Value::Object(input) })),
    }
}

fn parse_output(value: Value, instance_id: &str) -> Result<Option<String>, String> {
    let envelope: Envelope = serde_json::from_value(value)
        .map_err(|error| format!("invalid presence response: {error}"))?;
    if envelope.output.instance_id != instance_id {
        return Err("presence response has another instanceID".to_owned());
    }
    Ok(envelope.output.session_id)
}

fn new_instance_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|age| age.as_nanos() as u64)
        .unwrap_or_default()
        & 0x0000_ffff_ffff_ffff;
    let count = COUNTER.fetch_add(1, Ordering::Relaxed) as u32;
    format!(
        "session-comms-native-{}-{nanos:012x}-{count:08x}",
        std::process::id()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use opencode_plugin_abi::{Attention, Dialog, Family, Info, Read, RequestId, Rgba, ThemeMode};
    use serde_json::json;
    use std::cell::{Cell, RefCell};

    struct FakeHost {
        route: RefCell<Route>,
        fetches: RefCell<Vec<Fetch>>,
        next: Cell<u64>,
    }

    impl FakeHost {
        fn new(route: Route) -> Self {
            Self {
                route: RefCell::new(route),
                fetches: RefCell::new(Vec::new()),
                next: Cell::new(0),
            }
        }

        fn fetch_count(&self) -> usize {
            self.fetches.borrow().len()
        }

        fn last(&self) -> Fetch {
            self.fetches.borrow().last().expect("a request").clone()
        }
    }

    impl Read for FakeHost {
        fn theme_mode(&self) -> ThemeMode {
            ThemeMode::Dark
        }
        fn color(&self, _token: &str) -> Option<Rgba> {
            None
        }
        fn family(&self, _id: &str) -> Family {
            Family::default()
        }
        fn route(&self) -> Route {
            self.route.borrow().clone()
        }
        fn info(&self) -> Info {
            Info::default()
        }
    }

    impl Host for FakeHost {
        fn storage_set(&self, _key: &str, _value: Value) {}
        fn dispatch(&self, _name: &str, _input: Option<&str>) {}
        fn toast(&self, _toast: opencode_plugin_abi::Toast) {}
        fn attention(&self, _attention: Attention) {}
        fn open_route(&self, _name: &str) {}
        fn navigate(&self, _route: Route) {}
        fn fetch(&self, fetch: Fetch) -> RequestId {
            self.fetches.borrow_mut().push(fetch);
            let id = self.next.get() + 1;
            self.next.set(id);
            RequestId(id)
        }
        fn dialog(&self, _dialog: Dialog) {}
        fn copy(&self, _text: &str, _then: Option<opencode_plugin_abi::Action>) {}
    }

    fn session(id: &str) -> Route {
        Route::Session { id: id.to_owned() }
    }

    fn ok(instance_id: &str, session_id: Option<&str>) -> Result<Value, String> {
        Ok(json!({
            "output": {
                "instanceID": instance_id,
                "sessionID": session_id,
            }
        }))
    }

    fn start(host: &FakeHost, now: Instant) -> Presence {
        let mut state = Presence::new();
        state.tick(host, now);
        state
    }

    #[test]
    fn setup_registers_the_current_session() {
        let host = FakeHost::new(session("ses_one"));
        let state = start(&host, Instant::now());
        assert_eq!(host.fetch_count(), 1);
        let fetch = host.last();
        assert_eq!(fetch.method, "POST");
        assert_eq!(fetch.path, REGISTER_PATH);
        let body = fetch.body.expect("body");
        assert_eq!(body["input"]["instanceID"], state.instance_id());
        assert_eq!(body["input"]["sessionID"], "ses_one");
        assert!(fetch.query.is_empty());
    }

    #[test]
    fn home_clears_the_session() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(
            &host,
            RequestId(1),
            ok(state.instance_id(), Some("ses_one")),
            now,
        );

        *host.route.borrow_mut() = Route::Home;
        state.tick(&host, now + Duration::from_millis(100));
        assert_eq!(host.fetch_count(), 2);
        let body = host.last().body.expect("body");
        assert_eq!(body["input"]["instanceID"], state.instance_id());
        assert!(body["input"].get("sessionID").is_none());
    }

    #[test]
    fn a_route_change_registers_without_waiting_for_the_heartbeat() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(
            &host,
            RequestId(1),
            ok(state.instance_id(), Some("ses_one")),
            now,
        );

        *host.route.borrow_mut() = session("ses_two");
        state.tick(&host, now + Duration::from_secs(1));
        assert_eq!(host.fetch_count(), 2);
        assert_eq!(host.last().path, REGISTER_PATH);
        assert_eq!(
            host.last().body.expect("body")["input"]["sessionID"],
            "ses_two"
        );
    }

    #[test]
    fn heartbeat_is_due_every_fifteen_seconds() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(
            &host,
            RequestId(1),
            ok(state.instance_id(), Some("ses_one")),
            now,
        );

        state.tick(&host, now + HEARTBEAT_INTERVAL - Duration::from_millis(1));
        assert_eq!(host.fetch_count(), 1);

        state.tick(&host, now + HEARTBEAT_INTERVAL);
        assert_eq!(host.fetch_count(), 2);
        assert_eq!(host.last().path, HEARTBEAT_PATH);
        assert_eq!(
            host.last().body.expect("body")["input"]["sessionID"],
            "ses_one"
        );
    }

    #[test]
    fn one_request_stays_in_flight_until_its_reply() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);

        *host.route.borrow_mut() = session("ses_two");
        state.tick(&host, now + Duration::from_secs(1));
        assert_eq!(host.fetch_count(), 1, "no overlapping request");

        state.on_reply(
            &host,
            RequestId(1),
            ok(state.instance_id(), Some("ses_one")),
            now,
        );
        state.tick(&host, now + Duration::from_secs(2));
        assert_eq!(host.fetch_count(), 2);
        assert_eq!(
            host.last().body.expect("body")["input"]["sessionID"],
            "ses_two"
        );
    }

    #[test]
    fn a_timeout_drops_the_request_then_retries_without_accepting_the_late_reply() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);

        state.tick(&host, now + REQUEST_TIMEOUT);
        assert_eq!(host.fetch_count(), 1);
        assert!(state.pending.is_none());

        let late = state.instance_id().to_owned();
        state.on_reply(
            &host,
            RequestId(1),
            ok(&late, Some("wrong")),
            now + REQUEST_TIMEOUT,
        );
        assert!(!state.registered);

        state.tick(&host, now + REQUEST_TIMEOUT + RETRY_BASE);
        assert_eq!(host.fetch_count(), 2);
        assert_eq!(host.last().path, REGISTER_PATH);
    }

    #[test]
    fn a_failed_register_retries_after_a_bounded_delay() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(&host, RequestId(1), Err("transport".to_owned()), now);

        state.tick(&host, now + Duration::from_millis(999));
        assert_eq!(host.fetch_count(), 1);
        state.tick(&host, now + RETRY_BASE);
        assert_eq!(host.fetch_count(), 2);
        assert_eq!(state.retry_delay, RETRY_BASE.saturating_mul(2));
    }

    #[test]
    fn an_invalid_envelope_is_a_failure() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(&host, RequestId(1), Ok(json!({"output": {}})), now);
        assert!(!state.registered);
        assert!(state.retry_at.is_some());
    }

    #[test]
    fn unregister_on_dispose_sends_only_the_instance_id() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(
            &host,
            RequestId(1),
            ok(state.instance_id(), Some("ses_one")),
            now,
        );

        state.dispose(&host, now + Duration::from_secs(1));
        assert_eq!(host.fetch_count(), 2);
        let fetch = host.last();
        assert_eq!(fetch.path, UNREGISTER_PATH);
        let body = fetch.body.expect("body");
        assert_eq!(body["input"]["instanceID"], state.instance_id());
        assert!(body["input"].get("sessionID").is_none());

        state.tick(&host, now + Duration::from_secs(20));
        assert_eq!(host.fetch_count(), 2, "disposed state sends nothing else");
    }

    #[test]
    fn a_reply_for_another_request_keeps_the_pending_one() {
        let host = FakeHost::new(session("ses_one"));
        let now = Instant::now();
        let mut state = start(&host, now);
        state.on_reply(
            &host,
            RequestId(99),
            ok(state.instance_id(), Some("wrong")),
            now,
        );
        assert!(state.pending.is_some());
        assert!(!state.registered);

        state.on_reply(
            &host,
            RequestId(1),
            ok(state.instance_id(), Some("ses_one")),
            now,
        );
        assert!(state.registered);
        assert_eq!(host.fetch_count(), 1);
    }

    #[test]
    fn instance_ids_are_unique_bounded_ascii() {
        let first = Presence::new();
        let second = Presence::new();
        assert_ne!(first.instance_id(), second.instance_id());
        assert!((1..=64).contains(&first.instance_id().len()));
        assert!(
            first
                .instance_id()
                .bytes()
                .all(|byte| (0x21..=0x7e).contains(&byte))
        );
    }

    #[test]
    fn plugin_routes_clear_the_session() {
        let host = FakeHost::new(Route::Plugin {
            id: "p".to_owned(),
            name: "r".to_owned(),
        });
        let now = Instant::now();
        let mut state = start(&host, now);
        assert_eq!(host.fetch_count(), 1);
        state.on_reply(&host, RequestId(1), ok(state.instance_id(), None), now);
        assert!(state.session.is_none());
    }
}
