//! HTTP traffic for the unified API, carried to a computer over the plugin's
//! multiplexed tunnel (docs/unified-api.md, "Transport to computers: plugin
//! tunnel (protocol v1)").
//!
//! One tunnel per client control connection. The manager asks for it on the
//! control socket with a single-use ticket; the plugin dials
//! `/ws/client/tunnel`. Each request is one stream with its own flow-control
//! window in both directions, so a slow app slows only its own stream.

use crate::{ApiError, AppState, Result};
use axum::{
    body::Body,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    http::{HeaderMap, Method, StatusCode},
    response::Response,
    routing::get,
    Router,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    io,
    sync::{
        atomic::{AtomicU32, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};
use tokio::{
    sync::{mpsc, oneshot, watch, Semaphore},
    time::{self, Duration, Instant},
};

/// DATA a stream may have in flight without credit, unless both ends agree on
/// more. Socket messages always use this one.
const WINDOW: usize = 256 * 1024;
/// What this end accepts and, at most, sends (plugin 0.2.131+). One window per
/// round trip is the top speed of a stream, so 256 KiB made photos crawl on
/// links with latency.
const BIG_WINDOW: usize = 2 * 1024 * 1024;
const CHUNK: usize = 64 * 1024;
const MAX_MESSAGE: usize = (1 << 20) + 5;
const MAX_STREAMS: usize = 64;
const OPEN_TIMEOUT: Duration = Duration::from_secs(10);
const TICKET_TTL: Duration = Duration::from_secs(12);
pub const HEAD_TIMEOUT: Duration = Duration::from_secs(60);
const PING: Duration = Duration::from_secs(15);
const SILENCE: Duration = Duration::from_secs(45);
const IDLE: Duration = Duration::from_secs(600);

const REQUEST: u8 = 1;
const RESPONSE: u8 = 2;
const DATA: u8 = 3;
const END: u8 = 4;
const RESET: u8 = 5;
const CREDIT: u8 = 6;
const WS_TEXT: u8 = 7;
const WS_BINARY: u8 = 8;
const WS_CLOSE: u8 = 9;
/// Largest WebSocket message carried in one frame.
pub const MAX_WS_MESSAGE: usize = MAX_MESSAGE - 5;
const UPGRADE_TIMEOUT: Duration = Duration::from_secs(15);

type Head = (StatusCode, Vec<(String, String)>);
type Chunk = std::result::Result<Bytes, io::Error>;

/// Open tunnels by client.
#[derive(Clone, Default)]
pub struct Tunnels {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    pending: Mutex<HashMap<String, Pending>>,
    open: Mutex<HashMap<String, Arc<Tunnel>>>,
    /// One opening at a time per client; other clients open in parallel.
    opening: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

struct Pending {
    client: String,
    generation: String,
    expires: Instant,
    /// The socket, and the DATA window the plugin accepts.
    socket: oneshot::Sender<(WebSocket, usize)>,
}

struct Entry {
    head: Option<oneshot::Sender<std::result::Result<Head, String>>>,
    body: Option<mpsc::UnboundedSender<Chunk>>,
    /// Response bytes received and not yet read by the HTTP client.
    buffered: Arc<AtomicUsize>,
    /// Request bytes the plugin still accepts.
    window: Arc<Semaphore>,
    upload_done: bool,
    /// Socket streams (after a 101): messages from the computer.
    ws: Option<mpsc::UnboundedSender<WsFrame>>,
    /// Socket streams: message bytes the plugin still accepts.
    ws_window: Option<Arc<Window>>,
}

/// One WebSocket message on a socket stream.
#[derive(Debug)]
pub enum WsFrame {
    Text(String),
    Binary(Bytes),
    Close(u16, String),
}

/// Message bytes a peer may still receive on a socket stream. Messages can be
/// larger than the window (up to 1 MiB), so one may go when nothing else is
/// outstanding; the receiver applies the same rule.
struct Window {
    state: Mutex<(usize, bool)>,
    notify: tokio::sync::Notify,
}

impl Window {
    fn new() -> Self {
        Self {
            state: Mutex::new((0, false)),
            notify: tokio::sync::Notify::new(),
        }
    }

    /// Waits until a message may go: anything while less than the window is
    /// outstanding (so at most the window plus one message is in flight).
    async fn take(&self, n: usize) -> bool {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                let mut state = self.state.lock().expect("window lock");
                if state.1 {
                    return false;
                }
                if state.0 < WINDOW {
                    state.0 += n;
                    return true;
                }
            }
            notified.await;
        }
    }

    fn credit(&self, n: usize) -> bool {
        let mut state = self.state.lock().expect("window lock");
        if n > state.0 {
            return false;
        }
        state.0 -= n;
        drop(state);
        self.notify.notify_waiters();
        true
    }

    fn close(&self) {
        self.state.lock().expect("window lock").1 = true;
        self.notify.notify_waiters();
    }
}

struct Tunnel {
    generation: String,
    out: mpsc::Sender<Message>,
    streams: Mutex<HashMap<u32, Entry>>,
    next: AtomicU32,
    closed: watch::Sender<bool>,
    /// DATA window for requests and answers, both ways.
    window: usize,
}

fn unavailable() -> ApiError {
    ApiError::unavailable("Computer tunnel unavailable")
}

fn closed_error() -> io::Error {
    io::Error::other("Computer tunnel closed")
}

fn frame(id: u32, kind: u8, payload: &[u8]) -> Message {
    let mut data = Vec::with_capacity(5 + payload.len());
    data.extend_from_slice(&id.to_be_bytes());
    data.push(kind);
    data.extend_from_slice(payload);
    Message::Binary(data.into())
}

impl Entry {
    fn fail(&mut self, reason: String) {
        if let Some(head) = self.head.take() {
            let _ = head.send(Err(reason));
        }
        if let Some(body) = self.body.take() {
            let _ = body.send(Err(closed_error()));
        }
        self.window.close();
        // Dropping the sender tells the relay the socket is gone.
        self.ws.take();
        if let Some(window) = &self.ws_window {
            window.close();
        }
    }
}

impl Tunnel {
    /// Ends a stream on both sides.
    fn reset(&self, id: u32, reason: &'static str) {
        let entry = self.streams.lock().expect("tunnel lock").remove(&id);
        if let Some(mut entry) = entry {
            entry.fail(reason.into());
            if self
                .out
                .try_send(frame(id, RESET, reason.as_bytes()))
                .is_err()
            {
                // The plugin is not reading: give up on the whole tunnel.
                self.shutdown();
            }
        }
    }

    fn shutdown(&self) {
        self.closed.send_replace(true);
        let streams: Vec<Entry> = self
            .streams
            .lock()
            .expect("tunnel lock")
            .drain()
            .map(|(_, entry)| entry)
            .collect();
        for mut entry in streams {
            entry.fail("closed".into());
        }
    }

    fn is_closed(&self) -> bool {
        *self.closed.borrow()
    }
}

impl Tunnels {
    /// The client's control socket `generation` closed: close its tunnel.
    pub fn client_offline(&self, client: &str, generation: &str) {
        self.inner
            .pending
            .lock()
            .expect("tunnel pending lock")
            .retain(|_, p| p.client != client || p.generation != generation);
        let removed = {
            let mut open = self.inner.open.lock().expect("tunnel map lock");
            if open.get(client).is_some_and(|t| t.generation == generation) {
                open.remove(client)
            } else {
                None
            }
        };
        if let Some(tunnel) = removed {
            tunnel.shutdown();
        }
    }

    fn current(&self, client: &str, generation: &str) -> Option<Arc<Tunnel>> {
        self.inner
            .open
            .lock()
            .expect("tunnel map lock")
            .get(client)
            .filter(|t| t.generation == generation && !t.is_closed())
            .cloned()
    }
}

/// `GET /ws/client/tunnel`, dialled by the plugin.
pub fn routes() -> Router<AppState> {
    Router::new().route("/ws/client/tunnel", get(upgrade))
}

async fn upgrade(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    let (client, _) = state.client_for(&headers)?;
    let ticket = headers
        .get("x-osb-ticket")
        .and_then(|v| v.to_str().ok())
        .filter(|v| crate::live::token_shape_ok(v))
        .ok_or_else(ApiError::unauthorized)?;
    let generation = state
        .bridge
        .current_generation(&client)
        .ok_or_else(ApiError::unauthorized)?;
    let pending = {
        let mut pending = state
            .tunnels
            .inner
            .pending
            .lock()
            .expect("tunnel pending lock");
        if !pending.get(ticket).is_some_and(|p| {
            p.client == client && p.generation == generation && p.expires > Instant::now()
        }) {
            return Err(ApiError::unauthorized());
        }
        pending.remove(ticket).expect("ticket checked")
    };
    // Plugins that send this also read `window` in `tunnel.open`.
    let window = headers
        .get("x-osb-tunnel-window")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<usize>().ok())
        .map_or(WINDOW, |n| n.clamp(WINDOW, BIG_WINDOW));
    Ok(upgrade
        .max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| async move {
            let _ = pending.socket.send((socket, window));
        }))
}

