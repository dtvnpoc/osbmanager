//! Live session state and events.
//!
//! The hub joins three kinds of sockets (see docs/events.md):
//! - each client's control socket reports a coalesced status feed,
//! - an on-demand events socket per client streams full events for the
//!   sessions someone is viewing,
//! - browser sockets (`/ws/ui`) subscribe to clients and sessions.

use crate::AppState;
use axum::extract::ws::{Message, WebSocket};
use base64::Engine;
use rand::RngCore;
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use tokio::{
    sync::{mpsc, watch},
    task::AbortHandle,
    time::{self, Duration, Instant},
};

const MAX_SESSIONS_PER_CLIENT: usize = 2000;
const MAX_WATCHED: usize = 20;
const BROWSER_QUEUE: usize = 256;
const TICKET_TTL: Duration = Duration::from_secs(60);
const UNWATCH_GRACE: Duration = Duration::from_secs(30);
const WATCH_DEBOUNCE: Duration = Duration::from_millis(200);
/// RPCs one browser socket may have running at once.
const MAX_RPC_IN_FLIGHT: usize = 64;

/// What a status transition means for webhooks.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Transition {
    pub client: String,
    pub event: &'static str,
    pub session: Value,
}

struct Browser {
    tx: mpsc::Sender<Value>,
    overflow: watch::Sender<bool>,
    /// client id -> watched session ids
    watching: HashMap<String, HashSet<String>>,
    /// Clients this browser's user may see; `None` for all. Kept current by
    /// the socket task, which re-reads the user's access.
    allowed: Option<HashSet<String>>,
}

impl Browser {
    fn sees(&self, client: &str) -> bool {
        self.allowed.as_ref().is_none_or(|set| set.contains(client))
    }
}

struct Ticket {
    value: String,
    expires: Instant,
    claimed: bool,
}

#[derive(Default)]
struct Inner {
    /// client id -> session id -> latest status
    status: HashMap<String, HashMap<String, Value>>,
    browsers: HashMap<u64, Browser>,
    next_browser: u64,
    controls: HashMap<String, String>,
    /// client id -> current one-time ticket for its events socket
    tickets: HashMap<String, Ticket>,
    events: HashMap<String, u64>,
    next_events: u64,
    sent_watch: HashMap<String, Vec<String>>,
    empty_since: HashMap<String, Instant>,
    watch_jobs: HashMap<String, (u64, AbortHandle)>,
    next_job: u64,
    /// (client, session) trees already reported done / with all subagents done,
    /// until something in them starts again.
    done_fired: HashSet<(String, String)>,
    subagents_fired: HashSet<(String, String)>,
}

#[derive(Clone, Default)]
pub struct LiveHub {
    inner: Arc<Mutex<Inner>>,
}

impl LiveHub {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /* ---------- status feed ---------- */

    /// Applies a `{type:"status"}` frame from a client and returns webhook transitions.
    pub fn apply_status(&self, client: &str, generation: &str, frame: &Value) -> Vec<Transition> {
        let mut transitions = Vec::new();
        let mut inner = self.lock();
        if !inner
            .controls
            .get(client)
            .is_some_and(|id| id == generation)
        {
            return transitions;
        }
        let full = frame["full"].as_bool() == Some(true);
        let map = inner.status.entry(client.to_owned()).or_default();
        if full {
            map.clear();
        }
        let mut changed = Vec::new();
        let mut started = Vec::new();
        let mut settled = Vec::new();
        for session in frame["sessions"].as_array().into_iter().flatten() {
            let Some(id) = session["id"].as_str().filter(|id| id.len() <= 256) else {
                continue;
            };
            let session = sanitize_session(session);
            if !map.contains_key(id) && map.len() >= MAX_SESSIONS_PER_CLIENT {
                continue;
            }
            let previous = map.insert(id.to_owned(), session.clone());
            if !full {
                transitions.extend(transitions_for(client, previous.as_ref(), &session));
                let was = previous.as_ref().is_some_and(|p| p["state"] == "busy");
                let is = session["state"] == "busy";
                if is && !was {
                    started.push(id.to_owned());
                } else if was && !is {
                    settled.push(id.to_owned());
                }
            }
            changed.push(session);
        }
        let mut removed = Vec::new();
        for id in frame["removed"].as_array().into_iter().flatten() {
            if let Some(id) = id.as_str() {
                if map.remove(id).is_some() {
                    removed.push(json!(id));
                }
            }
        }
        if !full {
            let Inner {
                status,
                done_fired,
                subagents_fired,
                ..
            } = &mut *inner;
            if let Some(map) = status.get(client) {
                transitions.extend(tree_transitions(
                    client,
                    map,
                    &started,
                    &settled,
                    done_fired,
                    subagents_fired,
                ));
            }
        }
        let message = json!({
            "type": "status", "client": client, "sessions": changed,
            "removed": removed, "full": full,
        });
        broadcast(&mut inner, |b| b.sees(client), &message);
        transitions
    }

    /// The latest status of the top of `session`'s subagent tree.
    pub fn root_session(&self, client: &str, session: &str) -> Option<Value> {
        let inner = self.lock();
        let map = inner.status.get(client)?;
        let root = root_of(map, session);
        map.get(&root).cloned()
    }

