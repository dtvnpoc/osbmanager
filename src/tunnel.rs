//! Multiplexed HTTP transport to plugins.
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

const WINDOW: usize = 256 * 1024;
const CHUNK: usize = 64 * 1024;
type Head = (StatusCode, Vec<(String, String)>);

#[derive(Clone, Default)]
pub struct Tunnels {
    inner: Arc<Inner>,
}
#[derive(Default)]
struct Inner {
    pending: Mutex<HashMap<String, Pending>>,
    open: Mutex<HashMap<String, Arc<Tunnel>>>,
    opening: tokio::sync::Mutex<()>,
}
struct Pending {
    client: String,
    generation: String,
    expires: Instant,
    tx: oneshot::Sender<WebSocket>,
}
struct Entry {
    head: Option<oneshot::Sender<Result<Head>>>,
    body: Option<mpsc::UnboundedSender<std::result::Result<Bytes, io::Error>>>,
    buffered: Arc<AtomicUsize>,
    window: Arc<Semaphore>,
    upload_done: bool,
    response_done: bool,
}
struct Tunnel {
    generation: String,
    out: mpsc::Sender<Message>,
    streams: Mutex<HashMap<u32, Entry>>,
    next: AtomicU32,
    close: watch::Sender<bool>,
}
fn unavailable() -> ApiError {
    ApiError::unavailable("Computer tunnel unavailable")
}
fn body_error() -> io::Error {
    io::Error::other("Computer tunnel closed")
}
fn frame(id: u32, kind: u8, payload: &[u8]) -> Message {
    let mut data = Vec::with_capacity(5 + payload.len());
    data.extend_from_slice(&id.to_be_bytes());
    data.push(kind);
    data.extend_from_slice(payload);
    Message::Binary(data.into())
}
impl Tunnel {
    fn reset(&self, id: u32, reason: &'static str) {
        if let Some(mut entry) = self.streams.lock().expect("tunnel lock").remove(&id) {
            if let Some(head) = entry.head.take() {
                let _ = head.send(Err(unavailable()));
            }
            if let Some(body) = entry.body.take() {
                let _ = body.send(Err(body_error()));
            }
            entry.window.close();
            if self.out.try_send(frame(id, 5, reason.as_bytes())).is_err() {
                self.close.send_replace(true);
            }
        }
    }
    fn shutdown(&self) {
        self.close.send_replace(true);
        for (_, mut entry) in self.streams.lock().expect("tunnel lock").drain() {
            if let Some(head) = entry.head.take() {
                let _ = head.send(Err(unavailable()));
            }
            if let Some(body) = entry.body.take() {
                let _ = body.send(Err(body_error()));
            }
            entry.window.close();
        }
    }
}
impl Tunnels {
    pub fn client_offline(&self, client: &str, generation: &str) {
        self.inner
            .pending
            .lock()
            .expect("pending lock")
            .retain(|_, p| p.client != client || p.generation != generation);
        let mut open = self.inner.open.lock().expect("open lock");
        if open.get(client).is_some_and(|t| t.generation == generation) {
            if let Some(t) = open.remove(client) {
                t.shutdown();
            }
        }
    }
}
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
        let mut map = state.tunnels.inner.pending.lock().expect("pending lock");
        if !map.get(ticket).is_some_and(|p| {
            p.client == client && p.generation == generation && p.expires > Instant::now()
        }) {
            return Err(ApiError::unauthorized());
        }
        map.remove(ticket).expect("ticket checked")
    };
    Ok(upgrade
        .max_message_size((1 << 20) + 5)
        .max_frame_size((1 << 20) + 5)
        .on_upgrade(move |socket| async move {
            let _ = pending.tx.send(socket);
        }))
}
async fn get_tunnel(state: &AppState, client: &str) -> Result<Arc<Tunnel>> {
    if !state.bridge.capabilities(client).is_some_and(|c| c.tunnel) {
        return Err(unavailable());
    }
    let generation = state
        .bridge
        .current_generation(client)
        .ok_or_else(unavailable)?;
    let _opening = state.tunnels.inner.opening.lock().await;
    if state.bridge.current_generation(client).as_deref() != Some(&generation) {
        return Err(unavailable());
    }
    {
        let mut map = state.tunnels.inner.open.lock().expect("open lock");
        if let Some(t) = map.get(client) {
            if t.generation == generation && !*t.close.borrow() {
                return Ok(t.clone());
            }
        }
        if let Some(t) = map.remove(client) {
            t.shutdown();
        }
    }
    let ticket = crate::auth::random_token();
    let (tx, rx) = oneshot::channel();
    state
        .tunnels
        .inner
        .pending
        .lock()
        .expect("pending lock")
        .insert(
            ticket.clone(),
            Pending {
                client: client.into(),
                generation: generation.clone(),
                expires: Instant::now() + Duration::from_secs(12),
                tx,
            },
        );
    let sent = state
        .bridge
        .send_frame(
            client,
            &generation,
            json!({"type":"tunnel.open","ticket":ticket}),
        )
        .is_ok();
    let socket = if sent {
        time::timeout(Duration::from_secs(10), rx)
            .await
            .ok()
            .and_then(|v| v.ok())
    } else {
        None
    };
    state
        .tunnels
        .inner
        .pending
        .lock()
        .expect("pending lock")
        .remove(&ticket);
    let socket = socket.ok_or_else(unavailable)?;
    if state.bridge.current_generation(client).as_deref() != Some(&generation) {
        return Err(unavailable());
    }
    let (out, rx) = mpsc::channel(1024);
    let (close, _) = watch::channel(false);
    let tunnel = Arc::new(Tunnel {
        generation,
        out,
        streams: Mutex::new(HashMap::new()),
        next: AtomicU32::new(1),
        close,
    });
    state
        .tunnels
        .inner
        .open
        .lock()
        .expect("open lock")
        .insert(client.into(), tunnel.clone());
    tokio::spawn(run(
        socket,
        rx,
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
    let mut close = tunnel.close.subscribe();
    let mut interval = time::interval(Duration::from_secs(15));
    let mut seen = Instant::now();
    let mut idle = Instant::now();
    loop {
        tokio::select! {
            _ = close.changed() => break,
            _ = interval.tick() => {
                if seen.elapsed() > Duration::from_secs(45) || state.bridge.current_generation(&client).as_deref() != Some(&tunnel.generation) { break; }
                if !tunnel.streams.lock().expect("tunnel lock").is_empty() { idle = Instant::now(); }
                if idle.elapsed() > Duration::from_secs(600) { break; }
                if sink.send(Message::Ping(Bytes::new())).await.is_err() { break; }
            }
            msg = outbound.recv() => match msg { Some(msg) => if sink.send(msg).await.is_err() { break; }, None => break },
            msg = source.next() => {
                seen = Instant::now();
                match msg {
                    Some(Ok(Message::Binary(data))) => { if data.len() < 5 { break; } handle(&tunnel, &data); },
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
    tunnel.shutdown();
    let _ = sink.send(Message::Close(None)).await;
    let mut map = state.tunnels.inner.open.lock().expect("open lock");
    if map.get(&client).is_some_and(|t| Arc::ptr_eq(t, &tunnel)) {
        map.remove(&client);
    }
}
fn handle(tunnel: &Tunnel, data: &[u8]) {
    let id = u32::from_be_bytes(data[..4].try_into().expect("frame header"));
    let kind = data[4];
    let payload = &data[5..];
    let mut map = tunnel.streams.lock().expect("tunnel lock");
    let Some(entry) = map.get_mut(&id) else {
        return;
    };
    let mut invalid = false;
    match kind {
        2 if entry.head.is_some() => {
            let parsed = serde_json::from_slice::<ResponseHead>(payload)
                .ok()
                .and_then(|h| StatusCode::from_u16(h.status).ok().map(|s| (s, h.headers)));
            if let Some(head) = parsed {
                let _ = entry.head.take().expect("head").send(Ok(head));
            } else {
                invalid = true;
            }
        }
        3 if entry.head.is_none() && !entry.response_done && payload.len() <= CHUNK => {
            let prev = entry.buffered.fetch_add(payload.len(), Ordering::SeqCst);
            if prev + payload.len() > WINDOW {
                invalid = true;
            } else if let Some(tx) = &entry.body {
                let _ = tx.send(Ok(Bytes::copy_from_slice(payload)));
            }
        }
        4 if payload.is_empty() && entry.head.is_none() && !entry.response_done => {
            entry.response_done = true;
            entry.body.take();
            if entry.upload_done {
                map.remove(&id);
            }
        }
        5 if payload.len() <= 200 && std::str::from_utf8(payload).is_ok() => {
            if let Some(mut entry) = map.remove(&id) {
                if let Some(head) = entry.head.take() {
                    let _ = head.send(Err(unavailable()));
                }
                if let Some(body) = entry.body.take() {
                    let _ = body.send(Err(body_error()));
                }
                entry.window.close();
            }
        }
        6 if payload.len() == 4 => {
            let n = u32::from_be_bytes(payload.try_into().expect("credit")) as usize;
            if entry.window.available_permits().saturating_add(n) > WINDOW {
                invalid = true;
            } else {
                entry.window.add_permits(n);
            }
        }
        _ => invalid = true,
    }
    drop(map);
    if invalid {
        tunnel.reset(
            id,
            if kind == 3 {
                "flow_control"
            } else {
                "protocol_error"
            },
        );
    }
}
pub struct TunnelRequest {
    pub method: Method,
    pub path: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<Body>,
}
pub struct TunnelResponse {
    pub status: StatusCode,
    pub headers: Vec<(String, String)>,
    pub body: Body,
}
struct BodyState {
    rx: mpsc::UnboundedReceiver<std::result::Result<Bytes, io::Error>>,
    tunnel: Arc<Tunnel>,
    id: u32,
    buffered: Arc<AtomicUsize>,
    done: bool,
}
impl Drop for BodyState {
    fn drop(&mut self) {
        if !self.done {
            self.tunnel.reset(self.id, "cancelled");
        }
    }
}
pub async fn request(
    state: &AppState,
    client_id: &str,
    req: TunnelRequest,
) -> Result<TunnelResponse> {
    let tunnel = get_tunnel(state, client_id).await?;
    let id = tunnel
        .next
        .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_add(1))
        .map_err(|_| unavailable())?;
    let (head_tx, head_rx) = oneshot::channel();
    let (body_tx, body_rx) = mpsc::unbounded_channel();
    let buffered = Arc::new(AtomicUsize::new(0));
    let window = Arc::new(Semaphore::new(WINDOW));
    {
        let mut map = tunnel.streams.lock().expect("tunnel lock");
        if map.len() >= 64 || *tunnel.close.borrow() {
            return Err(unavailable());
        }
        map.insert(
            id,
            Entry {
                head: Some(head_tx),
                body: Some(body_tx),
                buffered: buffered.clone(),
                window: window.clone(),
                upload_done: req.body.is_none(),
                response_done: false,
            },
        );
    }
    let guard = BodyState {
        rx: body_rx,
        tunnel: tunnel.clone(),
        id,
        buffered,
        done: false,
    };
    let payload = json!({"method":req.method.as_str(),"path":req.path,"headers":req.headers,"body":req.body.is_some(),"upgrade":false}).to_string();
    if tunnel
        .out
        .send(frame(id, 1, payload.as_bytes()))
        .await
        .is_err()
    {
        return Err(unavailable());
    }
    if let Some(body) = req.body {
        let t = tunnel.clone();
        tokio::spawn(async move {
            let mut stream = body.into_data_stream();
            while let Some(item) = stream.next().await {
                let Ok(bytes) = item else {
                    t.reset(id, "upload_failed");
                    return;
                };
                for chunk in bytes.chunks(CHUNK) {
                    let Ok(permit) = window.acquire_many(chunk.len() as u32).await else {
                        return;
                    };
                    permit.forget();
                    if t.out.send(frame(id, 3, chunk)).await.is_err() {
                        t.reset(id, "upload_failed");
                        return;
                    }
                }
            }
            if t.out.send(frame(id, 4, &[])).await.is_err() {
                t.reset(id, "upload_failed");
                return;
            }
            let mut map = t.streams.lock().expect("tunnel lock");
            if let Some(entry) = map.get_mut(&id) {
                entry.upload_done = true;
                if entry.response_done {
                    map.remove(&id);
                }
            }
        });
    }
    let (status, headers) = match time::timeout(Duration::from_secs(60), head_rx).await {
        Ok(Ok(result)) => result?,
        Ok(Err(_)) => return Err(unavailable()),
        Err(_) => {
            tunnel.reset(id, "timeout");
            return Err(ApiError::new(
                StatusCode::GATEWAY_TIMEOUT,
                "Computer did not answer",
            ));
        }
    };
    let stream = futures_util::stream::unfold(guard, |mut guard| async move {
        match guard.rx.recv().await {
            Some(Ok(bytes)) => {
                guard.buffered.fetch_sub(bytes.len(), Ordering::SeqCst);
                if guard
                    .tunnel
                    .out
                    .send(frame(guard.id, 6, &(bytes.len() as u32).to_be_bytes()))
                    .await
                    .is_err()
                {
                    guard.done = true;
                    return Some((Err(body_error()), guard));
                }
                Some((Ok(bytes), guard))
            }
            Some(Err(error)) => {
                guard.done = true;
                Some((Err(error), guard))
            }
            None => {
                guard.done = true;
                drop(guard);
                None
            }
        }
    });
    Ok(TunnelResponse {
        status,
        headers,
        body: Body::from_stream(stream),
    })
}