/// The client's tunnel, opened on first use.
async fn tunnel_for(state: &AppState, client: &str) -> Result<Arc<Tunnel>> {
    if !state.bridge.capabilities(client).is_some_and(|c| c.tunnel) {
        return Err(unavailable());
    }
    let generation = state
        .bridge
        .current_generation(client)
        .ok_or_else(unavailable)?;
    if let Some(tunnel) = state.tunnels.current(client, &generation) {
        return Ok(tunnel);
    }
    let lock = state
        .tunnels
        .inner
        .opening
        .lock()
        .expect("tunnel opening lock")
        .entry(client.to_owned())
        .or_default()
        .clone();
    let _opening = lock.lock().await;
    // Someone else may have opened it while we waited.
    if let Some(tunnel) = state.tunnels.current(client, &generation) {
        return Ok(tunnel);
    }

    let ticket = crate::auth::random_token();
    let (socket_tx, socket_rx) = oneshot::channel();
    state
        .tunnels
        .inner
        .pending
        .lock()
        .expect("tunnel pending lock")
        .insert(
            ticket.clone(),
            Pending {
                client: client.to_owned(),
                generation: generation.clone(),
                expires: Instant::now() + TICKET_TTL,
                socket: socket_tx,
            },
        );
    let asked = state
        .bridge
        .send_frame(
            client,
            &generation,
            json!({ "type": "tunnel.open", "ticket": ticket, "window": BIG_WINDOW }),
        )
        .is_ok();
    let socket = if asked {
        time::timeout(OPEN_TIMEOUT, socket_rx)
            .await
            .ok()
            .and_then(|socket| socket.ok())
    } else {
        None
    };
    state
        .tunnels
        .inner
        .pending
        .lock()
        .expect("tunnel pending lock")
        .remove(&ticket);
    let (socket, window) = socket.ok_or_else(unavailable)?;
    if state.bridge.current_generation(client).as_deref() != Some(generation.as_str()) {
        return Err(unavailable());
    }

    let (out, outbound) = mpsc::channel(1024);
    let (closed, _) = watch::channel(false);
    let tunnel = Arc::new(Tunnel {
        generation,
        out,
        streams: Mutex::new(HashMap::new()),
        next: AtomicU32::new(1),
        closed,
        window,
    });
    let replaced = state
        .tunnels
        .inner
        .open
        .lock()
        .expect("tunnel map lock")
        .insert(client.to_owned(), tunnel.clone());
    if let Some(old) = replaced {
        old.shutdown();
    }
    tokio::spawn(run(
        socket,
        outbound,
        tunnel.clone(),
        state.clone(),
        client.to_owned(),
    ));
    Ok(tunnel)
}