    /// A user's access changed: every browser re-checks its user at once.
    pub fn access_changed(&self) {
        let mut inner = self.lock();
        broadcast(&mut inner, |_| true, &json!({ "type": "access" }));
    }

    /// A client's agents, models, plugins or MCP servers changed; viewers refetch them.
    pub fn catalog_changed(&self, client: &str) {
        let mut inner = self.lock();
        if inner.controls.contains_key(client) {
            broadcast(
                &mut inner,
                |b| b.sees(client),
                &json!({ "type": "catalog", "client": client }),
            );
        }
    }

    /// The shared VS Code profile changed; dashboards refetch it.
    pub fn vscode_profile_changed(&self, revision: i64) {
        let mut inner = self.lock();
        broadcast(
            &mut inner,
            |_| true,
            &json!({ "type": "vscode.profile", "revision": revision }),
        );
    }

    pub fn client_online(&self, state: &AppState, client: &str, generation: &str) {
        {
            let mut inner = self.lock();
            if state.bridge.current_generation(client).as_deref() != Some(generation) {
                return;
            }
            inner
                .controls
                .insert(client.to_owned(), generation.to_owned());
            Self::reset_client(&mut inner, client);
        }
        self.schedule_watch(state, client);
    }

    /// A replaced control socket must not clear the new connection's state.
    pub fn client_offline(&self, client: &str, generation: &str) {
        let mut inner = self.lock();
        if inner
            .controls
            .get(client)
            .is_some_and(|id| id == generation)
        {
            inner.controls.remove(client);
            Self::reset_client(&mut inner, client);
        }
    }

    fn reset_client(inner: &mut Inner, client: &str) {
        let had_status = inner.status.remove(client).is_some();
        inner.sent_watch.remove(client);
        inner.events.remove(client);
        inner.tickets.remove(client);
        inner.empty_since.remove(client);
        if let Some((_, job)) = inner.watch_jobs.remove(client) {
            job.abort();
        }
        if had_status {
            let message = Self::snapshot(inner, client);
            broadcast(inner, |b| b.sees(client), &message);
        }
        broadcast(inner, |_| true, &json!({ "type": "clients" }));
    }

    fn snapshot(inner: &Inner, client: &str) -> Value {
        let sessions: Vec<&Value> = inner
            .status
            .get(client)
            .map(|m| m.values().collect())
            .unwrap_or_default();
        json!({ "type": "status", "client": client, "sessions": sessions, "removed": [], "full": true })
    }

    /* ---------- browsers ---------- */

    fn add_browser(
        &self,
        allowed: Option<HashSet<String>>,
    ) -> (
        u64,
        Vec<Value>,
        mpsc::Receiver<Value>,
        watch::Receiver<bool>,
    ) {
        let (tx, rx) = mpsc::channel(BROWSER_QUEUE);
        let (overflow, overflow_rx) = watch::channel(false);
        let mut inner = self.lock();
        inner.next_browser += 1;
        let id = inner.next_browser;
        let snapshots = inner
            .status
            .keys()
            .filter(|client| allowed.as_ref().is_none_or(|set| set.contains(*client)))
            .map(|client| Self::snapshot(&inner, client))
            .collect();
        inner.browsers.insert(
            id,
            Browser {
                tx,
                overflow,
                watching: HashMap::new(),
                allowed,
            },
        );
        (id, snapshots, rx, overflow_rx)
    }

    /// The user's reach changed. Returns false when the browser lost a client
    /// it could see: it must reconnect so its snapshot drops that client.
    fn set_browser_allowed(&self, browser: u64, allowed: Option<HashSet<String>>) -> bool {
        let mut inner = self.lock();
        let Some(entry) = inner.browsers.get_mut(&browser) else {
            return true;
        };
        if entry.allowed == allowed {
            return true;
        }
        let lost = match (&entry.allowed, &allowed) {
            (_, None) => false,
            (None, Some(_)) => true,
            (Some(old), Some(new)) => !old.is_subset(new),
        };
        entry.allowed = allowed;
        !lost
    }

    fn browser_sees(&self, browser: u64, client: &str) -> bool {
        self.lock()
            .browsers
            .get(&browser)
            .is_some_and(|b| b.sees(client))
    }

    /// Replaces what one browser watches on one client.
    fn set_browser_watch(&self, browser: u64, client: &str, sessions: HashSet<String>) -> bool {
        let mut inner = self.lock();
        let Some(entry) = inner.browsers.get_mut(&browser) else {
            return false;
        };
        if sessions.is_empty() {
            entry.watching.remove(client).is_some()
        } else if entry.watching.get(client) != Some(&sessions) {
            entry.watching.insert(client.to_owned(), sessions);
            true
        } else {
            false
        }
    }

    fn remove_browser(&self, browser: u64) -> Vec<String> {
        let mut inner = self.lock();
        inner
            .browsers
            .remove(&browser)
            .map(|b| b.watching.into_keys().collect())
            .unwrap_or_default()
    }

