//! Authenticated on-demand streams. The plugin dials out with a single-use ticket;
//! neither the browser nor the manager needs the upstream service password.
use crate::{auth, live::token_shape_ok, ApiError, AppState, Result};
use axum::{
    extract::{
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::HeaderMap,
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::{
    sync::{oneshot, Semaphore},
    time::{self, Duration, Instant},
};

const MAX_FRAME: usize = 128 * 1024;
const ATTACH: Duration = Duration::from_secs(12);
const SEND: Duration = Duration::from_secs(5);
const MAX_CURSOR: u64 = 9_007_199_254_740_991;

#[derive(Clone)]
pub(crate) struct StreamRelay {
    slots: Arc<Semaphore>,
    pending: Arc<Mutex<HashMap<String, Pending>>>,
}

impl Default for StreamRelay {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(32)),
            pending: Arc::default(),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Pty,
    PersistentPty,
    Log,
    Events,
    BrowserTunnel,
    BrowserAttachment,
    Voice,
}

struct Pending {
    mode: Mode,
    client_id: String,
    generation: String,
    expires: Instant,
    agent: oneshot::Sender<(WebSocket, String)>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Open {
    #[serde(rename = "type")]
    kind: String,
    token: String,
    #[serde(rename = "clientID")]
    client_id: String,
    #[serde(rename = "ptyID")]
    #[serde(default)]
    pty_id: String,
    #[serde(default)]
    directory: String,
    #[serde(rename = "sessionID", default)]
    session_id: String,
    after: Option<u64>,
    #[serde(rename = "connectionID", default)]
    connection_id: String,
    #[serde(default)]
    upstream_ticket: String,
    protocol: Option<u8>,
    #[serde(default)]
    cursor: u64,
}

impl Open {
    fn valid(&self, mode: Mode) -> bool {
        self.kind == "open"
            && !self.client_id.is_empty()
            && self.client_id.len() <= 256
            && match mode {
                Mode::Events => true,
                Mode::BrowserTunnel => {
                    self.protocol == Some(1)
                        && self.session_id.starts_with("ses")
                        && valid_id(&self.session_id, 4, 203)
                        && valid_id(&self.connection_id, 1, 128)
                        && valid_id(&self.upstream_ticket, 43, 43)
                        && !self.directory.is_empty()
                        && self.directory.len() <= 4096
                        && !self.directory.chars().any(char::is_control)
                }
                Mode::Voice => {
                    self.session_id.starts_with("ses") && valid_id(&self.session_id, 4, 203)
                }
                Mode::Log | Mode::BrowserAttachment => {
                    self.session_id.starts_with("ses")
                        && self.session_id.len() > 3
                        && self.session_id.len() <= 203
                        && self
                            .session_id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                        && self.after.is_none_or(|n| n <= MAX_CURSOR)
                }
                Mode::Pty | Mode::PersistentPty => {
                    self.pty_id.len() > 3
                        && self.pty_id.len() <= 203
                        && self.pty_id.starts_with("pty")
                        && self
                            .pty_id
                            .bytes()
                            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                        && (if mode == Mode::PersistentPty {
                            self.session_id.starts_with("ses")
                                && (4..=203).contains(&self.session_id.len())
                                && self
                                    .session_id
                                    .bytes()
                                    .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
                        } else {
                            !self.directory.is_empty()
                                && self.directory.len() <= 4096
                                && !self.directory.chars().any(char::is_control)
                        })
                        && self.cursor <= MAX_CURSOR
                }
            }
    }
}

fn valid_id(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/ws/ui/voice", get(voice_browser))
        .route("/ws/client/voice", get(voice_agent))
        .route("/ws/ui/pty", get(browser))
        .route("/ws/client/pty", get(agent))
        .route("/ws/ui/persistent-pty", get(persistent_browser))
        .route("/ws/client/persistent-pty", get(persistent_agent))
        .route("/ws/ui/browser-attachment", get(attachment_browser))
        .route("/ws/client/browser-attachment", get(attachment_agent))
        .route("/ws/ui/browser-tunnel", get(tunnel_browser))
        .route("/ws/client/browser-tunnel", get(tunnel_agent))
        .route("/ws/ui/events", get(events_browser))
        .route("/ws/client/raw-events", get(events_agent))
        .route("/ws/ui/session-log", get(log_browser))
        .route("/ws/client/session-log", get(log_agent))
}

async fn voice_browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::Voice)
}
async fn voice_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::Voice)
}
async fn browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::Pty)
}
async fn persistent_browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::PersistentPty)
}
async fn events_browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::Events)
}
async fn attachment_browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::BrowserAttachment)
}
async fn tunnel_browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::BrowserTunnel)
}
async fn log_browser(State(state): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade_browser(state, upgrade, Mode::Log)
}
fn upgrade_browser(state: AppState, upgrade: WebSocketUpgrade, mode: Mode) -> Response {
    // Bound even sockets that never send the first frame.
    let Ok(slot) = state.streams.slots.clone().try_acquire_owned() else {
        return axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    upgrade
        .max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| async move {
            let _slot = slot;
            run_browser(state, socket, mode).await;
        })
}