#[derive(Deserialize)]
struct ResponseHead {
    status: u16,
    headers: Vec<(String, String)>,
}

async fn run(
    socket: WebSocket,
    mut outbound: mpsc::Receiver<Message>,
    tunnel: Arc<Tunnel>,
    state: AppState,
    client: String,
) {
    let (mut sink, mut source) = socket.split();
    let mut closed = tunnel.closed.subscribe();
    // The writer has its own task, so a slow socket never stops reading.
    let writer_closed = tunnel.closed.subscribe();
    let writer = tokio::spawn(async move {
        let mut closed = writer_closed;
        loop {
            tokio::select! {
                _ = closed.changed() => break,
                message = outbound.recv() => {
                    let Some(message) = message else { break };
                    if sink.send(message).await.is_err() {
                        break;
                    }
                }
            }
        }
        let _ = sink.send(Message::Close(None)).await;
    });

    let mut ticks = time::interval(PING);
    ticks.tick().await;
    let mut heard = Instant::now();
    let mut busy = Instant::now();
    loop {
        tokio::select! {
            _ = closed.changed() => break,
            _ = ticks.tick() => {
                if heard.elapsed() > SILENCE
                    || state.bridge.current_generation(&client).as_deref() != Some(tunnel.generation.as_str())
                {
                    break;
                }
                if !tunnel.streams.lock().expect("tunnel lock").is_empty() {
                    busy = Instant::now();
                } else if busy.elapsed() > IDLE {
                    break;
                }
                if tunnel.out.try_send(Message::Ping(Bytes::new())).is_err() {
                    break;
                }
            }
            message = source.next() => {
                heard = Instant::now();
                match message {
                    Some(Ok(Message::Binary(data))) if data.len() >= 5 => handle(&tunnel, &data),
                    Some(Ok(Message::Binary(_))) => break,
                    Some(Ok(Message::Text(_) | Message::Ping(_) | Message::Pong(_))) => {}
                    _ => break,
                }
            }
        }
    }
    tunnel.shutdown();
    let _ = writer.await;
    let mut open = state.tunnels.inner.open.lock().expect("tunnel map lock");
    if open.get(&client).is_some_and(|t| Arc::ptr_eq(t, &tunnel)) {
        open.remove(&client);
    }
}