    fn watched_for(inner: &Inner, client: &str) -> Vec<String> {
        let mut set: Vec<String> = inner
            .browsers
            .values()
            .filter_map(|b| b.watching.get(client))
            .flatten()
            .cloned()
            .collect::<HashSet<_>>()
            .into_iter()
            .collect();
        set.sort();
        set.truncate(MAX_WATCHED);
        set
    }

    /* ---------- watch updates to clients ---------- */

    /// Coalesces watch updates. An old grace timer cannot unwatch a new viewer.
    pub fn schedule_watch(&self, state: &AppState, client: &str) {
        let mut inner = self.lock();
        if !state.bridge.capabilities(client).is_some_and(|c| c.events) {
            return;
        }
        let wanted = Self::watched_for(&inner, client);
        let delay = if wanted.is_empty() {
            if !inner.sent_watch.contains_key(client) {
                return;
            }
            let since = *inner
                .empty_since
                .entry(client.to_owned())
                .or_insert_with(Instant::now);
            UNWATCH_GRACE
                .saturating_sub(since.elapsed())
                .max(WATCH_DEBOUNCE)
        } else {
            inner.empty_since.remove(client);
            WATCH_DEBOUNCE
        };
        if let Some((_, previous)) = inner.watch_jobs.remove(client) {
            previous.abort();
        }
        inner.next_job += 1;
        let id = inner.next_job;
        let hub = self.clone();
        let state = state.clone();
        let client = client.to_owned();
        let job_client = client.clone();
        let job = tokio::spawn(async move {
            time::sleep(delay).await;
            hub.send_watch(&state, &job_client, id);
        });
        inner.watch_jobs.insert(client, (id, job.abort_handle()));
    }

    fn send_watch(&self, state: &AppState, client: &str, job_id: u64) {
        let mut inner = self.lock();
        if inner.watch_jobs.get(client).map(|(id, _)| *id) != Some(job_id) {
            return;
        }
        inner.watch_jobs.remove(client);
        let sessions = Self::watched_for(&inner, client);
        if sessions.is_empty()
            && (!inner.sent_watch.contains_key(client)
                || inner
                    .empty_since
                    .get(client)
                    .is_none_or(|since| since.elapsed() < UNWATCH_GRACE))
        {
            return;
        }
        if inner.sent_watch.get(client) == Some(&sessions) {
            return;
        }
        let mut frame = json!({ "type": "watch", "sessions": sessions });
        let ticket = (!sessions.is_empty() && !inner.events.contains_key(client)).then(new_ticket);
        if let Some(ticket) = &ticket {
            frame["ticket"] = json!(ticket);
        }
        let Some(control) = inner.controls.get(client) else {
            return;
        };
        if state.bridge.send_frame(client, control, frame).is_err() {
            drop(inner);
            // Do not lose the update when RPCs briefly fill the control queue.
            self.schedule_watch(state, client);
            return;
        }
        if sessions.is_empty() {
            inner.sent_watch.remove(client);
            inner.tickets.remove(client);
            inner.events.remove(client);
        } else {
            inner.sent_watch.insert(client.to_owned(), sessions);
        }
        if let Some(value) = ticket {
            inner.tickets.insert(
                client.to_owned(),
                Ticket {
                    value: value.clone(),
                    expires: Instant::now() + TICKET_TTL,
                    claimed: false,
                },
            );
            let hub = self.clone();
            let state = state.clone();
            let client = client.to_owned();
            tokio::spawn(async move {
                time::sleep(TICKET_TTL).await;
                let mut inner = hub.lock();
                if inner
                    .tickets
                    .get(&client)
                    .is_some_and(|ticket| ticket.value == value)
                {
                    inner.tickets.remove(&client);
                    // Preserve an empty watch already scheduled for the grace period.
                    if !Self::watched_for(&inner, &client).is_empty() {
                        inner.sent_watch.remove(&client);
                        drop(inner);
                        hub.schedule_watch(&state, &client);
                    }
                }
            });
        }
    }

    /// Claims a ticket once, retaining it until the upgrade callback registers the socket.
    pub fn take_ticket(&self, client: &str, value: &str) -> bool {
        let mut inner = self.lock();
        let Some(ticket) = inner.tickets.get_mut(client) else {
            return false;
        };
        if ticket.claimed || ticket.expires <= Instant::now() || ticket.value != value {
            return false;
        }
        ticket.claimed = true;
        true
    }

    pub fn open_events(&self, client: &str, value: &str) -> Option<u64> {
        let mut inner = self.lock();
        if !inner.tickets.get(client).is_some_and(|ticket| {
            ticket.claimed && ticket.expires > Instant::now() && ticket.value == value
        }) {
            return None;
        }
        inner.tickets.remove(client);
        inner.next_events += 1;
        let id = inner.next_events;
        inner.events.insert(client.to_owned(), id);
        Some(id)
    }

    pub fn events_current(&self, client: &str, generation: u64) -> bool {
        self.lock().events.get(client) == Some(&generation)
    }

    pub fn close_events(&self, state: &AppState, client: &str, generation: u64) {
        let mut inner = self.lock();
        if inner.events.get(client) == Some(&generation) {
            inner.events.remove(client);
            inner.sent_watch.remove(client);
            drop(inner);
            self.schedule_watch(state, client);
        }
    }

