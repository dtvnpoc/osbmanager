//! Live updates end to end: browser socket auth, status feed fan-out, on-demand
//! events socket with single-use tickets, and event filtering per session.

use futures_util::{SinkExt, StreamExt};
use osbmanager::{
    routes,
    state::{AppConfig, AppState},
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const EMAIL: &str = "admin@example.com";
const PASSWORD: &str = "correct horse battery staple";

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

struct Harness {
    base: String,
    http: reqwest::Client,
    _dir: tempfile::TempDir,
}

impl Harness {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let config = AppConfig {
            public_url: base.clone(),
            sandbox_root: "/sandbox".into(),
            sandbox_manager_url: base.clone(),
            sandbox_image: "unused".into(),
            sandbox_add_host: None,
            sandbox_network: "osb-sandboxes".into(),
            manager_container: None,
        };
        let state = AppState::open(
            &dir.path().join("manager.duckdb"),
            Some(EMAIL.into()),
            Some(PASSWORD.into()),
            config,
        )
        .unwrap();
        let app = routes::router().with_state(state);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            base,
            http: reqwest::Client::new(),
            _dir: dir,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    fn ws(&self, path: &str) -> String {
        format!("{}{path}", self.base.replace("http", "ws"))
    }

    async fn login(&self) -> String {
        let response: Value = self
            .http
            .post(self.url("/api/login"))
            .json(&json!({ "email": EMAIL, "password": PASSWORD }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        response["token"].as_str().unwrap().to_owned()
    }

    async fn enroll(&self, admin: &str) -> String {
        let device: Value = self
            .http
            .post(self.url("/oauth/device/code"))
            .form(&[
                ("client_id", "osbplugin"),
                ("name", "live"),
                ("location", "/p"),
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
        tokio::time::sleep(Duration::from_millis(5_100)).await;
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
        issued["access_token"].as_str().unwrap().to_owned()
    }

    async fn client_socket(&self, token: &str) -> Socket {
        let mut request = self.ws("/ws/client").into_client_request().unwrap();
        let headers = request.headers_mut();
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        headers.insert("x-osb-plugin", "0.2.8".parse().unwrap());
        headers.insert("x-osb-events", "1".parse().unwrap());
        tokio_tungstenite::connect_async(request).await.unwrap().0
    }

    async fn events_socket(&self, token: &str, ticket: &str) -> Result<Socket, ()> {
        let mut request = self.ws("/ws/client/events").into_client_request().unwrap();
        let headers = request.headers_mut();
        headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
        headers.insert("x-osb-ticket", ticket.parse().unwrap());
        tokio_tungstenite::connect_async(request)
            .await
            .map(|(s, _)| s)
            .map_err(|_| ())
    }

    async fn browser(&self, admin: &str) -> Socket {
        let (mut socket, _) = tokio_tungstenite::connect_async(self.ws("/ws/ui"))
            .await
            .unwrap();
        send(&mut socket, json!({ "type": "auth", "token": admin })).await;
        assert_eq!(next_of(&mut socket, "ready").await["type"], "ready");
        socket
    }
}

async fn send(socket: &mut Socket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

/// Next JSON frame whose type is `kind`, skipping others.
async fn next_of(socket: &mut Socket, kind: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            match socket.next().await.expect("closed").expect("error") {
                Message::Text(text) => {
                    let value: Value = serde_json::from_str(&text).unwrap();
                    if value["type"] == kind {
                        break value;
                    }
                }
                _ => continue,
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no {kind} frame"))
}

async fn close_code(socket: &mut Socket) -> Option<u16> {
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Close(frame))) => break frame.map(|f| u16::from(f.code)),
                None | Some(Err(_)) => break None,
                _ => continue,
            }
        }
    })
    .await
    .expect("socket stayed open")
}

#[tokio::test]
async fn browser_socket_requires_an_admin_token_frame() {
    let harness = Harness::start().await;
    let (mut socket, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui"))
        .await
        .unwrap();
    send(
        &mut socket,
        json!({ "type": "auth", "token": "f".repeat(64) }),
    )
    .await;
    assert_eq!(close_code(&mut socket).await, Some(4401));

    let (mut silent, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui"))
        .await
        .unwrap();
    assert_eq!(
        close_code(&mut silent).await,
        Some(4401),
        "5 s auth timeout"
    );
}

#[tokio::test]
async fn browser_socket_runs_rpcs_with_the_same_checks_as_http() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let (mut socket, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui"))
        .await
        .unwrap();
    send(&mut socket, json!({ "type": "auth", "token": admin })).await;
    let ready = next_of(&mut socket, "ready").await;
    assert_eq!(ready["rpc"], true);

    // Not on the allowlist: rejected before anything is sent to a client.
    send(
        &mut socket,
        json!({ "type": "rpc", "id": "a", "client": "c1", "method": "shell.exec", "params": {} }),
    )
    .await;
    let reply = next_of(&mut socket, "rpc").await;
    assert_eq!(reply["id"], "a");
    assert_eq!(reply["status"], 400);

    // Allowed method, unknown client: the bridge's own answer, matched by id.
    send(
        &mut socket,
        json!({ "type": "rpc", "id": 7, "client": "nope", "method": "sessions.list" }),
    )
    .await;
    let reply = next_of(&mut socket, "rpc").await;
    assert_eq!(reply["id"], 7);
    assert!(
        reply["status"].as_u64().is_some_and(|s| s >= 400),
        "{reply}"
    );
    assert!(reply.get("result").is_none());

    // No id: ignored (no answer can be matched); the socket stays usable.
    send(
        &mut socket,
        json!({ "type": "rpc", "client": "nope", "method": "sessions.list" }),
    )
    .await;
    send(
        &mut socket,
        json!({ "type": "rpc", "id": "b", "client": "", "method": "sessions.list" }),
    )
    .await;
    let reply = next_of(&mut socket, "rpc").await;
    assert_eq!(
        (reply["id"].as_str(), reply["status"].as_u64()),
        (Some("b"), Some(400))
    );
}

#[tokio::test]
async fn vscode_needs_the_admin_and_a_cookie_for_that_sandbox() {
    let harness = Harness::start().await;
    let id = "2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10";
    let no_redirect = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    let open = no_redirect
        .post(harness.url(&format!("/api/sandboxes/{id}/code")))
        .send()
        .await
        .unwrap();
    assert_eq!(open.status(), 401);

    for path in ["/", "/static/x.js"] {
        let page = no_redirect
            .get(harness.url(&format!("/sandbox/{id}/code{path}")))
            .header("cookie", "osb_code=9999999999.00; vscode-tkn=guess")
            .send()
            .await
            .unwrap();
        assert_eq!(page.status(), 403, "{path}");
    }
    let bare = no_redirect
        .get(harness.url(&format!("/sandbox/{id}/code")))
        .send()
        .await
        .unwrap();
    assert_eq!(bare.status(), 307);
    assert_eq!(
        bare.headers()["location"],
        format!("/sandbox/{id}/code/").as_str()
    );
    let unknown = no_redirect
        .get(harness.url("/sandbox/not-a-uuid/code/"))
        .send()
        .await
        .unwrap();
    assert_eq!(unknown.status(), 404);

    // Admins get a cookie only for sandboxes that exist.
    let admin = harness.login().await;
    let missing = no_redirect
        .post(harness.url(&format!("/api/sandboxes/{id}/code")))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap();
    assert!(missing.headers().get("set-cookie").is_none());
    assert_ne!(missing.status(), 200);
}

#[tokio::test]
async fn status_feed_watch_tickets_and_filtered_events() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let token = harness.enroll(&admin).await;
    let mut control = harness.client_socket(&token).await;
    let mut browser = harness.browser(&admin).await;
    let clients: Vec<Value> = harness
        .http
        .get(harness.url("/api/clients"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let client = clients[0]["id"].as_str().unwrap().to_owned();

    // Status from the plugin reaches the browser, sanitized.
    send(
        &mut control,
        json!({ "type": "status", "full": true, "sessions": [
            { "id": "s1", "title": "One", "state": "busy", "pending": { "permissions": 1 }, "secret": "x" }
        ] }),
    )
    .await;
    let status = next_of(&mut browser, "status").await;
    assert_eq!(status["client"], client.as_str());
    assert_eq!(status["sessions"][0]["state"], "busy");
    assert!(status["sessions"][0].get("secret").is_none());

    // A catalog change (plugins, models, MCP loaded later) reaches viewers
    // as a bare hint; anything else in the frame stays behind.
    send(
        &mut control,
        json!({ "type": "catalog", "models": ["leak"] }),
    )
    .await;
    let catalog = next_of(&mut browser, "catalog").await;
    assert_eq!(
        catalog,
        json!({ "type": "catalog", "client": client.as_str() })
    );

    // Watching a session sends the plugin a watch frame with a ticket.
    send(
        &mut browser,
        json!({ "type": "watch", "client": client, "sessions": ["s1"] }),
    )
    .await;
    let watch = next_of(&mut control, "watch").await;
    assert_eq!(watch["sessions"], json!(["s1"]));
    let ticket = watch["ticket"].as_str().unwrap().to_owned();

    assert!(harness.events_socket(&token, "wrong").await.is_err());
    let mut events = harness.events_socket(&token, &ticket).await.unwrap();
    assert!(
        harness.events_socket(&token, &ticket).await.is_err(),
        "tickets are single use"
    );

    send(
        &mut events,
        json!({ "type": "events", "events": [
            { "type": "session.text.delta", "seq": 1, "data": { "sessionID": "s1", "delta": "hi" } },
            { "type": "session.text.delta", "seq": 2, "data": { "sessionID": "other", "delta": "no" } }
        ] }),
    )
    .await;
    let forwarded = next_of(&mut browser, "events").await;
    let list = forwarded["events"].as_array().unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["data"]["delta"], "hi");

    send(&mut events, json!({ "type": "gap" })).await;
    assert_eq!(
        next_of(&mut browser, "gap").await["client"],
        client.as_str()
    );

    // A dropped events socket gets a fresh ticket without another browser watch.
    events.close(None).await.unwrap();
    let retry = next_of(&mut control, "watch").await;
    assert_eq!(retry["sessions"], json!(["s1"]));
    assert_ne!(retry["ticket"], ticket);
    let mut events = harness
        .events_socket(&token, retry["ticket"].as_str().unwrap())
        .await
        .unwrap();
    send(&mut events, json!({"type":"gap"})).await;
    next_of(&mut browser, "gap").await;
    send(
        &mut browser,
        json!({"type":"watch","client":client,"sessions":["s2"]}),
    )
    .await;
    let update = next_of(&mut control, "watch").await;
    assert_eq!(update["sessions"], json!(["s2"]));
    assert!(
        update.get("ticket").is_none(),
        "reuse a healthy events socket"
    );

    // The client going away clears its status for browsers.
    control.close(None).await.unwrap();
    let cleared = loop {
        let frame = next_of(&mut browser, "status").await;
        if frame["full"] == true && frame["sessions"].as_array().unwrap().is_empty() {
            break frame;
        }
    };
    assert_eq!(cleared["client"], client.as_str());
    let mut control = harness.client_socket(&token).await;
    let restored = next_of(&mut control, "watch").await;
    assert_eq!(restored["sessions"], json!(["s2"]));
    assert!(harness
        .events_socket(&token, restored["ticket"].as_str().unwrap())
        .await
        .is_ok());
}

#[tokio::test]
async fn terminal_ticket_is_one_use_and_scoped_to_a_live_client() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let token = harness.enroll(&admin).await;
    let mut control = harness.client_socket(&token).await;
    let clients: Vec<Value> = harness
        .http
        .get(harness.url("/api/clients"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let id = clients[0]["id"].as_str().unwrap();
    let (mut browser, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui/pty"))
        .await
        .unwrap();
    send(&mut browser, json!({"type":"open","token":admin,"clientID":id,"ptyID":"pty_test","directory":"/project","cursor":7})).await;
    let open = next_of(&mut control, "pty.open").await;
    assert_eq!(open["cursor"], 7);
    assert_eq!(open["ptyID"], "pty_test");
    let ticket = open["ticket"].as_str().unwrap();
    let request = |path: &str, bearer: &str| {
        let mut req = harness.ws(path).into_client_request().unwrap();
        req.headers_mut()
            .insert("authorization", format!("Bearer {bearer}").parse().unwrap());
        req.headers_mut()
            .insert("x-osb-ticket", ticket.parse().unwrap());
        req
    };
    assert!(
        tokio_tungstenite::connect_async(request("/ws/client/pty", &"f".repeat(64)))
            .await
            .is_err()
    );
    assert!(
        tokio_tungstenite::connect_async(request("/ws/client/session-log", &token))
            .await
            .is_err(),
        "ticket is bound to its route"
    );
    let (mut agent, _) = tokio_tungstenite::connect_async(request("/ws/client/pty", &token))
        .await
        .unwrap();
    assert!(
        tokio_tungstenite::connect_async(request("/ws/client/pty", &token))
            .await
            .is_err()
    );
    send(&mut agent, json!({"type":"ready"})).await;
    next_of(&mut browser, "ready").await;
    send(&mut browser, json!({"type":"input","data":"abc\r"})).await;
    assert_eq!(next_of(&mut agent, "input").await["data"], "abc\r");
    send(&mut browser, json!({"type":"resize","cols":55,"rows":14})).await;
    assert_eq!(next_of(&mut agent, "resize").await["cols"], 55);
    send(
        &mut agent,
        json!({"type":"output","data":"hello","cursor":12}),
    )
    .await;
    assert_eq!(next_of(&mut browser, "output").await["cursor"], 12);
    let (mut log, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui/session-log"))
        .await
        .unwrap();
    send(
        &mut log,
        json!({"type":"open","token":admin,"clientID":id,"sessionID":"ses_test","after":7}),
    )
    .await;
    let log_open = next_of(&mut control, "session-log.open").await;
    assert_eq!(log_open["after"], 7);
    let mut log_request = request("/ws/client/session-log", &token);
    log_request.headers_mut().insert(
        "x-osb-ticket",
        log_open["ticket"].as_str().unwrap().parse().unwrap(),
    );
    let (mut log_agent, _) = tokio_tungstenite::connect_async(log_request).await.unwrap();
    send(
        &mut log_agent,
        json!({"type":"event","name":"session.renamed","seq":8,"data":{"title":"Renamed"}}),
    )
    .await;
    assert_eq!(next_of(&mut log, "event").await["seq"], 8);
    send(&mut log, json!({"type":"input","data":"not accepted"})).await;
    assert_eq!(close_code(&mut log).await, Some(1008));
    let (mut raw, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui/events"))
        .await
        .unwrap();
    send(&mut raw, json!({"type":"open","token":admin,"clientID":id})).await;
    let raw_open = next_of(&mut control, "raw-events.open").await;
    assert_eq!(
        raw_open.as_object().unwrap().len(),
        2,
        "no filters or upstream URL"
    );
    let mut raw_request = request("/ws/client/raw-events", &token);
    raw_request.headers_mut().insert(
        "x-osb-ticket",
        raw_open["ticket"].as_str().unwrap().parse().unwrap(),
    );
    let (mut raw_agent, _) = tokio_tungstenite::connect_async(raw_request.clone())
        .await
        .unwrap();
    assert!(tokio_tungstenite::connect_async(raw_request).await.is_err());
    for directory in ["/a", "/b"] {
        let event = json!({"type":"event","name":"session.created","data":{"type":"session.created","location":{"directory":directory}}});
        send(&mut raw_agent, event.clone()).await;
        assert_eq!(next_of(&mut raw, "event").await, event);
    }
    let (mut tunnel, _) = tokio_tungstenite::connect_async(harness.ws("/ws/ui/browser-tunnel"))
        .await
        .unwrap();
    send(&mut tunnel, json!({"type":"open","token":admin,"clientID":id,"sessionID":"ses_test","directory":"/test","connectionID":"connection_1","upstreamTicket":"t".repeat(43),"protocol":1})).await;
    let tunnel_open = next_of(&mut control, "browser-tunnel.open").await;
    assert_eq!(tunnel_open["sessionID"], "ses_test");
    assert_eq!(tunnel_open["upstreamTicket"], "t".repeat(43));
    let mut tunnel_request = request("/ws/client/browser-tunnel", &token);
    tunnel_request.headers_mut().insert(
        "x-osb-ticket",
        tunnel_open["ticket"].as_str().unwrap().parse().unwrap(),
    );
    let (mut tunnel_agent, _) = tokio_tungstenite::connect_async(tunnel_request)
        .await
        .unwrap();
    send(&mut tunnel_agent, json!({"type":"ready"})).await;
    next_of(&mut tunnel, "ready").await;
    tunnel
        .send(Message::Binary(vec![1, 2, 3].into()))
        .await
        .unwrap();
    let bytes = tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            match tunnel_agent.next().await.unwrap().unwrap() {
                Message::Binary(bytes) => break bytes,
                Message::Ping(_) | Message::Pong(_) => (),
                other => panic!("unexpected tunnel frame: {other:?}"),
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(&bytes[..], &[1, 2, 3]);
    send(
        &mut tunnel,
        json!({"type":"input","data":"not a native frame"}),
    )
    .await;
    assert_eq!(close_code(&mut tunnel).await, Some(1008));
    let logged_out = harness
        .http
        .post(harness.url("/api/logout"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap();
    assert!(logged_out.status().is_success());
    assert_eq!(close_code(&mut browser).await, Some(4401));
    assert_eq!(close_code(&mut raw).await, Some(4401));
}