/// One frame from the plugin. Never blocks: bodies go to unbounded
/// channels whose size the flow-control window bounds.
fn handle(tunnel: &Tunnel, data: &[u8]) {
    let id = u32::from_be_bytes(data[..4].try_into().expect("frame header"));
    let kind = data[4];
    let payload = &data[5..];
    let mut streams = tunnel.streams.lock().expect("tunnel lock");
    let Some(entry) = streams.get_mut(&id) else {
        return; // A stream that already ended.
    };
    let socket_open = entry.head.is_none() && entry.ws.is_some();
    let violation = match kind {
        RESPONSE if entry.head.is_some() => {
            match serde_json::from_slice::<ResponseHead>(payload)
                .ok()
                .and_then(|h| Some((StatusCode::from_u16(h.status).ok()?, h.headers)))
            {
                // A 101 only answers a socket request.
                Some((StatusCode::SWITCHING_PROTOCOLS, _)) if entry.ws.is_none() => {
                    Some("protocol")
                }
                Some(head) => {
                    if entry.ws.is_some() {
                        if head.0 == StatusCode::SWITCHING_PROTOCOLS {
                            // Connected: only socket frames from now on.
                            entry.body.take();
                        } else {
                            // Refused: the answer is an ordinary HTTP body.
                            entry.ws.take();
                            entry.ws_window.take();
                        }
                    }
                    let _ = entry.head.take().expect("head").send(Ok(head));
                    None
                }
                None => Some("protocol"),
            }
        }
        WS_TEXT | WS_BINARY if socket_open && payload.len() <= MAX_WS_MESSAGE => {
            let message = if kind == WS_TEXT {
                std::str::from_utf8(payload)
                    .ok()
                    .map(|s| WsFrame::Text(s.to_owned()))
            } else {
                Some(WsFrame::Binary(Bytes::copy_from_slice(payload)))
            };
            let before = entry.buffered.fetch_add(payload.len(), Ordering::SeqCst);
            match message {
                None => Some("protocol"),
                // The sender may only start a message while under the window.
                Some(_) if before >= WINDOW => Some("flow_control"),
                Some(message) => {
                    let _ = entry.ws.as_ref().expect("socket").send(message);
                    None
                }
            }
        }
        WS_CLOSE if socket_open => {
            let (code, reason) = close_payload(payload);
            let mut entry = streams.remove(&id).expect("entry");
            if let Some(ws) = entry.ws.take() {
                let _ = ws.send(WsFrame::Close(code, reason));
            }
            if let Some(window) = &entry.ws_window {
                window.close();
            }
            None
        }
        CREDIT if payload.len() == 4 && socket_open => {
            let n = u32::from_be_bytes(payload.try_into().expect("credit")) as usize;
            let window = entry.ws_window.as_ref().expect("socket window");
            (!window.credit(n)).then_some("flow_control")
        }
        DATA if entry.head.is_none() && entry.body.is_some() && payload.len() <= CHUNK => {
            let before = entry.buffered.fetch_add(payload.len(), Ordering::SeqCst);
            if before + payload.len() > tunnel.window {
                Some("flow_control")
            } else {
                let body = entry.body.as_ref().expect("body");
                let _ = body.send(Ok(Bytes::copy_from_slice(payload)));
                None
            }
        }
        END if payload.is_empty() && entry.head.is_none() && entry.body.is_some() => {
            entry.body.take();
            // The answer is complete; an upload still running is not needed.
            let entry = streams.remove(&id).expect("entry");
            if !entry.upload_done {
                entry.window.close();
            }
            None
        }
        RESET => {
            let reason = std::str::from_utf8(payload)
                .ok()
                .filter(|r| r.len() <= 200)
                .unwrap_or("reset")
                .to_owned();
            let mut entry = streams.remove(&id).expect("entry");
            entry.fail(reason);
            None
        }
        CREDIT if payload.len() == 4 => {
            let n = u32::from_be_bytes(payload.try_into().expect("credit")) as usize;
            if entry.window.available_permits().saturating_add(n) > tunnel.window {
                Some("flow_control")
            } else {
                entry.window.add_permits(n);
                None
            }
        }
        _ => Some("protocol"),
    };
    drop(streams);
    if let Some(reason) = violation {
        tunnel.reset(id, reason);
    }
}