    /// Forwards an events frame to browsers watching its sessions.
    pub fn forward_events(&self, client: &str, generation: u64, frame: &Value) {
        let mut inner = self.lock();
        if inner.events.get(client) != Some(&generation) {
            return;
        }
        if frame["type"] == "gap" {
            let message = json!({ "type": "gap", "client": client });
            broadcast(
                &mut inner,
                |b| b.sees(client) && b.watching.contains_key(client),
                &message,
            );
            return;
        }
        let Some(events) = frame["events"].as_array() else {
            return;
        };
        for browser in inner.browsers.values() {
            if !browser.sees(client) {
                continue;
            }
            let Some(watched) = browser.watching.get(client) else {
                continue;
            };
            let matching: Vec<&Value> = events
                .iter()
                .filter(|e| {
                    e["data"]["sessionID"]
                        .as_str()
                        .or_else(|| e["data"]["form"]["sessionID"].as_str())
                        .is_none_or(|s| watched.contains(s))
                })
                .collect();
            if matching.is_empty() {
                continue;
            }
            let message = json!({ "type": "events", "client": client, "events": matching });
            enqueue(browser, message);
        }
    }
}

fn enqueue(browser: &Browser, message: Value) {
    if !*browser.overflow.borrow() && browser.tx.try_send(message).is_err() {
        // A gap cannot be queued in a full channel. Reconnect and re-snapshot instead.
        browser.overflow.send_replace(true);
    }
}

fn broadcast(inner: &mut Inner, filter: impl Fn(&Browser) -> bool, message: &Value) {
    for browser in inner.browsers.values().filter(|b| filter(b)) {
        enqueue(browser, message.clone());
    }
}

fn new_ticket() -> String {
    let mut bytes = [0_u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Keeps only the documented, bounded status fields.
fn sanitize_session(session: &Value) -> Value {
    let text = |key: &str, max: usize| {
        session[key]
            .as_str()
            .map(|s| Value::String(s.chars().take(max).collect()))
    };
    let count = |key: &str| {
        session["pending"][key]
            .as_u64()
            .map(|n| n.min(10_000))
            .unwrap_or(0)
    };
    let state = session["state"]
        .as_str()
        .filter(|s| matches!(*s, "busy" | "idle" | "failed" | "interrupted"))
        .unwrap_or("idle");
    let mut out = Map::new();
    for (key, max) in [
        ("id", 256),
        ("directory", 4096),
        ("title", 512),
        ("parent", 256),
    ] {
        if let Some(value) = text(key, max) {
            out.insert(key.into(), value);
        }
    }
    out.insert("state".into(), json!(state));
    out.insert(
        "pending".into(),
        json!({ "permissions": count("permissions"), "forms": count("forms"), "inbox": count("inbox") }),
    );
    if let Some(updated) = session["updated"].as_i64() {
        out.insert("updated".into(), json!(updated));
    }
    if session["asked"].is_object() {
        let asked = |key: &str| session["asked"][key].as_u64().unwrap_or(0);
        out.insert(
            "asked".into(),
            json!({ "permissions": asked("permissions"), "forms": asked("forms") }),
        );
    }
    Value::Object(out)
}

fn transitions_for(client: &str, previous: Option<&Value>, next: &Value) -> Vec<Transition> {
    let mut out = Vec::new();
    let before = previous.and_then(|p| p["state"].as_str()).unwrap_or("idle");
    let after = next["state"].as_str().unwrap_or("idle");
    if before != after {
        let event = match after {
            "busy" => Some("session.busy"),
            "idle" if previous.is_some() => Some("session.idle"),
            "failed" => Some("session.failed"),
            "interrupted" => Some("session.interrupted"),
            _ => None,
        };
        if let Some(event) = event {
            out.push(Transition {
                client: client.to_owned(),
                event,
                session: next.clone(),
            });
        }
    }
    let count = |session: Option<&Value>, group: &str, key: &str| {
        session.and_then(|s| s[group][key].as_u64()).unwrap_or(0)
    };
    // New requests: by the plugin's running count when it sends one (0.2.121+),
    // so an answer and a new request in the same update still count.
    let asked = |key: &str| {
        if next["asked"].is_object() {
            count(Some(next), "asked", key).saturating_sub(count(previous, "asked", key))
        } else {
            count(Some(next), "pending", key).saturating_sub(count(previous, "pending", key))
        }
    };
    let grew = |key: &str| asked(key) > 0;
    // Requests that went away: answered or cancelled somewhere.
    let answered = |key: &str| {
        count(previous, "pending", key) + asked(key) > count(Some(next), "pending", key)
    };
    if grew("permissions") {
        out.push(Transition {
            client: client.to_owned(),
            event: "permission.asked",
            session: next.clone(),
        });
    }
    if grew("forms") {
        out.push(Transition {
            client: client.to_owned(),
            event: "form.created",
            session: next.clone(),
        });
    }
    if answered("permissions") || answered("forms") {
        // Internal: requests were answered somewhere; Discord updates its messages.
        out.push(Transition {
            client: client.to_owned(),
            event: "requests.changed",
            session: next.clone(),
        });
    }
    out
}

const MAX_DEPTH: usize = 16;
const MAX_FIRED: usize = 10_000;

fn parent_of<'a>(map: &'a HashMap<String, Value>, id: &str) -> Option<&'a str> {
    map.get(id).and_then(|s| s["parent"].as_str())
}