async fn agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::Pty)
}
async fn persistent_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::PersistentPty)
}
async fn events_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::Events)
}
async fn attachment_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::BrowserAttachment)
}
async fn tunnel_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::BrowserTunnel)
}
async fn log_agent(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    upgrade_agent(state, headers, upgrade, Mode::Log)
}
fn upgrade_agent(
    state: AppState,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
    mode: Mode,
) -> Result<Response> {
    let (id, token_hash) = state.client_for(&headers)?;
    let ticket = headers
        .get("x-osb-ticket")
        .and_then(|v| v.to_str().ok())
        .filter(|v| token_shape_ok(v))
        .ok_or_else(ApiError::unauthorized)?;
    let generation = state
        .bridge
        .current_generation(&id)
        .ok_or_else(ApiError::unauthorized)?;
    let pending = {
        let mut waiting = state.streams.pending.lock().expect("stream relay lock");
        if !waiting.get(ticket).is_some_and(|p| {
            p.mode == mode
                && p.client_id == id
                && p.generation == generation
                && p.expires > Instant::now()
        }) {
            return Err(ApiError::unauthorized());
        }
        waiting.remove(ticket).expect("checked ticket")
    };
    Ok(upgrade
        .max_message_size(MAX_FRAME)
        .max_frame_size(MAX_FRAME)
        .on_upgrade(move |socket| async move {
            let _ = pending.agent.send((socket, token_hash));
        }))
}

/// The session is live and its user may reach this client.
fn may_use(state: &AppState, token: &str, client: &str) -> bool {
    state
        .token_access(token)
        .ok()
        .flatten()
        .is_some_and(|access| access.client(client))
}

async fn send(socket: &mut WebSocket, message: Message) -> bool {
    matches!(time::timeout(SEND, socket.send(message)).await, Ok(Ok(())))
}

async fn close(socket: &mut WebSocket, code: u16, reason: &'static str) {
    send(
        socket,
        Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })),
    )
    .await;
}