pub struct TunnelRequest {
    pub method: Method,
    /// Path and query, starting with `/api/`, already in the computer's
    /// own paths and IDs.
    pub path: String,
    /// Request headers to pass on (the plugin drops any others).
    pub headers: Vec<(String, String)>,
    /// `None` for a request without a body.
    pub body: Option<Body>,
}

pub struct TunnelResponse {
    pub status: StatusCode,
    pub headers: Vec<(String, String)>,
    /// Streams as the computer sends it, so event streams work; the tunnel
    /// grants credit as this body is read.
    pub body: Body,
}

/// The response body's end of a stream. Dropping it early (the HTTP client
/// went away) resets the stream.
struct Reader {
    rx: mpsc::UnboundedReceiver<Chunk>,
    tunnel: Arc<Tunnel>,
    id: u32,
    buffered: Arc<AtomicUsize>,
    done: bool,
}

impl Drop for Reader {
    fn drop(&mut self) {
        if !self.done {
            self.tunnel.reset(self.id, "cancelled");
        }
    }
}

/// What a RESET before the answer means for the caller.
fn refused(reason: &str) -> ApiError {
    match reason {
        "blocked" | "invalid_path" | "invalid_method" | "invalid_request" => {
            ApiError::new(StatusCode::NOT_FOUND, "Not found")
        }
        "too_large" => ApiError::new(StatusCode::PAYLOAD_TOO_LARGE, "Request body too large"),
        "busy" => ApiError::unavailable("Computer is busy"),
        _ => unavailable(),
    }
}

/// Sends one HTTP request to a computer, opening its tunnel when needed.
/// Fails with 503 when the computer is offline, its plugin has no tunnel
/// support, or the tunnel did not open within 10 seconds.
pub async fn request(
    state: &AppState,
    client_id: &str,
    request: TunnelRequest,
) -> Result<TunnelResponse> {
    request_within(state, client_id, request, HEAD_TIMEOUT).await
}