/// The top of a session's subagent tree (the session itself when it has no parent).
fn root_of(map: &HashMap<String, Value>, id: &str) -> String {
    let mut current = id.to_owned();
    for _ in 0..MAX_DEPTH {
        match parent_of(map, &current) {
            Some(parent) if parent != current => current = parent.to_owned(),
            _ => break,
        }
    }
    current
}

fn ancestors(map: &HashMap<String, Value>, id: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = id.to_owned();
    for _ in 0..MAX_DEPTH {
        match parent_of(map, &current) {
            Some(parent) if parent != current && !out.iter().any(|a| a == parent) => {
                out.push(parent.to_owned());
                current = parent.to_owned();
            }
            _ => break,
        }
    }
    out
}

/// The status feed only knows titles from create/rename events: sessions from
/// before the plugin started (or auto-titled) come without one. Asks the
/// computer then, so notifications never say "Untitled session".
pub async fn with_title(state: &crate::AppState, client: &str, session: &Value) -> Value {
    if session["title"].as_str().is_some_and(|t| !t.is_empty()) {
        return session.clone();
    }
    let Some(id) = session["id"].as_str() else {
        return session.clone();
    };
    let mut session = session.clone();
    if let Ok(info) = state
        .bridge
        .call(client, "sessions.get".into(), json!({ "sessionID": id }))
        .await
    {
        for key in ["title", "directory"] {
            if session[key].as_str().is_none_or(str::is_empty) && info[key].is_string() {
                session[key] = info[key].clone();
            }
        }
    }
    session
}

/// Not running and not waiting on a person.
fn quiet(session: &Value) -> bool {
    session["state"] != "busy"
        && session["pending"]["permissions"].as_u64().unwrap_or(0) == 0
        && session["pending"]["forms"].as_u64().unwrap_or(0) == 0
}

/// `session.done` when a whole tree (a session and every subagent under it) has
/// settled, and `subagents.done` when every subagent under a session has; each
/// once until something in the tree starts again.
fn tree_transitions(
    client: &str,
    map: &HashMap<String, Value>,
    started: &[String],
    settled: &[String],
    done_fired: &mut HashSet<(String, String)>,
    subagents_fired: &mut HashSet<(String, String)>,
) -> Vec<Transition> {
    let key = |id: &str| (client.to_owned(), id.to_owned());
    for id in started {
        done_fired.remove(&key(&root_of(map, id)));
        for ancestor in ancestors(map, id) {
            subagents_fired.remove(&key(&ancestor));
        }
    }
    if done_fired.len() > MAX_FIRED {
        done_fired.clear();
    }
    if subagents_fired.len() > MAX_FIRED {
        subagents_fired.clear();
    }
    let session = |id: &str| {
        map.get(id)
            .cloned()
            .unwrap_or_else(|| json!({ "id": id, "state": "idle", "pending": {} }))
    };
    let mut out = Vec::new();
    for id in settled {
        for ancestor in ancestors(map, id) {
            let descendants_quiet = map
                .iter()
                .filter(|(other, _)| ancestors(map, other).contains(&ancestor))
                .all(|(_, s)| quiet(s));
            if descendants_quiet && subagents_fired.insert(key(&ancestor)) {
                out.push(Transition {
                    client: client.to_owned(),
                    event: "subagents.done",
                    session: session(&ancestor),
                });
            }
        }
        // The session's own reply ended while some of its subagents still run.
        let own = map.get(id.as_str());
        if own.is_some_and(quiet) {
            let busy_below = map.iter().any(|(other, s)| {
                s["state"] == "busy" && ancestors(map, other).iter().any(|a| a == id)
            });
            if busy_below {
                out.push(Transition {
                    client: client.to_owned(),
                    event: "session.idle_subagents_running",
                    session: session(id),
                });
            }
        }
        let root = root_of(map, id);
        let tree_quiet = map
            .iter()
            .filter(|(other, _)| root_of(map, other) == root)
            .all(|(_, s)| quiet(s));
        if tree_quiet && done_fired.insert(key(&root)) {
            out.push(Transition {
                client: client.to_owned(),
                event: "session.done",
                session: session(&root),
            });
        }
    }
    out
}

/* ---------- browser socket ---------- */

