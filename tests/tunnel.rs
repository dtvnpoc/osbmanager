//! The unified-API tunnel against a fake plugin over real sockets
//! (docs/unified-api.md, "Transport to computers: plugin tunnel").

use axum::{
    body::Body,
    http::{Method, StatusCode},
};
use futures_util::{SinkExt, StreamExt};
use osbmanager::{
    routes,
    state::{AppConfig, AppState},
    tunnel::{self, TunnelRequest, TunnelResponse},
};
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{mpsc, Mutex},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, Message},
    MaybeTlsStream, WebSocketStream,
};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

const EMAIL: &str = "admin@example.com";
const PASSWORD: &str = "correct horse battery staple";
const WINDOW: usize = 256 * 1024;

struct Harness {
    base: String,
    state: AppState,
    http: reqwest::Client,
    _dir: tempfile::TempDir,
}

impl Harness {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let state = AppState::open(
            &dir.path().join("manager.duckdb"),
            Some(EMAIL.into()),
            Some(PASSWORD.into()),
            AppConfig {
                public_url: base.clone(),
                sandbox_root: "/sandbox".into(),
                sandbox_manager_url: base.clone(),
                sandbox_image: "unused".into(),
                sandbox_add_host: None,
                sandbox_network: "osb-sandboxes".into(),
                manager_container: None,
            },
        )
        .unwrap();
        let app = routes::router().with_state(state.clone());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            base,
            state,
            http: reqwest::Client::new(),
            _dir: dir,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    /// Enrolls a client through the device flow: (client id, token).
    async fn enroll(&self) -> (String, String) {
        let login: Value = self
            .http
            .post(self.url("/api/login"))
            .json(&json!({ "email": EMAIL, "password": PASSWORD }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let admin = login["token"].as_str().unwrap();
        let device: Value = self
            .http
            .post(self.url("/oauth/device/code"))
            .form(&[
                ("client_id", "osbplugin"),
                ("name", "pc"),
                ("location", "/home/u"),
            ])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        self.http
            .post(self.url("/api/devices/approve"))
            .bearer_auth(admin)
            .json(&json!({ "user_code": device["user_code"] }))
            .send()
            .await
            .unwrap();
        sleep(Duration::from_millis(5_100)).await;
        let issued: Value = self
            .http
            .post(self.url("/oauth/token"))
            .form(&[
                ("client_id", "osbplugin"),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", device["device_code"].as_str().unwrap()),
            ])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        (
            issued["client_id"].as_str().unwrap().to_owned(),
            issued["access_token"].as_str().unwrap().to_owned(),
        )
    }

    async fn control(&self, token: &str, tunnel: bool) -> Socket {
        let mut request = format!("{}/ws/client", self.base.replace("http", "ws"))
            .into_client_request()
            .unwrap();
        let headers = request.headers_mut();
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        headers.insert("x-osb-events", "1".parse().unwrap());
        if tunnel {
            headers.insert("x-osb-tunnel", "1".parse().unwrap());
        }
        let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        socket
    }

    async fn dial(&self, token: &str, ticket: Option<&str>) -> Result<Socket, u16> {
        let mut request = format!("{}/ws/client/tunnel", self.base.replace("http", "ws"))
            .into_client_request()
            .unwrap();
        let headers = request.headers_mut();
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        if let Some(ticket) = ticket {
            headers.insert("x-osb-ticket", ticket.parse().unwrap());
        }
        match tokio_tungstenite::connect_async(request).await {
            Ok((socket, _)) => Ok(socket),
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                Err(response.status().as_u16())
            }
            Err(error) => panic!("{error}"),
        }
    }
}

#[derive(Debug, Clone)]
struct Frame {
    stream: u32,
    kind: u8,
    payload: Vec<u8>,
}

fn encode(stream: u32, kind: u8, payload: &[u8]) -> Message {
    let mut data = stream.to_be_bytes().to_vec();
    data.push(kind);
    data.extend_from_slice(payload);
    Message::Binary(data.into())
}

fn decode(message: Message) -> Option<Frame> {
    let Message::Binary(data) = message else {
        return None;
    };
    Some(Frame {
        stream: u32::from_be_bytes(data[..4].try_into().unwrap()),
        kind: data[4],
        payload: data[5..].to_vec(),
    })
}

/// A plugin whose control socket answers `tunnel.open` by dialling the
/// tunnel. Frames from the manager arrive on `frames`; `send` writes back.
struct Plugin {
    frames: mpsc::UnboundedReceiver<Frame>,
    send: mpsc::UnboundedSender<Message>,
    opens: Arc<AtomicUsize>,
    control: Arc<Mutex<Option<Socket>>>,
}

async fn plugin(h: &Harness, token: &str) -> Plugin {
    plugin_accepting(h, token, None).await
}

/// `window`: the DATA window the plugin names when it dials (0.2.131+).
async fn plugin_accepting(h: &Harness, token: &str, window: Option<usize>) -> Plugin {
    let mut control = h.control(token, true).await;
    let (frames_tx, frames) = mpsc::unbounded_channel();
    let (send, mut outgoing) = mpsc::unbounded_channel::<Message>();
    let opens = Arc::new(AtomicUsize::new(0));
    let (ticket_tx, mut tickets) = mpsc::unbounded_channel::<String>();
    // Wait for the settings snapshot so the socket is registered.
    let first = timeout(Duration::from_secs(5), control.next())
        .await
        .unwrap();
    assert!(first.is_some());
    let control = Arc::new(Mutex::new(Some(control)));
    {
        let control = control.clone();
        let opens = opens.clone();
        tokio::spawn(async move {
            loop {
                let message = {
                    let mut guard = control.lock().await;
                    let Some(socket) = guard.as_mut() else { return };
                    match timeout(Duration::from_millis(50), socket.next()).await {
                        Ok(Some(Ok(message))) => message,
                        Ok(_) => return,
                        Err(_) => continue,
                    }
                };
                if let Message::Text(text) = message {
                    let value: Value = serde_json::from_str(&text).unwrap_or_default();
                    if value["type"] == "tunnel.open" {
                        opens.fetch_add(1, Ordering::SeqCst);
                        let _ = ticket_tx.send(value["ticket"].as_str().unwrap().to_owned());
                    }
                }
            }
        });
    }
    let base = h.base.clone();
    let token = token.to_owned();
    // This fake plugin serves the first tunnel only.
    tokio::spawn(async move {
        if let Some(ticket) = tickets.recv().await {
            let mut request = format!("{}/ws/client/tunnel", base.replace("http", "ws"))
                .into_client_request()
                .unwrap();
            let headers = request.headers_mut();
            headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
            headers.insert("x-osb-ticket", ticket.parse().unwrap());
            if let Some(window) = window {
                headers.insert("x-osb-tunnel-window", window.into());
            }
            let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
            let (mut sink, mut source) = socket.split();
            let frames_tx = frames_tx.clone();
            tokio::spawn(async move {
                while let Some(Ok(message)) = source.next().await {
                    if let Some(frame) = decode(message) {
                        let _ = frames_tx.send(frame);
                    }
                }
                // Marks the tunnel socket closing.
                let _ = frames_tx.send(Frame {
                    stream: u32::MAX,
                    kind: 0,
                    payload: vec![],
                });
            });
            while let Some(message) = outgoing.recv().await {
                if sink.send(message).await.is_err() {
                    break;
                }
            }
        }
    });
    Plugin {
        frames,
        send,
        opens,
        control,
    }
}

impl Plugin {
    async fn next(&mut self) -> Frame {
        timeout(Duration::from_secs(10), self.frames.recv())
            .await
            .expect("timed out waiting for a frame")
            .expect("tunnel closed")
    }