/// [`request`] with its own limit on waiting for the answer's head, for
/// long polls that answer only when something happens (the browser attach).
pub async fn request_within(
    state: &AppState,
    client_id: &str,
    request: TunnelRequest,
    head_timeout: Duration,
) -> Result<TunnelResponse> {
    let tunnel = tunnel_for(state, client_id).await?;
    // IDs are never reused: after 2^32 - 1 streams the tunnel is replaced.
    let id = tunnel.next.fetch_add(1, Ordering::SeqCst);
    if id == 0 {
        tunnel.shutdown();
        return Err(unavailable());
    }
    let (head_tx, head_rx) = oneshot::channel();
    let (body_tx, body_rx) = mpsc::unbounded_channel();
    let buffered = Arc::new(AtomicUsize::new(0));
    let window = Arc::new(Semaphore::new(tunnel.window));
    {
        let mut streams = tunnel.streams.lock().expect("tunnel lock");
        // A wrapped ID that is still open (or a racing wrap) never overwrites it.
        if tunnel.is_closed() || streams.contains_key(&id) {
            return Err(unavailable());
        }
        if streams.len() >= MAX_STREAMS {
            return Err(ApiError::unavailable("Computer is busy"));
        }
        streams.insert(
            id,
            Entry {
                head: Some(head_tx),
                body: Some(body_tx),
                buffered: buffered.clone(),
                window: window.clone(),
                upload_done: request.body.is_none(),
                ws: None,
                ws_window: None,
            },
        );
    }
    let mut reader = Reader {
        rx: body_rx,
        tunnel: tunnel.clone(),
        id,
        buffered,
        done: false,
    };
    let head = json!({
        "method": request.method.as_str(),
        "path": request.path,
        "headers": request.headers,
        "body": request.body.is_some(),
        "upgrade": false,
    })
    .to_string();
    if tunnel
        .out
        .send(frame(id, REQUEST, head.as_bytes()))
        .await
        .is_err()
    {
        return Err(unavailable());
    }
    let moved = Arc::new(Mutex::new(Instant::now()));
    if let Some(body) = request.body {
        tokio::spawn(upload(tunnel.clone(), id, body, window, moved.clone()));
    }
    // The wait starts over while the upload moves: a big one on a slow link is
    // not a computer that doesn't answer.
    let answered = async {
        let mut head_rx = head_rx;
        loop {
            let until = *moved.lock().expect("upload clock") + head_timeout;
            match time::timeout_at(until, &mut head_rx).await {
                Err(_) if *moved.lock().expect("upload clock") + head_timeout > until => {}
                result => break result,
            }
        }
    };
    let (status, headers) = match answered.await {
        Ok(Ok(Ok(head))) => head,
        Ok(Ok(Err(reason))) => {
            reader.done = true;
            return Err(refused(&reason));
        }
        Ok(Err(_)) => {
            reader.done = true;
            return Err(unavailable());
        }
        Err(_) => {
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "Computer did not answer",
            ))
        }
    };
    Ok(TunnelResponse {
        status,
        headers,
        body: body_of(reader),
    })
}

/// The response body: chunks as they arrive, crediting the plugin as they are read.
fn body_of(reader: Reader) -> Body {
    // `unfold` panics when polled again after it ended, and some layers
    // (compression) do poll once more; this stream keeps answering "ended".
    let stream = futures_util::stream::unfold(Some(reader), |state| async move {
        let mut reader = state?;
        match reader.rx.recv().await {
            Some(Ok(bytes)) => {
                reader.buffered.fetch_sub(bytes.len(), Ordering::SeqCst);
                let credit = frame(reader.id, CREDIT, &(bytes.len() as u32).to_be_bytes());
                if reader.tunnel.out.send(credit).await.is_err() {
                    reader.done = true;
                    return Some((Err(closed_error()), None));
                }
                Some((Ok(bytes), Some(reader)))
            }
            Some(Err(error)) => {
                reader.done = true;
                Some((Err(error), None))
            }
            // END or a reset already removed the stream; dropping is a no-op.
            None => None,
        }
    })
    .fuse();
    Body::from_stream(stream)
}