/// Runs one `/ws/ui` connection: auth frame, then watch requests and pushes.
pub async fn run_browser(state: AppState, mut socket: WebSocket, zlib: bool) {
    let mut out = BrowserOut::new(zlib);
    let authed = time::timeout(Duration::from_secs(5), socket.recv()).await;
    let token = match authed {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Value>(&text)
            .ok()
            .filter(|v| v["type"] == "auth")
            .and_then(|v| v["token"].as_str().map(str::to_owned)),
        _ => None,
    };
    let access = token
        .as_deref()
        .and_then(|t| state.token_access(t).ok().flatten());
    let (Some(token), Some(access)) = (token, access) else {
        let _ = socket
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: 4401,
                reason: "unauthorized".into(),
            })))
            .await;
        return;
    };
    let hub = state.live.clone();
    let (id, snapshots, mut rx, mut overflow) = hub.add_browser(access.client_set());
    // RPC answers come back from their own tasks, so a slow call never holds up others.
    let (reply_tx, mut replies) = mpsc::channel::<Value>(MAX_RPC_IN_FLIGHT);
    let rpc_slots = Arc::new(tokio::sync::Semaphore::new(MAX_RPC_IN_FLIGHT));
    let mut ping = time::interval(Duration::from_secs(20));
    ping.tick().await;
    // `rpc`: this socket also runs client RPCs (`start_rpc`).
    let mut initial = std::iter::once(json!({ "type": "ready", "rpc": true })).chain(snapshots);
    let mut close = None;
    loop {
        tokio::select! {
            biased;
            _ = overflow.changed() => {
                close = Some((1013, "updates fell behind"));
                break;
            }
            _ = ping.tick() => {
                match recheck(&state, &hub, id, &token) {
                    Recheck::Same => {}
                    Recheck::Gone => { close = Some((4401, "unauthorized")); break }
                    Recheck::Narrowed => { close = Some((4403, "access changed")); break }
                }
                if !send_browser(&mut socket, Message::Ping(Vec::new().into())).await { break }
            }
            outbound = async {
                match initial.next() {
                    Some(frame) => Some(frame),
                    None => rx.recv().await,
                }
            } => {
                let Some(frame) = outbound else { break };
                // An admin changed someone's access: re-check now, not at the next ping.
                if frame["type"] == "access" {
                    match recheck(&state, &hub, id, &token) {
                        Recheck::Same => {}
                        Recheck::Gone => { close = Some((4401, "unauthorized")); break }
                        Recheck::Narrowed => { close = Some((4403, "access changed")); break }
                    }
                    continue;
                }
                if !out.send(&mut socket, &frame).await { break }
            }
            Some(reply) = replies.recv() => {
                if !out.send(&mut socket, &reply).await { break }
            }
            inbound = socket.recv() => {
                let Some(Ok(message)) = inbound else { break };
                let Message::Text(text) = message else {
                    if matches!(message, Message::Close(_)) { break }
                    continue;
                };
                let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
                if frame["type"] == "rpc" {
                    start_rpc(&state, &token, frame, &rpc_slots, &reply_tx);
                    continue;
                }
                if frame["type"] != "watch" { continue }
                let Some(client) = frame["client"].as_str().filter(|c| c.len() <= 64) else { continue };
                if !hub.browser_sees(id, client) { continue }
                let sessions: HashSet<String> = frame["sessions"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                    .take(MAX_WATCHED)
                    .map(str::to_owned)
                    .collect();
                if hub.set_browser_watch(id, client, sessions) {
                    hub.schedule_watch(&state, client);
                }
            }
        }
    }
    for client in hub.remove_browser(id) {
        hub.schedule_watch(&state, &client);
    }
    if let Some((code, reason)) = close {
        send_browser(
            &mut socket,
            Message::Close(Some(axum::extract::ws::CloseFrame {
                code,
                reason: reason.into(),
            })),
        )
        .await;
    }
}

/// One `{type:"rpc", id, client, method, params}` frame: the same call as
/// `POST /api/clients/{client}/rpc` (admin token re-checked, allowlist,
/// bridge timeouts), answered with `{type:"rpc", id, result}` or
/// `{type:"rpc", id, status, error}`.
fn start_rpc(
    state: &AppState,
    token: &str,
    frame: Value,
    slots: &Arc<tokio::sync::Semaphore>,
    replies: &mpsc::Sender<Value>,
) {
    let id = match &frame["id"] {
        Value::String(s) if s.len() <= 64 => Value::String(s.clone()),
        Value::Number(n) => Value::Number(n.clone()),
        _ => return,
    };
    let fail = |status: u16, error: &str| json!({ "type": "rpc", "id": id, "status": status, "error": error });
    let client = frame["client"].as_str().unwrap_or_default().to_owned();
    let method = frame["method"].as_str().unwrap_or_default().to_owned();
    let params = match frame.get("params") {
        None | Some(Value::Null) => json!({}),
        Some(params) => params.clone(),
    };
    if client.is_empty() || client.len() > 64 || method.is_empty() || method.len() > 64 {
        let _ = replies.try_send(fail(400, "Invalid RPC frame"));
        return;
    }
    let state = state.clone();
    let token = token.to_owned();
    let replies = replies.clone();
    let slots = slots.clone();
    tokio::spawn(async move {
        // A burst beyond the limit waits its turn instead of failing with
        // 429; the browser's own timeout still bounds the wait.
        let Ok(_permit) = slots.acquire_owned().await else {
            return;
        };
        let result = async {
            let access = state
                .token_access(&token)?
                .ok_or_else(crate::ApiError::unauthorized)?;
            access.require_client(&client)?;
            crate::bridge::validate_rpc(&method, &params)?;
            state.bridge.call(&client, method, params).await
        }
        .await;
        let reply = match result {
            Ok(result) => json!({ "type": "rpc", "id": id, "result": result }),
            Err(e) => {
                json!({ "type": "rpc", "id": id, "status": e.status().as_u16(), "error": e.message() })
            }
        };
        let _ = replies.send(reply).await;
    });
}