async fn run_browser(state: AppState, mut browser: WebSocket, mode: Mode) {
    let open = match time::timeout(Duration::from_secs(5), browser.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) => serde_json::from_str::<Open>(&text).ok(),
        _ => None,
    };
    let Some(open) =
        open.filter(|o| token_shape_ok(&o.token) && may_use(&state, &o.token, &o.client_id))
    else {
        close(&mut browser, 4401, "unauthorized").await;
        return;
    };
    if !open.valid(mode) {
        close(&mut browser, 1008, "invalid stream request").await;
        return;
    }
    let Some(generation) = state.bridge.current_generation(&open.client_id) else {
        close(&mut browser, 1013, "client offline").await;
        return;
    };
    let ticket = auth::random_token();
    let (tx, rx) = oneshot::channel();
    state
        .streams
        .pending
        .lock()
        .expect("stream relay lock")
        .insert(
            ticket.clone(),
            Pending {
                mode,
                client_id: open.client_id.clone(),
                generation: generation.clone(),
                expires: Instant::now() + ATTACH,
                agent: tx,
            },
        );
    let frame = match mode {
        Mode::Pty => {
            json!({"type":"pty.open","ticket":ticket,"ptyID":open.pty_id,"directory":open.directory,"cursor":open.cursor})
        }
        Mode::PersistentPty => {
            json!({"type":"persistent-pty.open","ticket":ticket,"ptyID":open.pty_id,"sessionID":open.session_id,"cursor":open.cursor})
        }
        Mode::BrowserTunnel => {
            json!({"type":"browser-tunnel.open","ticket":ticket,"sessionID":open.session_id,"directory":open.directory,"connectionID":open.connection_id,"upstreamTicket":open.upstream_ticket,"protocol":1})
        }
        Mode::BrowserAttachment => {
            json!({"type":"browser-attachment.open","ticket":ticket,"sessionID":open.session_id})
        }
        Mode::Voice => json!({"type":"voice.open","ticket":ticket,"sessionID":open.session_id}),
        Mode::Events => json!({"type":"raw-events.open","ticket":ticket}),
        Mode::Log => {
            json!({"type":"session-log.open","ticket":ticket,"sessionID":open.session_id,"after":open.after})
        }
    };
    let requested = state
        .bridge
        .send_frame(&open.client_id, &generation, frame)
        .is_ok();
    let attached = if requested {
        tokio::select! {
            result = time::timeout(ATTACH, rx) => result.ok().and_then(|value| value.ok()),
            _ = browser.recv() => None,
        }
    } else {
        None
    };
    state
        .streams
        .pending
        .lock()
        .expect("stream relay lock")
        .remove(&ticket);
    let Some((mut agent, token_hash)) = attached else {
        close(&mut browser, 1013, "stream client unavailable").await;
        return;
    };

    let mut tunnel_ready = false;
    let mut heartbeat = time::interval(Duration::from_secs(5));
    let mut browser_seen = Instant::now();
    let mut agent_seen = Instant::now();
    let (code, reason) = loop {
        tokio::select! {
            biased;
            _ = heartbeat.tick() => {
                if !may_use(&state, &open.token, &open.client_id) {
                    break (4401, "unauthorized");
                }
                if state.bridge.current_generation(&open.client_id).as_deref() != Some(generation.as_str())
                    || !state.client_token_is_current(&open.client_id, &token_hash).unwrap_or(false) {
                    break (1012, "client changed");
                }
                if browser_seen.elapsed() > Duration::from_secs(20) || agent_seen.elapsed() > Duration::from_secs(20)
                    || !send(&mut browser, Message::Ping(Default::default())).await
                    || !send(&mut agent, Message::Ping(Default::default())).await {
                    break (1012, "stream connection interrupted");
                }
            }
            frame = browser.recv() => {
                browser_seen = Instant::now();
                match frame {
                    Some(Ok(Message::Binary(bytes))) if mode == Mode::BrowserTunnel && tunnel_ready => {
                        if !send(&mut agent, Message::Binary(bytes)).await { break (1013, "tunnel input backed up"); }
                    }
                    Some(Ok(Message::Text(text))) if mode == Mode::BrowserAttachment && valid_preview(&text, true) => {
                        if !send(&mut agent, Message::Text(text)).await { break (1013, "preview request backed up"); }
                    }
                    Some(Ok(Message::Text(text))) if matches!(mode, Mode::Pty | Mode::PersistentPty) && valid_frame(&text, true) => {
                        if !send(&mut agent, Message::Text(text)).await { break (1013, "terminal input backed up"); }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                    Some(Ok(Message::Text(_) | Message::Binary(_))) => break (1008, "invalid stream input"),
                    _ => break (1000, "browser detached"),
                }
            }
            frame = agent.recv() => {
                agent_seen = Instant::now();
                match frame {
                    Some(Ok(Message::Text(text))) if mode == Mode::BrowserTunnel && !tunnel_ready && text == r#"{"type":"rejected"}"# => {
                        break (4403, "OpenCode rejected the attachment");
                    }
                    Some(Ok(Message::Text(text))) if mode == Mode::BrowserTunnel && !tunnel_ready && text == r#"{"type":"ready"}"# => {
                        tunnel_ready = true;
                        if !send(&mut browser, Message::Text(text)).await { break (1013, "tunnel output backed up"); }
                    }
                    Some(Ok(Message::Binary(bytes))) if mode == Mode::BrowserTunnel && tunnel_ready => {
                        if !send(&mut browser, Message::Binary(bytes)).await { break (1013, "tunnel output backed up"); }
                    }
                    Some(Ok(Message::Close(Some(frame)))) if mode == Mode::BrowserTunnel => {
                        break match frame.code {
                            4403 => (4403, "OpenCode rejected the attachment"),
                            4001 => (4001, "OpenCode attachment closed"),
                            4002 => (4002, "OpenCode attachment replaced"),
                            1000 => (1000, "OpenCode tunnel closed"),
                            _ => (1012, "OpenCode tunnel disconnected"),
                        };
                    }
                    Some(Ok(Message::Text(text))) if mode == Mode::Voice => {
                        // Re-encode fixed status frames. Never relay provider payloads or error details.
                        let status = match text.as_str() {
                            r#"{"type":"ready"}"# if !tunnel_ready => {
                                tunnel_ready = true;
                                text
                            }
                            r#"{"type":"error"}"# => r#"{"type":"error","message":"Voice connection unavailable on this client."}"#.into(),
                            _ => break (1008, "invalid voice status"),
                        };
                        if !send(&mut browser, Message::Text(status)).await { break (1013, "voice status backed up"); }
                    }
                    Some(Ok(Message::Text(text))) if match mode { Mode::Pty | Mode::PersistentPty => valid_frame(&text, false), Mode::Log | Mode::Events => valid_event_frame(&text), Mode::BrowserTunnel | Mode::Voice => false, Mode::BrowserAttachment => valid_preview(&text, false) } => {
                        if !send(&mut browser, Message::Text(text)).await { break (1013, "stream output backed up"); }
                    }
                    Some(Ok(Message::Ping(_) | Message::Pong(_))) => {},
                    Some(Ok(Message::Text(_) | Message::Binary(_))) => break (1008, "invalid stream output"),
                    _ => break (1012, "stream client disconnected"),
                }
            }
        }
    };
    if matches!(mode, Mode::BrowserTunnel | Mode::Voice) {
        // Give the caller time to acknowledge the close. Dropping a TCP
        // socket with an unread heartbeat reply can reset it before it sees the code.
        tokio::join!(
            async {
                close(&mut browser, code, reason).await;
                let _ = time::timeout(Duration::from_secs(1), async {
                    while matches!(browser.recv().await, Some(Ok(frame)) if !matches!(frame, Message::Close(_))) {}
                }).await;
            },
            close(&mut agent, code, reason),
        );
    } else {
        tokio::join!(
            close(&mut browser, code, reason),
            close(&mut agent, code, reason)
        );
    }
}