/* ---------- WebSockets through the tunnel ---------- */

pub struct SocketRequest {
    /// Path and query in the computer's own terms, starting with `/api/`.
    pub path: String,
    pub headers: Vec<(String, String)>,
}

/// What the computer said to a socket request.
pub enum SocketAnswer {
    /// `101`: messages flow through [`TunnelSocket`].
    Open(TunnelSocket),
    /// Anything else: an HTTP answer to pass back as is.
    Refused(TunnelResponse),
}

/// A WebSocket on a computer, carried as one tunnel stream.
pub struct TunnelSocket {
    tunnel: Arc<Tunnel>,
    id: u32,
    rx: mpsc::UnboundedReceiver<WsFrame>,
    buffered: Arc<AtomicUsize>,
    window: Arc<Window>,
    closed: bool,
    /// The subprotocol the computer's server chose, if any.
    pub protocol: Option<String>,
}

impl TunnelSocket {
    /// The computer's next message; `None` once the stream is gone (tunnel
    /// closed or reset) without a close message.
    pub async fn recv(&mut self) -> Option<WsFrame> {
        let message = self.rx.recv().await?;
        let size = match &message {
            WsFrame::Text(s) => s.len(),
            WsFrame::Binary(b) => b.len(),
            WsFrame::Close(..) => {
                self.closed = true;
                return Some(message);
            }
        };
        self.buffered.fetch_sub(size, Ordering::SeqCst);
        // Passed on to the app: the plugin may send more.
        if size > 0
            && self
                .tunnel
                .out
                .send(frame(self.id, CREDIT, &(size as u32).to_be_bytes()))
                .await
                .is_err()
        {
            return None;
        }
        Some(message)
    }

    /// A sender for the app's messages, usable while `recv` runs elsewhere.
    pub fn sender(&self) -> SocketSender {
        SocketSender {
            tunnel: self.tunnel.clone(),
            id: self.id,
            window: self.window.clone(),
        }
    }
}

impl Drop for TunnelSocket {
    fn drop(&mut self) {
        if !self.closed {
            self.tunnel.reset(self.id, "closed");
        }
    }
}

#[derive(Clone)]
pub struct SocketSender {
    tunnel: Arc<Tunnel>,
    id: u32,
    window: Arc<Window>,
}

impl SocketSender {
    /// Sends one message to the computer, waiting for room in its window.
    /// `false` once the stream is gone.
    pub async fn send(&self, message: WsFrame) -> bool {
        let (kind, payload): (u8, Vec<u8>) = match message {
            WsFrame::Text(s) => (WS_TEXT, s.into_bytes()),
            WsFrame::Binary(b) => (WS_BINARY, b.to_vec()),
            WsFrame::Close(code, reason) => {
                let mut payload = code.to_be_bytes().to_vec();
                payload.extend(reason.as_bytes().iter().take(123));
                return self
                    .tunnel
                    .out
                    .send(frame(self.id, WS_CLOSE, &payload))
                    .await
                    .is_ok();
            }
        };
        if payload.len() > MAX_WS_MESSAGE {
            self.tunnel.reset(self.id, "too_large");
            return false;
        }
        if !payload.is_empty() && !self.window.take(payload.len()).await {
            return false;
        }
        self.tunnel
            .out
            .send(frame(self.id, kind, &payload))
            .await
            .is_ok()
    }
}

/// `u16` code then UTF-8 reason; an empty payload is 1005 (no status).
fn close_payload(payload: &[u8]) -> (u16, String) {
    if payload.len() < 2 {
        return (1005, String::new());
    }
    let code = u16::from_be_bytes([payload[0], payload[1]]);
    let reason = String::from_utf8_lossy(&payload[2..])
        .chars()
        .take(123)
        .collect();
    (code, reason)
}