enum Recheck {
    Same,
    /// Signed out, session ended or user disabled.
    Gone,
    /// The user lost a client; the browser reconnects for a fresh snapshot.
    Narrowed,
}

fn recheck(state: &AppState, hub: &LiveHub, browser: u64, token: &str) -> Recheck {
    match state.token_access(token) {
        Ok(Some(access)) => {
            if hub.set_browser_allowed(browser, access.client_set()) {
                Recheck::Same
            } else {
                Recheck::Narrowed
            }
        }
        Ok(None) => Recheck::Gone,
        // A database hiccup is not a reason to drop the user.
        Err(_) => Recheck::Same,
    }
}

/// Frames to one browser. With zlib, each JSON message (a 4-byte big-endian
/// length, then the JSON) is the next sync-flushed chunk of one zlib stream,
/// so keys repeated across frames cost almost nothing. Every frame is binary
/// then, keeping them in order for the browser's single decompressor.
struct BrowserOut {
    zlib: Option<flate2::write::ZlibEncoder<Vec<u8>>>,
}

impl BrowserOut {
    fn new(zlib: bool) -> Self {
        Self {
            zlib: zlib
                .then(|| flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast())),
        }
    }

    fn encode(&mut self, frame: &Value) -> Option<Message> {
        let text = frame.to_string();
        let Some(encoder) = &mut self.zlib else {
            return Some(Message::Text(text.into()));
        };
        use std::io::Write;
        encoder.write_all(&(text.len() as u32).to_be_bytes()).ok()?;
        encoder.write_all(text.as_bytes()).ok()?;
        encoder.flush().ok()?;
        Some(Message::Binary(std::mem::take(encoder.get_mut()).into()))
    }

    async fn send(&mut self, socket: &mut WebSocket, frame: &Value) -> bool {
        match self.encode(frame) {
            Some(message) => send_browser(socket, message).await,
            None => false,
        }
    }
}

async fn send_browser(socket: &mut WebSocket, message: Message) -> bool {
    matches!(
        time::timeout(Duration::from_secs(10), socket.send(message)).await,
        Ok(Ok(()))
    )
}