    /// The next frame that is not CREDIT.
    async fn next_non_credit(&mut self) -> Frame {
        loop {
            let frame = self.next().await;
            if frame.kind != 6 {
                return frame;
            }
        }
    }

    fn respond(&self, stream: u32, status: u16, headers: Value) {
        let head = json!({ "status": status, "headers": headers }).to_string();
        self.send.send(encode(stream, 2, head.as_bytes())).unwrap();
    }

    fn data(&self, stream: u32, bytes: &[u8]) {
        self.send.send(encode(stream, 3, bytes)).unwrap();
    }

    fn end(&self, stream: u32) {
        self.send.send(encode(stream, 4, &[])).unwrap();
    }
}

fn get(path: &str) -> TunnelRequest {
    TunnelRequest {
        method: Method::GET,
        path: path.into(),
        headers: vec![("accept".into(), "application/json".into())],
        body: None,
    }
}

async fn read_all(response: TunnelResponse) -> Result<Vec<u8>, String> {
    axum::body::to_bytes(response.body, usize::MAX)
        .await
        .map(|b| b.to_vec())
        .map_err(|e| e.to_string())
}

#[tokio::test]
async fn get_round_trip_and_one_shared_tunnel() {
    let h = Harness::start().await;
    let (client, token) = h.enroll().await;
    let mut p = plugin(&h, &token).await;

    let state = h.state.clone();
    let id = client.clone();
    let first = tokio::spawn(async move { tunnel::request(&state, &id, get("/api/info")).await });
    let state = h.state.clone();
    let id = client.clone();
    let second =
        tokio::spawn(async move { tunnel::request(&state, &id, get("/api/session?x=1")).await });

    let mut seen = Vec::new();
    for _ in 0..2 {
        let request = p.next().await;
        assert_eq!(request.kind, 1);
        let head: Value = serde_json::from_slice(&request.payload).unwrap();
        assert_eq!(head["method"], "GET");
        assert_eq!(head["body"], false);
        assert_eq!(head["upgrade"], false);
        assert_eq!(head["headers"], json!([["accept", "application/json"]]));
        seen.push((request.stream, head["path"].as_str().unwrap().to_owned()));
    }
    for (stream, path) in &seen {
        p.respond(*stream, 200, json!([["content-type", "application/json"]]));
        p.data(*stream, json!({ "path": path }).to_string().as_bytes());
        p.end(*stream);
    }
    for (task, path) in [(first, "/api/info"), (second, "/api/session?x=1")] {
        let response = task
            .await
            .unwrap()
            .unwrap_or_else(|_| panic!("request failed"));
        assert_eq!(response.status, StatusCode::OK);
        assert_eq!(
            response.headers,
            vec![("content-type".to_owned(), "application/json".to_owned())]
        );
        let body: Value = serde_json::from_slice(&read_all(response).await.unwrap()).unwrap();
        assert_eq!(body["path"], path);
    }
    assert_eq!(p.opens.load(Ordering::SeqCst), 1, "one tunnel for both");
    let mut ids: Vec<u32> = seen.iter().map(|(s, _)| *s).collect();
    ids.sort();
    assert_eq!(ids, [1, 2]);
}

#[tokio::test]
async fn upload_uses_the_window_the_plugin_accepts() {
    let big = 2 * 1024 * 1024;
    // Never more than the manager's own limit.
    for (asked, expected) in [(big, big), (big * 8, big), (1, WINDOW)] {
        let h = Harness::start().await;
        let (client, token) = h.enroll().await;
        let mut p = plugin_accepting(&h, &token, Some(asked)).await;
        let state = h.state.clone();
        let task = tokio::spawn(async move {
            tunnel::request(
                &state,
                &client,
                TunnelRequest {
                    method: Method::POST,
                    path: "/api/experimental/fs/write".into(),
                    headers: vec![],
                    body: Some(Body::from(vec![7u8; big * 2])),
                },
            )
            .await
        });
        p.next().await;
        let mut received = 0;
        while let Ok(Some(frame)) = timeout(Duration::from_millis(500), p.frames.recv()).await {
            received += frame.payload.len();
        }
        assert_eq!(received, expected, "asked for {asked}");
        task.abort();
    }
}

#[tokio::test]
async fn large_upload_waits_for_credit() {
    let h = Harness::start().await;
    let (client, token) = h.enroll().await;
    let mut p = plugin(&h, &token).await;
    let total = 600 * 1024;
    let state = h.state.clone();
    let task = tokio::spawn(async move {
        tunnel::request(
            &state,
            &client,
            TunnelRequest {
                method: Method::POST,
                path: "/api/experimental/fs/write".into(),
                headers: vec![],
                body: Some(Body::from(vec![7u8; total])),
            },
        )
        .await
    });
    let request = p.next().await;
    let head: Value = serde_json::from_slice(&request.payload).unwrap();
    assert_eq!(head["body"], true);
    let stream = request.stream;

    let mut received = 0;
    while let Ok(Some(frame)) = timeout(Duration::from_millis(300), p.frames.recv()).await {
        assert_eq!(frame.kind, 3);
        assert!(frame.payload.len() <= 64 * 1024);
        received += frame.payload.len();
    }
    assert_eq!(received, WINDOW, "stops at the window without credit");
    let mut credited = 0;
    let mut ended = false;
    while !ended {
        if received > credited {
            p.send
                .send(encode(
                    stream,
                    6,
                    &((received - credited) as u32).to_be_bytes(),
                ))
                .unwrap();
            credited = received;
        }
        let frame = p.next().await;
        match frame.kind {
            3 => received += frame.payload.len(),
            4 => ended = true,
            other => panic!("unexpected kind {other}"),
        }
    }
    assert_eq!(received, total);
    p.respond(stream, 204, json!([]));
    p.end(stream);
    let response = task
        .await
        .unwrap()
        .unwrap_or_else(|_| panic!("upload failed"));
    assert_eq!(response.status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn streamed_answers_arrive_in_order_and_are_credited() {
    let h = Harness::start().await;
    let (client, token) = h.enroll().await;
    let mut p = plugin(&h, &token).await;
    let state = h.state.clone();
    let task =
        tokio::spawn(async move { tunnel::request(&state, &client, get("/api/event")).await });
    let stream = p.next().await.stream;
    p.respond(stream, 200, json!([["content-type", "text/event-stream"]]));
    let response = task.await.unwrap().unwrap_or_else(|_| panic!("no answer"));
    let mut body = response.body.into_data_stream();
    for n in 0..3 {
        let chunk = format!("data: {{\"n\":{n}}}\n\n");
        p.data(stream, chunk.as_bytes());
        let read = timeout(Duration::from_secs(5), body.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(read, chunk.as_bytes());
        let credit = p.next().await;
        assert_eq!((credit.stream, credit.kind), (stream, 6));
        assert_eq!(
            u32::from_be_bytes(credit.payload.try_into().unwrap()) as usize,
            chunk.len()
        );
        sleep(Duration::from_millis(100)).await;
    }
    p.end(stream);
    assert!(timeout(Duration::from_secs(5), body.next())
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn resets_end_streams_both_ways() {
    let h = Harness::start().await;
    let (client, token) = h.enroll().await;
    let mut p = plugin(&h, &token).await;

    // The plugin resets mid-body: the body fails.
    let state = h.state.clone();
    let id = client.clone();
    let task = tokio::spawn(async move { tunnel::request(&state, &id, get("/api/a")).await });
    let stream = p.next().await.stream;
    p.respond(stream, 200, json!([]));
    let response = task.await.unwrap().unwrap_or_else(|_| panic!("no answer"));
    p.data(stream, b"partial");
    p.send.send(encode(stream, 5, b"unavailable")).unwrap();
    assert!(read_all(response).await.is_err());

    // The plugin refuses a request before answering: 404 for blocked routes.
    let state = h.state.clone();
    let id = client.clone();
    let task = tokio::spawn(async move { tunnel::request(&state, &id, get("/api/pair")).await });
    let stream = p.next_non_credit().await.stream;
    p.send.send(encode(stream, 5, b"blocked")).unwrap();
    let error = task.await.unwrap().err().expect("refused");
    assert_eq!(error.status(), StatusCode::NOT_FOUND);

    // The HTTP client goes away: the plugin hears RESET for that stream.
    let state = h.state.clone();
    let id = client.clone();
    let task = tokio::spawn(async move { tunnel::request(&state, &id, get("/api/event")).await });
    let stream = p.next_non_credit().await.stream;
    p.respond(stream, 200, json!([]));
    let response = task.await.unwrap().unwrap_or_else(|_| panic!("no answer"));
    drop(response);
    let reset = p.next_non_credit().await;
    assert_eq!((reset.stream, reset.kind), (stream, 5));
    assert_eq!(reset.payload, b"cancelled");

    // Too much unread data breaks the window: the stream is reset.
    let state = h.state.clone();
    let task = tokio::spawn(async move { tunnel::request(&state, &client, get("/api/big")).await });
    let stream = p.next_non_credit().await.stream;
    p.respond(stream, 200, json!([]));
    let response = task.await.unwrap().unwrap_or_else(|_| panic!("no answer"));
    for _ in 0..5 {
        p.data(stream, &[1u8; 64 * 1024]);
    }
    let reset = p.next_non_credit().await;
    assert_eq!((reset.stream, reset.kind), (stream, 5));
    assert_eq!(reset.payload, b"flow_control");
    assert!(read_all(response).await.is_err());
}

#[tokio::test]
async fn going_offline_fails_requests_and_closes_the_tunnel() {
    let h = Harness::start().await;
    let (client, token) = h.enroll().await;
    let mut p = plugin(&h, &token).await;
    let state = h.state.clone();
    let id = client.clone();
    let task = tokio::spawn(async move { tunnel::request(&state, &id, get("/api/slow")).await });
    p.next().await;
    // Close the control socket: the client goes offline.
    let socket = p.control.lock().await.take().unwrap();
    drop(socket);
    let error = timeout(Duration::from_secs(10), task)
        .await
        .unwrap()
        .unwrap()
        .err()
        .expect("request fails");
    assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
    // The tunnel socket closes too.
    let closed = timeout(Duration::from_secs(10), async {
        while let Some(frame) = p.frames.recv().await {
            if frame.stream == u32::MAX {
                break;
            }
        }
    })
    .await;
    assert!(closed.is_ok());
    let again = tunnel::request(&h.state, &client, get("/api/info")).await;
    assert_eq!(
        again.err().unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[tokio::test]
async fn tunnel_needs_a_ticket_and_plugin_support() {
    let h = Harness::start().await;
    let (client, token) = h.enroll().await;
    let _control = h.control(&token, false).await;
    sleep(Duration::from_millis(300)).await;
    assert_eq!(h.dial(&token, None).await.err(), Some(401));
    assert_eq!(h.dial(&token, Some(&"a".repeat(64))).await.err(), Some(401));
    assert_eq!(h.dial("nope", Some(&"a".repeat(64))).await.err(), Some(401));
    let started = std::time::Instant::now();
    let error = tunnel::request(&h.state, &client, get("/api/info"))
        .await
        .err()
        .unwrap();
    assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(started.elapsed() < Duration::from_secs(1));
    let error = tunnel::request(&h.state, "unknown", get("/api/info"))
        .await
        .err()
        .unwrap();
    assert_eq!(error.status(), StatusCode::SERVICE_UNAVAILABLE);
}