/// Opens a WebSocket on a computer (`upgrade: true`). Fails with 503 like
/// [`request`] when the tunnel is unavailable.
pub async fn socket(
    state: &AppState,
    client_id: &str,
    request: SocketRequest,
) -> Result<SocketAnswer> {
    let tunnel = tunnel_for(state, client_id).await?;
    let id = tunnel.next.fetch_add(1, Ordering::SeqCst);
    if id == 0 {
        tunnel.shutdown();
        return Err(unavailable());
    }
    let (head_tx, head_rx) = oneshot::channel();
    let (body_tx, body_rx) = mpsc::unbounded_channel();
    let (ws_tx, ws_rx) = mpsc::unbounded_channel();
    let buffered = Arc::new(AtomicUsize::new(0));
    let window = Arc::new(Window::new());
    {
        let mut streams = tunnel.streams.lock().expect("tunnel lock");
        if tunnel.is_closed() || streams.contains_key(&id) {
            return Err(unavailable());
        }
        if streams.len() >= MAX_STREAMS {
            return Err(ApiError::unavailable("Computer is busy"));
        }
        streams.insert(
            id,
            Entry {
                head: Some(head_tx),
                body: Some(body_tx),
                buffered: buffered.clone(),
                window: Arc::new(Semaphore::new(0)),
                upload_done: true,
                ws: Some(ws_tx),
                ws_window: Some(window.clone()),
            },
        );
    }
    let mut reader = Reader {
        rx: body_rx,
        tunnel: tunnel.clone(),
        id,
        buffered: buffered.clone(),
        done: false,
    };
    let head = json!({
        "method": "GET",
        "path": request.path,
        "headers": request.headers,
        "body": false,
        "upgrade": true,
    })
    .to_string();
    if tunnel
        .out
        .send(frame(id, REQUEST, head.as_bytes()))
        .await
        .is_err()
    {
        return Err(unavailable());
    }
    let (status, headers) = match time::timeout(UPGRADE_TIMEOUT, head_rx).await {
        Ok(Ok(Ok(head))) => head,
        Ok(Ok(Err(reason))) => {
            reader.done = true;
            return Err(refused(&reason));
        }
        Ok(Err(_)) => {
            reader.done = true;
            return Err(unavailable());
        }
        Err(_) => {
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "Computer did not answer",
            ))
        }
    };
    if status != StatusCode::SWITCHING_PROTOCOLS {
        return Ok(SocketAnswer::Refused(TunnelResponse {
            status,
            headers,
            body: body_of(reader),
        }));
    }
    // The socket owns the stream now; the HTTP body half is unused.
    reader.done = true;
    drop(reader);
    let protocol = headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case("sec-websocket-protocol"))
        .map(|(_, v)| v.clone())
        .filter(|v| !v.is_empty() && v.len() <= 256);
    Ok(SocketAnswer::Open(TunnelSocket {
        tunnel,
        id,
        rx: ws_rx,
        buffered,
        window,
        closed: false,
        protocol,
    }))
}

/// Sends a request body as DATA frames within the plugin's window, then END.
async fn upload(
    tunnel: Arc<Tunnel>,
    id: u32,
    body: Body,
    window: Arc<Semaphore>,
    moved: Arc<Mutex<Instant>>,
) {
    let mut chunks = body.into_data_stream();
    while let Some(item) = chunks.next().await {
        let Ok(bytes) = item else {
            tunnel.reset(id, "upload_failed");
            return;
        };
        for chunk in bytes.chunks(CHUNK) {
            // Closed when the stream ended: stop quietly.
            let Ok(permit) = window.acquire_many(chunk.len() as u32).await else {
                return;
            };
            permit.forget();
            if tunnel.out.send(frame(id, DATA, chunk)).await.is_err() {
                tunnel.reset(id, "upload_failed");
                return;
            }
            *moved.lock().expect("upload clock") = Instant::now();
        }
    }
    if window.is_closed() {
        return;
    }
    if tunnel.out.send(frame(id, END, &[])).await.is_err() {
        tunnel.reset(id, "upload_failed");
        return;
    }
    if let Some(entry) = tunnel.streams.lock().expect("tunnel lock").get_mut(&id) {
        entry.upload_done = true;
    }
}