/// Validates an admin token string the same way the HTTP bearer check does.
pub fn token_shape_ok(token: &str) -> bool {
    token.len() == 64 && token.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_frames_share_one_zlib_stream() {
        use std::io::Write;
        let mut out = BrowserOut::new(true);
        let frame = json!({ "type": "status", "client": "c1", "session": "ses_x", "status": { "type": "busy" } });
        let mut decoder = flate2::write::ZlibDecoder::new(Vec::new());
        let mut sizes = Vec::new();
        for _ in 0..3 {
            let Some(Message::Binary(chunk)) = out.encode(&frame) else {
                panic!("binary")
            };
            sizes.push(chunk.len());
            decoder.write_all(&chunk).unwrap();
            decoder.flush().unwrap();
        }
        let text = frame.to_string();
        let mut expected = Vec::new();
        for _ in 0..3 {
            expected.extend_from_slice(&(text.len() as u32).to_be_bytes());
            expected.extend_from_slice(text.as_bytes());
        }
        assert_eq!(decoder.get_ref(), &expected);
        assert!(sizes[2] < sizes[0] / 2, "repeats compress: {sizes:?}");
        assert!(matches!(
            BrowserOut::new(false).encode(&frame),
            Some(Message::Text(_))
        ));
    }

    #[test]
    fn status_transitions_feed_webhooks() {
        let hub = LiveHub::default();
        hub.lock().controls.insert("c".into(), "generation".into());
        let busy = json!({"sessions":[{"id":"s","state":"busy","pending":{"permissions":0}}]});
        assert!(hub
            .apply_status(
                "c",
                "generation",
                &json!({"full":true,"sessions":[{"id":"s","state":"idle"}]})
            )
            .is_empty());
        let t = hub.apply_status("c", "generation", &busy);
        assert_eq!(
            t.iter().map(|t| t.event).collect::<Vec<_>>(),
            ["session.busy"]
        );
        let t = hub.apply_status(
            "c",
            "generation",
            &json!({"sessions":[{"id":"s","state":"busy","pending":{"permissions":1}}]}),
        );
        assert_eq!(
            t.iter().map(|t| t.event).collect::<Vec<_>>(),
            ["permission.asked"]
        );
        let t = hub.apply_status(
            "c",
            "generation",
            &json!({"sessions":[{"id":"s","state":"idle"}]}),
        );
        // The permission went away (answered) and the whole tree settled.
        assert_eq!(
            t.iter().map(|t| t.event).collect::<Vec<_>>(),
            ["session.idle", "requests.changed", "session.done"]
        );
        let t = hub.apply_status(
            "c",
            "generation",
            &json!({"sessions":[{"id":"s","state":"evil"}]}),
        );
        assert!(t.is_empty(), "unknown states read as idle");
    }

    #[test]
    fn whole_trees_and_subagents_report_done_once() {
        let hub = LiveHub::default();
        hub.lock().controls.insert("c".into(), "g".into());
        let frame = |sessions: Value| json!({ "sessions": sessions });
        let events = |t: Vec<Transition>| {
            t.into_iter()
                .filter(|t| t.event.ends_with(".done") || t.event.ends_with("_running"))
                .map(|t| format!("{}:{}", t.event, t.session["id"].as_str().unwrap()))
                .collect::<Vec<_>>()
        };
        hub.apply_status("c", "g", &json!({"full": true, "sessions": []}));
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([
                {"id": "root", "state": "busy"},
                {"id": "a", "parent": "root", "state": "busy"},
                {"id": "b", "parent": "root", "state": "busy"},
            ])),
        );
        assert!(events(t).is_empty());
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([{"id": "a", "parent": "root", "state": "idle"}])),
        );
        assert!(events(t).is_empty(), "b still runs");
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([{"id": "b", "parent": "root", "state": "idle"}])),
        );
        assert_eq!(events(t), ["subagents.done:root"], "root itself still runs");
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([{"id": "root", "state": "idle", "pending": {"permissions": 0}}])),
        );
        assert_eq!(events(t), ["session.done:root"]);
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([{"id": "a", "parent": "root", "state": "idle"}])),
        );
        assert!(events(t).is_empty(), "once");
        // The main reply ends first while a subagent keeps going.
        hub.apply_status(
            "c",
            "g",
            &frame(json!([
                {"id": "root", "state": "busy"},
                {"id": "a", "parent": "root", "state": "busy"},
            ])),
        );
        let t = hub.apply_status("c", "g", &frame(json!([{"id": "root", "state": "idle"}])));
        assert_eq!(events(t), ["session.idle_subagents_running:root"]);
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([{"id": "a", "parent": "root", "state": "idle"}])),
        );
        assert_eq!(events(t), ["subagents.done:root", "session.done:root"]);
        // A new round: the tree runs again and settles again.
        hub.apply_status("c", "g", &frame(json!([{"id": "root", "state": "busy"}])));
        let t = hub.apply_status("c", "g", &frame(json!([{"id": "root", "state": "idle"}])));
        assert_eq!(events(t), ["session.done:root"]);
        // A session waiting on a question is not done.
        hub.apply_status("c", "g", &frame(json!([{"id": "solo", "state": "busy"}])));
        let t = hub.apply_status(
            "c",
            "g",
            &frame(json!([{"id": "solo", "state": "idle", "pending": {"forms": 1}}])),
        );
        assert!(events(t).is_empty());
    }

    #[test]
    fn tickets_are_single_use_and_bound_to_the_client() {
        let hub = LiveHub::default();
        let ticket = new_ticket();
        hub.lock().tickets.insert(
            "a".into(),
            Ticket {
                value: ticket.clone(),
                expires: Instant::now() + TICKET_TTL,
                claimed: false,
            },
        );
        assert!(!hub.take_ticket("b", &ticket), "other client");
        assert!(hub.take_ticket("a", &ticket));
        assert!(!hub.take_ticket("a", &ticket), "reused");
        assert!(hub.open_events("a", &ticket).is_some());
        assert!(hub.open_events("a", &ticket).is_none());
        let expired = new_ticket();
        hub.lock().tickets.insert(
            "a".into(),
            Ticket {
                value: expired.clone(),
                expires: Instant::now() - Duration::from_secs(1),
                claimed: false,
            },
        );
        assert!(!hub.take_ticket("a", &expired), "expired");
    }

    #[test]
    fn slow_browser_signals_recovery_even_when_queue_is_full() {
        let hub = LiveHub::default();
        let (_id, _, mut rx, overflow) = hub.add_browser(None);
        for _ in 0..=BROWSER_QUEUE {
            broadcast(&mut hub.lock(), |_| true, &json!({ "type": "clients" }));
        }
        assert!(*overflow.borrow());
        assert_eq!(rx.len(), BROWSER_QUEUE);
        let _ = rx.try_recv();
        broadcast(&mut hub.lock(), |_| true, &json!({ "type": "clients" }));
        assert_eq!(rx.len(), BROWSER_QUEUE - 1);
    }

    #[tokio::test]
    async fn events_reach_only_browsers_watching_the_session() {
        let hub = LiveHub::default();
        hub.lock().events.insert("c".into(), 1);
        let (a, _, mut rx_a, _) = hub.add_browser(None);
        let (b, _, mut rx_b, _) = hub.add_browser(None);
        hub.set_browser_watch(a, "c", HashSet::from(["s1".to_owned()]));
        hub.set_browser_watch(b, "c", HashSet::from(["s2".to_owned()]));
        let _ = rx_a.try_recv();
        let _ = rx_b.try_recv();
        hub.forward_events(
            "c",
            1,
            &json!({"type":"events","events":[
                {"type":"session.text.delta","data":{"sessionID":"s1"}},
                {"type":"form.created","data":{"form":{"sessionID":"s1"}}}
            ]}),
        );
        let frame = rx_a.try_recv().unwrap();
        assert_eq!(frame["events"][0]["data"]["sessionID"], "s1");
        assert_eq!(frame["events"][1]["type"], "form.created");
        assert!(rx_b.try_recv().is_err());
    }
}
