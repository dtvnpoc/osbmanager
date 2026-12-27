//! End-to-end test of the manager over real HTTP and WebSocket connections:
//! admin login, OAuth device enrollment, client socket, settings push and
//! acknowledgement, remote RPC round trip, and revocation.

use futures_util::{SinkExt, StreamExt};
use osbmanager::{
    compression::{self, Codec},
    routes,
    state::{AppConfig, AppState},
};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

const EMAIL: &str = "admin@example.com";
const PASSWORD: &str = "correct horse battery staple";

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

    async fn token_poll(&self, device_code: &str) -> (reqwest::StatusCode, Value) {
        let response = self
            .http
            .post(self.url("/oauth/token"))
            .form(&[
                ("client_id", "osbplugin"),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", device_code),
            ])
            .send()
            .await
            .unwrap();
        let status = response.status();
        (status, response.json().await.unwrap())
    }
}

#[tokio::test]
async fn admin_routes_require_a_session() {
    let harness = Harness::start().await;

    let status = harness
        .http
        .get(harness.url("/api/clients"))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(status, 401);

    let setup: Value = harness
        .http
        .get(harness.url("/api/setup"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(setup["required"], false);

    let wrong = harness
        .http
        .post(harness.url("/api/login"))
        .json(&json!({ "email": EMAIL, "password": "not the password" }))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(wrong, 401);
}

#[tokio::test]
async fn setup_codes_approve_once_and_resist_guessing() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let enroll = |code: String| {
        let http = harness.http.clone();
        let url = harness.url("/oauth/device/code");
        async move {
            let response = http
                .post(url)
                .form(&[
                    ("client_id", "osbplugin"),
                    ("name", "desk"),
                    ("location", "/home/me"),
                    ("setup_code", code.as_str()),
                ])
                .send()
                .await
                .unwrap();
            let status = response.status();
            (status, response.json::<Value>().await.unwrap())
        }
    };
    let new_code = || async {
        let response = harness
            .http
            .post(harness.url("/api/devices/setup-code"))
            .bearer_auth(&admin)
            .send()
            .await
            .unwrap();
        assert_eq!(response.headers()["cache-control"], "no-store");
        let body: Value = response.json().await.unwrap();
        body["code"].as_str().unwrap().to_owned()
    };

    // Only the admin makes codes.
    let anonymous = harness
        .http
        .post(harness.url("/api/devices/setup-code"))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(anonymous, 401);

    // A valid code: a client token right away, nothing waiting for approval.
    let code = new_code().await;
    assert!(
        code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit()),
        "{code}"
    );
    let (status, issued) = enroll(code.clone()).await;
    assert_eq!(status, 200, "{issued}");
    let token = issued["access_token"].as_str().unwrap();
    assert_eq!(token.len(), 64);
    let clients: Value = harness
        .http
        .get(harness.url("/api/clients"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clients[0]["name"], "desk");
    let pending: Value = harness
        .http
        .get(harness.url("/api/devices/pending"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pending, json!([]));

    // Single use.
    let (status, again) = enroll(code).await;
    assert_eq!(status, 403);
    assert_eq!(again["error"], "invalid_setup_code");

    // Ten wrong guesses drop every live code.
    let live = new_code().await;
    for guess in 0..10 {
        let wrong = format!(
            "{:06}",
            (live.parse::<u32>().unwrap() + 1 + guess) % 1_000_000
        );
        assert_eq!(enroll(wrong).await.0, 403);
    }
    assert_eq!(enroll(live).await.0, 403);
}

#[tokio::test]
async fn device_enrollment_websocket_rpc_and_revocation() {
    let harness = Harness::start().await;
    let admin = harness.login().await;

    // The plugin starts a device authorization request.
    let device: Value = harness
        .http
        .post(harness.url("/oauth/device/code"))
        .form(&[
            ("client_id", "osbplugin"),
            ("name", "laptop"),
            ("location", "/home/me/project"),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let device_code = device["device_code"].as_str().unwrap().to_owned();
    let user_code = device["user_code"].as_str().unwrap().to_owned();
    assert!(device["verification_uri_complete"]
        .as_str()
        .unwrap()
        .ends_with(&format!("/auth/device/{user_code}")));

    // The approval page loads the request by its code (admin only).
    let page = harness
        .http
        .get(harness.url(&format!(
            "/api/devices/request/{}",
            user_code.to_lowercase()
        )))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(page, 401);
    let one: Value = harness
        .http
        .get(harness.url(&format!(
            "/api/devices/request/{}",
            user_code.to_lowercase()
        )))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(one["name"], "laptop");
    assert_eq!(one["user_code"], user_code.as_str());

    // Polling before approval is pending.
    let (status, body) = harness.token_poll(&device_code).await;
    assert_eq!(status, 400);
    assert_eq!(body["error"], "authorization_pending");

    // The admin sees the request with its real name and location.
    let pending: Value = harness
        .http
        .get(harness.url("/api/devices/pending"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pending[0]["name"], "laptop");
    assert_eq!(pending[0]["location"], "/home/me/project");

    let approved = harness
        .http
        .post(harness.url("/api/devices/approve"))
        .bearer_auth(&admin)
        .json(&json!({ "user_code": user_code }))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(approved, 204);

    // Respect the polling interval, then receive a token exactly once.
    tokio::time::sleep(Duration::from_millis(5_100)).await;
    let (status, issued) = harness.token_poll(&device_code).await;
    assert_eq!(status, 200, "{issued}");
    let client_token = issued["access_token"].as_str().unwrap().to_owned();
    let client_id = issued["client_id"].as_str().unwrap().to_owned();

    let (status, reused) = harness.token_poll(&device_code).await;
    assert_eq!(status, 400);
    assert_eq!(reused["error"], "expired_token");

    // A client token must not grant admin access.
    let forbidden = harness
        .http
        .get(harness.url("/api/clients"))
        .bearer_auth(&client_token)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(forbidden, 401);

    // The plugin connects outbound and receives the current settings.
    let mut request = format!("{}/ws/client", harness.base.replace("http", "ws"))
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("x-osb-sync", "1".parse().unwrap());
    request
        .headers_mut()
        .insert("x-osb-plugin", "0.2.0".parse().unwrap());
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {client_token}").parse().unwrap(),
    );
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();

    let first = next_json(&mut socket).await;
    assert_eq!(first["type"], "settings");
    assert_eq!(first["revision"], 0);

    // Saving settings pushes a new revision to the connected client.
    let upload: Value = harness
        .http
        .post(harness.url("/api/sync/blobs"))
        .bearer_auth(&admin)
        .body("{\"preset\":\"team\"}")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let hash = upload["sha256"].as_str().unwrap();
    let blob_url = harness.url(&format!("/api/sync/blobs/{hash}"));
    assert_eq!(
        harness
            .http
            .get(&blob_url)
            .bearer_auth(&client_token)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    let saved = harness
        .http
        .post(harness.url("/api/sync/commit"))
        .bearer_auth(&admin)
        .json(&json!({
            "base_revision": 0,"message":"Sync plugin settings",
            "profile":{"defaults":[],"custom":["oh-my-opencode-slim.jsonc"]},
            "files": [{ "path": "oh-my-opencode-slim.jsonc", "sha256":hash }],
            "logins":{"keys":[{"integration_id":"demo","key":"synthetic-secret"}]},
            "access":{"mcp":{"cammcp":{"default":"hidden","computers":{"laptop":"off"}}}}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 200);
    assert!(!saved.text().await.unwrap().contains("synthetic-secret"));

    let pushed = next_json(&mut socket).await;
    assert_eq!(pushed["type"], "settings");
    assert_eq!(pushed["revision"], 1);
    assert_eq!(pushed["files"][0]["path"], "oh-my-opencode-slim.jsonc");
    assert_eq!(pushed["credentials"], json!([]));
    // Hidden everywhere else; this computer lists it but does not start it.
    assert_eq!(pushed["mcp"], json!({ "cammcp": "off" }));
    assert_eq!(
        harness
            .http
            .get(&blob_url)
            .bearer_auth(&client_token)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "{\"preset\":\"team\"}"
    );

    socket
        .send(Message::Text(
            json!({ "type": "settings_applied", "revision": 1, "error": null })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();

    // A stale save is rejected.
    let stale = harness
        .http
        .post(harness.url("/api/sync/commit"))
        .bearer_auth(&admin)
        .json(&json!({ "base_revision":0,"message":"stale", "profile":{"defaults":[],"custom":[]},"files": [] }))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(stale, 409);

    // Remote RPC is forwarded to the client and its answer returned.
    let rpc_http = harness.http.clone();
    let rpc_url = harness.url(&format!("/api/clients/{client_id}/rpc"));
    let rpc_admin = admin.clone();
    let rpc = tokio::spawn(async move {
        rpc_http
            .post(rpc_url)
            .bearer_auth(rpc_admin)
            .json(&json!({ "method": "sessions.list", "params": {} }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    });

    let forwarded = next_json(&mut socket).await;
    assert_eq!(forwarded["type"], "request");
    assert_eq!(forwarded["method"], "sessions.list");
    socket
        .send(Message::Text(
            json!({
                "type": "response",
                "id": forwarded["id"],
                "result": [{ "id": "ses_1", "title": "Fix login", "directory": "/home/me/project" }]
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();

    let answer = rpc.await.unwrap();
    assert_eq!(answer["result"][0]["title"], "Fix login");

    // Unsupported methods never reach the client.
    let rejected = harness
        .http
        .post(harness.url(&format!("/api/clients/{client_id}/rpc")))
        .bearer_auth(&admin)
        .json(&json!({ "method": "shell.exec", "params": {} }))
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(rejected, 400);

    // The client list reflects the connection and the applied revision.
    let clients: Value = harness
        .http
        .get(harness.url("/api/clients"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clients[0]["online"], true);
    assert_eq!(clients[0]["applied_revision"], 1);
    assert_eq!(clients[0]["sync_auth"], false);
    assert_eq!(clients[0]["sync"], true);
    for method in ["sync.credentials", "sync.scan", "sync.read"] {
        let response = harness
            .http
            .post(harness.url(&format!("/api/clients/{client_id}/rpc")))
            .bearer_auth(&admin)
            .json(&json!({"method":method,"params":{}}))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 400);
    }
    assert_eq!(
        harness
            .http
            .get(harness.url("/api/sync/history/1"))
            .bearer_auth(&admin)
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        harness
            .http
            .post(harness.url("/api/sync/history/0/restore"))
            .bearer_auth(&admin)
            .json(&json!({"base_revision":1}))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    let latest: Value = harness
        .http
        .get(harness.url("/api/sync"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(latest["revision"], 1);
    assert!(!latest.to_string().contains("synthetic-secret"));

    // Revocation closes the socket and invalidates the token.
    let revoked = harness
        .http
        .delete(harness.url(&format!("/api/clients/{client_id}")))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .status();
    assert_eq!(revoked, 204);

    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match socket.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "socket stayed open after revocation");

    let mut retry = format!("{}/ws/client", harness.base.replace("http", "ws"))
        .into_client_request()
        .unwrap();
    retry.headers_mut().insert(
        "authorization",
        format!("Bearer {client_token}").parse().unwrap(),
    );
    assert!(tokio_tungstenite::connect_async(retry).await.is_err());
}

impl Harness {
    /// Enrolls a client through the device flow and returns its token.
    async fn enroll(&self, admin: &str) -> String {
        let device: Value = self
            .http
            .post(self.url("/oauth/device/code"))
            .form(&[
                ("client_id", "osbplugin"),
                ("name", "zstd"),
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
        let (_, issued) = self
            .token_poll(device["device_code"].as_str().unwrap())
            .await;
        issued["access_token"].as_str().unwrap().to_owned()
    }
}

#[tokio::test]
async fn a_plugin_retires_a_client_with_its_own_token() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let token = harness.enroll(&admin).await;
    let retire = |token: Option<&str>| {
        let request = harness.http.post(harness.url("/api/client/retire"));
        match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
        .send()
    };

    // Neither a missing token nor the admin's session retires a client.
    assert_eq!(retire(None).await.unwrap().status(), 401);
    assert_eq!(retire(Some(&admin)).await.unwrap().status(), 401);

    assert_eq!(retire(Some(&token)).await.unwrap().status(), 204);
    let clients: Value = harness
        .http
        .get(harness.url("/api/clients"))
        .bearer_auth(&admin)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clients, json!([]));
    assert_eq!(retire(Some(&token)).await.unwrap().status(), 401);
}

#[tokio::test]
async fn websocket_negotiates_the_best_compression_stream() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let token = harness.enroll(&admin).await;

    let mut request = format!("{}/ws/client", harness.base.replace("http", "ws"))
        .into_client_request()
        .unwrap();
    let headers = request.headers_mut();
    headers.insert("authorization", format!("Bearer {token}").parse().unwrap());
    headers.insert("x-osb-sync", "1".parse().unwrap());
    headers.insert(
        compression::HEADER,
        "zlib-stream, zstd-stream".parse().unwrap(),
    );
    let (mut socket, response) = tokio_tungstenite::connect_async(request).await.unwrap();
    assert_eq!(response.headers()[compression::HEADER], "zstd-stream");
    let mut stream = compression::Stream::new(Codec::Zstd).unwrap();

    // The initial snapshot is small and arrives as plain text.
    assert_eq!(next_json(&mut socket).await["type"], "settings");

    // A large RPC request is compressed by the manager.
    let rpc_http = harness.http.clone();
    let rpc_url = harness.url(&format!(
        "/api/clients/{}/rpc",
        harness.clients(&admin).await[0]["id"].as_str().unwrap()
    ));
    let text = "x".repeat(4_000);
    let rpc_admin = admin.clone();
    let rpc = tokio::spawn(async move {
        rpc_http
            .post(rpc_url)
            .bearer_auth(rpc_admin)
            .json(&json!({ "method": "sessions.list", "params": {} }))
            .send()
            .await
            .unwrap()
            .json::<Value>()
            .await
            .unwrap()
    });
    let forwarded = next_json(&mut socket).await;
    assert_eq!(forwarded["method"], "sessions.list");

    // A large response goes back as the next chunk of the client's stream.
    let reply = json!({ "type": "response", "id": forwarded["id"], "result": [{ "title": text }] });
    let chunk = stream.compress(reply.to_string().as_bytes()).unwrap();
    assert!(chunk.len() < 200);
    socket.send(Message::Binary(chunk.into())).await.unwrap();
    assert_eq!(rpc.await.unwrap()["result"][0]["title"], text);

    // Commit a large settings revision: the push arrives compressed.
    let blob: Value = harness
        .http
        .post(harness.url("/api/sync/blobs"))
        .bearer_auth(&admin)
        .body("{}")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let files: Vec<Value> = (0..20)
        .map(|i| json!({ "path": format!("agents/agent-{i}.md"), "sha256": blob["sha256"] }))
        .collect();
    let saved = harness
        .http
        .post(harness.url("/api/sync/commit"))
        .bearer_auth(&admin)
        .json(&json!({
            "base_revision": 0, "message": "many files",
            "profile": { "defaults": ["agents"], "custom": [] }, "files": files
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(saved.status(), 200, "{}", saved.text().await.unwrap());
    let pushed = loop {
        match socket.next().await.unwrap().unwrap() {
            Message::Binary(chunk) => {
                break serde_json::from_slice::<Value>(&stream.decompress(&chunk).unwrap()).unwrap()
            }
            Message::Text(_) | Message::Ping(_) => continue,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert_eq!(pushed["revision"], 1);
    assert_eq!(pushed["files"].as_array().unwrap().len(), 20);
    assert_eq!(
        harness.clients(&admin).await[0]["compression"],
        "zstd-stream"
    );

    // A chunk that is not part of the stream closes the connection.
    socket
        .send(Message::Binary(b"not zstd".to_vec().into()))
        .await
        .unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match socket.next().await {
                None | Some(Err(_)) | Some(Ok(Message::Close(_))) => break,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await;
    assert!(closed.is_ok(), "socket stayed open after a corrupt chunk");
}

impl Harness {
    async fn clients(&self, admin: &str) -> Vec<Value> {
        self.http
            .get(self.url("/api/clients"))
            .bearer_auth(admin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }
}

async fn next_json<S>(socket: &mut S) -> Value
where
    S: StreamExt<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    let frame = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match socket
                .next()
                .await
                .expect("socket closed")
                .expect("socket error")
            {
                Message::Text(text) => break serde_json::from_str::<Value>(&text).unwrap(),
                _ => continue,
            }
        }
    })
    .await
    .expect("timed out waiting for a frame");
    frame
}

#[tokio::test]
async fn enrolling_the_same_computer_twice_reuses_its_client() {
    let harness = Harness::start().await;
    let admin = harness.login().await;
    let mut issued = Vec::new();
    for _ in 0..2 {
        let device: Value = harness
            .http
            .post(harness.url("/oauth/device/code"))
            .form(&[
                ("client_id", "osbplugin"),
                ("name", "laptop"),
                ("location", "/home/me/project"),
            ])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let approved = harness
            .http
            .post(harness.url("/api/devices/approve"))
            .bearer_auth(&admin)
            .json(&json!({ "user_code": device["user_code"] }))
            .send()
            .await
            .unwrap()
            .status();
        assert_eq!(approved, 204);
        tokio::time::sleep(Duration::from_millis(5_100)).await;
        let (status, body) = harness
            .token_poll(device["device_code"].as_str().unwrap())
            .await;
        assert_eq!(status, 200, "{body}");
        issued.push(body);
    }
    assert_eq!(
        issued[0]["client_id"], issued[1]["client_id"],
        "same client"
    );
    assert_ne!(
        issued[0]["access_token"], issued[1]["access_token"],
        "new token"
    );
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
    assert_eq!(clients.len(), 1, "no duplicate client entry");
    // The old token no longer connects.
    let status = |token: &str| {
        let request = harness
            .http
            .get(harness.url("/ws/client"))
            .bearer_auth(token)
            .header("connection", "upgrade")
            .header("upgrade", "websocket")
            .header("sec-websocket-version", "13")
            .header("sec-websocket-key", "dGhlIHNhbXBsZSBub25jZQ==")
            .send();
        async move { request.await.unwrap().status().as_u16() }
    };
    assert_eq!(
        status(issued[0]["access_token"].as_str().unwrap()).await,
        401
    );
    assert_ne!(
        status(issued[1]["access_token"].as_str().unwrap()).await,
        401
    );
}