fn valid_frame(text: &str, from_browser: bool) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let cursor = |v: &Value| v.as_u64().is_some_and(|n| n <= MAX_CURSOR);
    match (from_browser, value["type"].as_str()) {
        (true, Some("input")) => value["data"].as_str().is_some_and(|s| s.len() <= 16 * 1024),
        (true, Some("resize")) => {
            value["cols"]
                .as_u64()
                .is_some_and(|n| (1..=500).contains(&n))
                && value["rows"]
                    .as_u64()
                    .is_some_and(|n| (1..=300).contains(&n))
        }
        (false, Some("output")) => {
            value["data"].is_string() && value.get("cursor").is_none_or(cursor)
        }
        (false, Some("cursor" | "reset")) => cursor(&value["cursor"]),
        (false, Some("role")) => matches!(value["role"].as_str(), Some("controller" | "observer")),
        (false, Some("ready" | "exit")) => true,
        (false, Some("error")) => value["message"].as_str().is_some_and(|s| s.len() <= 2048),
        _ => false,
    }
}

fn valid_preview(text: &str, from_browser: bool) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    let bounded = |key: &str, max| value[key].as_str().is_some_and(|s| s.len() <= max);
    match (from_browser, value["type"].as_str()) {
        (true, Some("preview" | "tab.open")) => bounded("url", 2048),
        (true, Some("tab.select" | "tab.close")) => bounded("tabID", 40),
        (true, Some("tab.navigate")) => bounded("url", 2048) && bounded("tabID", 40),
        (false, Some("tabs")) => value["tabs"].as_array().is_some_and(|tabs| tabs.len() <= 6),
        // A workspace file the agent showed with browser.tabs.open({ path }) that is not a page.
        (false, Some("file")) => bounded("path", 2048),
        (false, Some("ready")) => true,
        (false, Some("error")) => bounded("message", 2048),
        (false, Some("preview")) => {
            bounded("url", 4096)
                && bounded("text", 24 * 1024)
                && value["status"]
                    .as_u64()
                    .is_some_and(|code| (100..=599).contains(&code))
        }
        _ => false,
    }
}

fn valid_event_frame(text: &str) -> bool {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    match value["type"].as_str() {
        Some("ready") => true,
        Some("event") => {
            value["name"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 256)
                && value.get("data").is_some()
                && value
                    .get("seq")
                    .is_none_or(|v| v.as_u64().is_some_and(|n| n <= MAX_CURSOR))
        }
        Some("error") => value["message"].as_str().is_some_and(|s| s.len() <= 2048),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminal_frames_are_directional_and_bounded() {
        assert!(valid_frame(r#"{"type":"input","data":"abc\r"}"#, true));
        assert!(valid_frame(
            r#"{"type":"resize","cols":80,"rows":24}"#,
            true
        ));
        assert!(!valid_frame(
            r#"{"type":"resize","cols":900,"rows":24}"#,
            true
        ));
        assert!(!valid_frame(r#"{"type":"ready"}"#, true));
        assert!(valid_frame(
            r#"{"type":"output","data":"\u001b[31m","cursor":20}"#,
            false
        ));
        assert!(valid_frame(r#"{"type":"cursor","cursor":20}"#, false));
        assert!(!valid_frame(r#"{"type":"cursor","cursor":-1}"#, false));
        assert!(!valid_frame(r#"{"type":"input","data":"abc"}"#, false));
    }

    #[test]
    fn preview_file_frames_only_come_from_the_client() {
        assert!(valid_preview(
            r#"{"type":"file","path":"docs/chart.png"}"#,
            false
        ));
        assert!(!valid_preview(
            r#"{"type":"file","path":"docs/chart.png"}"#,
            true
        ));
        assert!(!valid_preview(r#"{"type":"file"}"#, false));
        let long = format!(r#"{{"type":"file","path":"{}"}}"#, "a".repeat(2049));
        assert!(!valid_preview(&long, false));
    }
}
