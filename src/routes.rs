use crate::{
    auth,
    bridge::{validate_rpc, Capabilities, PeerHandle},
    compression::{self, Codec},
    state::{insert_client, AppState, ClientSummary},
    ApiError, Result,
};
use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
    Json, Router,
};
use duckdb::{params, OptionalExt};
use rand::RngCore;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    sync::{mpsc, watch},
    time::{self, Duration, Instant},
};

const DEVICE_CLIENT_ID: &str = "osbplugin";
const DEVICE_GRANT_TYPE: &str = "urn:ietf:params:oauth:grant-type:device_code";
const DEVICE_EXPIRY_SECONDS: i64 = 10 * 60;
const MAX_PENDING_DEVICES: i64 = 128;
/// A setup code from the Connect page approves the computer that uses it.
const SETUP_CODE_SECONDS: i64 = 10 * 60;
const MAX_SETUP_CODES: i64 = 20;
/// Wrong setup codes tried while codes are live; at this many, every live code
/// is dropped, so guessing 6 digits has at most this many tries per code.
const SETUP_CODE_FAILURES: i64 = 10;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/setup", get(setup_status).post(setup))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/me", get(me))
        .route("/oauth/device/code", post(device_code))
        .route("/oauth/token", post(device_token))
        .route("/api/devices/pending", get(pending_devices))
        .route("/api/devices/approve", post(approve_device))
        .route("/api/devices/deny", post(deny_device))
        .route("/api/devices/setup-code", post(create_setup_code))
        .route("/api/devices/request/{code}", get(device_request))
        .route("/api/clients", get(clients))
        .route("/api/clients/{id}", delete(revoke_client))
        .route("/api/client/retire", post(retire_client))
        .merge(crate::users::routes())
        .merge(crate::sync::routes())
        .route("/api/clients/{id}/rpc", post(client_rpc))
        .route("/ws/client", get(client_socket))
        .route("/ws/client/events", get(events_socket))
        .route("/ws/ui", get(ui_socket))
        .merge(crate::streams::routes())
        .merge(crate::webhooks::routes())
        .merge(crate::discord::routes())
        .merge(crate::automations::routes())
        .merge(crate::plugin_updates::routes())
        .merge(crate::network::routes())
        .merge(crate::sandbox::routes())
        .merge(crate::code::routes())
        .merge(crate::vscode_profile::routes())
        .merge(crate::git_profile::routes())
        .merge(crate::apps::routes())
        .merge(crate::tunnel::routes())
        // Last: every other /api path is the unified OpenCode API.
        .merge(crate::unified::routes())
}

#[derive(Deserialize)]
struct SetupRequest {
    email: String,
    password: String,
    bootstrap: String,
}

#[derive(Deserialize)]
struct LoginRequest {
    email: String,
    password: String,
}

#[derive(Serialize)]
struct SessionResponse {
    token: String,
    email: String,
}

async fn setup_status(State(state): State<AppState>) -> Result<Json<Value>> {
    Ok(Json(
        json!({ "required": state.setup_required()?, "version": version() }),
    ))
}

/// `0.2.0+abc1234`: the crate version and the commit it was built from
/// (OSB_BUILD_COMMIT at build time; Docker sets it from the git revision).
pub fn version() -> String {
    let commit = option_env!("OSB_BUILD_COMMIT").unwrap_or("").trim();
    let short: String = commit.chars().take(7).collect();
    if short.is_empty() {
        env!("CARGO_PKG_VERSION").to_owned()
    } else {
        format!("{}+{short}", env!("CARGO_PKG_VERSION"))
    }
}

async fn setup(
    State(state): State<AppState>,
    Json(request): Json<SetupRequest>,
) -> Result<Json<SessionResponse>> {
    let email = request.email.trim().to_owned();
    let token = state
        .complete_setup(email.clone(), request.password, request.bootstrap)
        .await?;
    Ok(Json(SessionResponse { token, email }))
}

async fn login(
    State(state): State<AppState>,
    Json(request): Json<LoginRequest>,
) -> Result<Json<SessionResponse>> {
    let email = request.email.trim().to_owned();
    let token = state.login(email.clone(), request.password).await?;
    Ok(Json(SessionResponse { token, email }))
}

async fn logout(State(state): State<AppState>, headers: HeaderMap) -> Result<StatusCode> {
    state.access(&headers)?;
    state.logout(&headers)?;
    Ok(StatusCode::NO_CONTENT)
}

/// The signed-in user and what the UI should offer them.
async fn me(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    Ok(Json(state.access(&headers)?.summary()))
}

#[derive(Deserialize)]
struct DeviceCodeRequest {
    client_id: String,
    name: String,
    location: String,
    /// One-time code from the Connect page's setup command: approved at once.
    #[serde(default)]
    setup_code: Option<String>,
}

#[derive(Deserialize)]
struct DeviceTokenRequest {
    client_id: String,
    device_code: String,
    grant_type: String,
}

#[derive(Deserialize)]
struct DeviceDecision {
    user_code: String,
}

fn parse_body<T: DeserializeOwned>(headers: &HeaderMap, body: &[u8]) -> Result<T> {
    let form = headers
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/x-www-form-urlencoded"));

    if form {
        serde_urlencoded::from_bytes(body).map_err(|_| oauth_error("invalid_request"))
    } else {
        serde_json::from_slice(body).map_err(|_| oauth_error("invalid_request"))
    }
}

fn oauth_error(code: &str) -> ApiError {
    ApiError::bad_request(code)
}

async fn device_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>> {
    let request: DeviceCodeRequest = parse_body(&headers, &body)?;
    let name = request.name.trim();
    if request.client_id != DEVICE_CLIENT_ID
        || name.is_empty()
        || name.len() > 128
        || request.location.is_empty()
        || request.location.len() > 1024
    {
        return Err(oauth_error("invalid_request"));
    }
    if state.setup_required()? {
        return Err(ApiError::unavailable("Manager setup is required"));
    }

    // Setup command from the Connect page: the admin already approved it by
    // making the code, so the computer gets its token right away.
    if let Some(code) = request.setup_code.as_deref() {
        let mut conn = state.db.lock()?;
        let Some(maker) = take_setup_code(&conn, code)? else {
            return Err(ApiError::new(StatusCode::FORBIDDEN, "invalid_setup_code"));
        };
        // A member's code: the computer is theirs, so they reach it.
        let owner = crate::users::member_id(&conn, maker.as_deref())?;
        let transaction = conn.transaction()?;
        let (client_id, access_token) =
            insert_client(&transaction, name, &request.location, owner.as_deref())?;
        transaction.commit()?;
        drop(conn);
        state.bridge.disconnect(&client_id);
        return Ok(Json(json!({
            "access_token": access_token,
            "token_type": "Bearer",
            "client_id": client_id,
        })));
    }

    let device_code = auth::random_token();
    let user_code = new_user_code();
    let conn = state.db.lock()?;
    conn.execute(
        "DELETE FROM device_grants WHERE expires_at <= ?1",
        [auth::now()],
    )?;
    let pending: i64 =
        conn.query_row("SELECT count(*) FROM device_grants", [], |row| row.get(0))?;
    if pending >= MAX_PENDING_DEVICES {
        return Err(ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_requests",
        ));
    }
    conn.execute(
        "INSERT INTO device_grants
         (device_code_hash, user_code, name, location, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            auth::token_hash(&device_code),
            user_code,
            name,
            request.location,
            auth::now() + DEVICE_EXPIRY_SECONDS
        ],
    )?;

    let base = state.config.public_url.trim_end_matches('/');
    Ok(Json(json!({
        "device_code": device_code,
        "user_code": user_code,
        "verification_uri": format!("{base}/auth/device"),
        // Its own sign-in page (ui/src/DeviceAuth.tsx), like an OAuth consent screen.
        "verification_uri_complete": format!("{base}/auth/device/{user_code}"),
        "expires_in": DEVICE_EXPIRY_SECONDS,
        "interval": 5,
    })))
}

/// Uses up a setup code. A wrong code counts against every live code; each
/// is dropped after [`SETUP_CODE_FAILURES`] wrong tries, so its 6 digits
/// cannot be guessed.
/// Returns who made the code (`Some(maker)`), or `None` when it is not valid.
fn take_setup_code(conn: &duckdb::Connection, code: &str) -> Result<Option<Option<String>>> {
    let now = auth::now();
    conn.execute("DELETE FROM setup_codes WHERE expires_at <= ?1", [now])?;
    let valid = code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit());
    let mut maker = None;
    if valid {
        let hash = auth::token_hash(code);
        let found: Option<Option<String>> = conn
            .query_row(
                "SELECT user_id FROM setup_codes WHERE code_hash = ?1",
                [&hash],
                |r| r.get(0),
            )
            .optional()?;
        if found.is_some()
            && conn.execute("DELETE FROM setup_codes WHERE code_hash = ?1", [&hash])? == 1
        {
            maker = found;
        }
    }
    let used = maker.is_some();
    if !used {
        conn.execute("UPDATE setup_codes SET failures = failures + 1", [])?;
        conn.execute(
            "DELETE FROM setup_codes WHERE failures >= ?1",
            [SETUP_CODE_FAILURES],
        )?;
    }
    Ok(maker)
}

/// A one-time 6-digit code for the Connect page's setup command.
async fn create_setup_code(State(state): State<AppState>, headers: HeaderMap) -> Result<Response> {
    let access = state.access(&headers)?;
    access.require(access.connect())?;
    let conn = state.db.lock()?;
    let now = auth::now();
    conn.execute("DELETE FROM setup_codes WHERE expires_at <= ?1", [now])?;
    let live: i64 = conn.query_row("SELECT count(*) FROM setup_codes", [], |r| r.get(0))?;
    if live >= MAX_SETUP_CODES {
        // The oldest goes; a page left open keeps working until it is replaced.
        conn.execute(
            "DELETE FROM setup_codes WHERE code_hash = (SELECT code_hash FROM setup_codes ORDER BY expires_at LIMIT 1)",
            [],
        )?;
    }
    let code = loop {
        let code = format!("{:06}", rand::rngs::OsRng.next_u32() % 1_000_000);
        let taken: i64 = conn.query_row(
            "SELECT count(*) FROM setup_codes WHERE code_hash = ?1",
            [auth::token_hash(&code)],
            |r| r.get(0),
        )?;
        if taken == 0 {
            break code;
        }
    };
    conn.execute(
        "INSERT INTO setup_codes (code_hash, expires_at, user_id) VALUES (?1, ?2, ?3)",
        params![
            auth::token_hash(&code),
            now + SETUP_CODE_SECONDS,
            access.user.id
        ],
    )?;
    let mut response =
        Json(json!({ "code": code, "expires_in": SETUP_CODE_SECONDS })).into_response();
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    Ok(response)
}

/// One waiting sign-in request, for the approval page.
async fn device_request(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(code): Path<String>,
) -> Result<Json<Value>> {
    let access = state.access(&headers)?;
    access.require(access.connect())?;
    let code: String = code.chars().filter(char::is_ascii_alphanumeric).collect();
    let conn = state.db.lock()?;
    conn.query_row(
        "SELECT user_code, name, location, expires_at FROM device_grants
         WHERE upper(user_code) = upper(?1) AND decision = 0 AND expires_at > ?2",
        params![code, auth::now()],
        |row| {
            Ok(json!({
                "user_code": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "location": row.get::<_, String>(2)?,
                "expires_at": row.get::<_, i64>(3)?,
            }))
        },
    )
    .optional()?
    .map(Json)
    .ok_or_else(|| {
        ApiError::new(
            StatusCode::NOT_FOUND,
            "This sign-in request was not found. It may have expired or already been handled.",
        )
    })
}

fn new_user_code() -> String {
    let mut bytes = [0_u8; 5];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode_upper(bytes)
}

async fn device_token(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Value>> {
    let request: DeviceTokenRequest = parse_body(&headers, &body)?;
    if request.client_id != DEVICE_CLIENT_ID {
        return Err(oauth_error("invalid_client"));
    }
    if request.grant_type != DEVICE_GRANT_TYPE {
        return Err(oauth_error("unsupported_grant_type"));
    }

    let code_hash = auth::token_hash(&request.device_code);
    let mut conn = state.db.lock()?;
    type Grant = (String, String, i64, i64, i64, i64, Option<String>);
    let grant: Option<Grant> = conn
        .query_row(
            "SELECT name, location, expires_at, last_poll_at, interval_seconds, decision, approved_by
             FROM device_grants WHERE device_code_hash = ?1",
            [&code_hash],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .optional()?;
    let (name, location, expires_at, last_poll_at, interval, decision, approved_by) =
        grant.ok_or_else(|| oauth_error("expired_token"))?;
    let now = auth::now();

    if expires_at <= now {
        return Err(oauth_error("expired_token"));
    }
    if decision < 0 {
        return Err(oauth_error("access_denied"));
    }
    if last_poll_at + interval > now {
        conn.execute(
            "UPDATE device_grants
             SET last_poll_at = ?1, interval_seconds = interval_seconds + 5
             WHERE device_code_hash = ?2",
            params![now, code_hash],
        )?;
        return Err(oauth_error("slow_down"));
    }

    conn.execute(
        "UPDATE device_grants SET last_poll_at = ?1 WHERE device_code_hash = ?2",
        params![now, code_hash],
    )?;
    if decision == 0 {
        return Err(oauth_error("authorization_pending"));
    }

    let owner = crate::users::member_id(&conn, approved_by.as_deref())?;
    let transaction = conn.transaction()?;
    let (client_id, access_token) =
        insert_client(&transaction, &name, &location, owner.as_deref())?;
    transaction.execute(
        "DELETE FROM device_grants WHERE device_code_hash = ?1",
        [code_hash],
    )?;
    transaction.commit()?;
    drop(conn);
    // A re-enrolled client may still hold a socket with its old token.
    state.bridge.disconnect(&client_id);

    Ok(Json(json!({
        "access_token": access_token,
        "token_type": "Bearer",
        "client_id": client_id,
    })))
}

async fn pending_devices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<Value>>> {
    let access = state.access(&headers)?;
    access.require(access.connect())?;
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT user_code, name, location FROM device_grants
         WHERE decision = 0 AND expires_at > ?1 ORDER BY expires_at",
    )?;
    let devices = statement
        .query_map([auth::now()], |row| {
            Ok(json!({
                "user_code": row.get::<_, String>(0)?,
                "name": row.get::<_, String>(1)?,
                "location": row.get::<_, String>(2)?,
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Json(devices))
}

fn decide_device(
    state: &AppState,
    headers: &HeaderMap,
    user_code: &str,
    decision: i32,
) -> Result<StatusCode> {
    let access = state.access(headers)?;
    access.require(access.connect())?;
    let conn = state.db.lock()?;
    let changed = conn.execute(
        "UPDATE device_grants SET decision = ?1, approved_by = ?4
         WHERE user_code = ?2 AND decision = 0 AND expires_at > ?3",
        params![decision, user_code, auth::now(), access.user.id],
    )?;
    if changed == 0 {
        Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "Device request was not found or has expired",
        ))
    } else {
        Ok(StatusCode::NO_CONTENT)
    }
}

async fn approve_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<DeviceDecision>,
) -> Result<StatusCode> {
    decide_device(&state, &headers, &request.user_code, 1)
}

async fn deny_device(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<DeviceDecision>,
) -> Result<StatusCode> {
    decide_device(&state, &headers, &request.user_code, -1)
}

async fn clients(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<ClientSummary>>> {
    let access = state.access(&headers)?;
    Ok(Json(state.visible_clients(&access)?))
}

async fn revoke_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    // Admins, and members for computers they brought in themselves.
    let access = state.access(&headers)?;
    if !access.admin() {
        let owner: Option<String> = state
            .db
            .lock()?
            .query_row("SELECT owner_id FROM clients WHERE id = ?1", [&id], |r| {
                r.get(0)
            })
            .optional()?
            .flatten();
        access.require(owner.as_deref() == Some(access.user.id.as_str()))?;
    }
    let sandbox = crate::sandbox::owns_client(&state, &id)?;
    state.revoke_client(&id)?;
    if sandbox {
        crate::sandbox::stop_revoked(&state, &id)
            .await
            .map_err(|error| {
                ApiError::unavailable(format!(
                    "Client revoked, but its sandbox could not be stopped: {}",
                    error.message()
                ))
            })?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// A plugin removes a client it no longer uses, with that client's own token.
/// osbplugin 0.2.111 enrolls once per computer and retires the per-folder
/// clients older versions created. Sandbox clients are managed by their sandbox.
async fn retire_client(State(state): State<AppState>, headers: HeaderMap) -> Result<StatusCode> {
    let (client_id, _) = state.client_for(&headers)?;
    if crate::sandbox::owns_client(&state, &client_id)? {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "Sandbox clients are removed with their sandbox",
        ));
    }
    state.revoke_client(&client_id)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct RpcRequest {
    method: String,
    params: Value,
}

async fn client_rpc(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(client_id): Path<String>,
    Json(request): Json<RpcRequest>,
) -> Result<Json<Value>> {
    state.access(&headers)?.require_client(&client_id)?;
    validate_rpc(&request.method, &request.params)?;
    let result = state
        .bridge
        .call(&client_id, request.method, request.params)
        .await?;
    Ok(Json(json!({ "result": result })))
}

async fn client_socket(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    let (client_id, token_hash) = state.client_for(&headers)?;
    let sync = headers.get("x-osb-sync").is_some_and(|h| h == "1");
    let codec = headers
        .get(compression::HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(Codec::negotiate);
    let capabilities = Capabilities {
        sync,
        auth: sync && headers.get("x-osb-sync-auth").is_some_and(|h| h == "1"),
        version: headers
            .get("x-osb-plugin")
            .and_then(|v| v.to_str().ok())
            .filter(|v| v.len() <= 64)
            .map(str::to_owned),
        compression: codec.map(Codec::name),
        access: sync && headers.get("x-osb-access").is_some_and(|h| h == "1"),
        events: headers.get("x-osb-events").is_some_and(|h| h == "1"),
        tunnel: headers.get("x-osb-tunnel").is_some_and(|h| h == "1"),
    };
    let mut response = upgrade
        .max_message_size(compression::MAX_MESSAGE_BYTES)
        .max_frame_size(compression::MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| {
            let socket = ClientSocket::new(socket, codec);
            run_client_socket(state, client_id, token_hash, socket, capabilities)
        })
        .into_response();
    if let Some(codec) = codec {
        response.headers_mut().insert(
            compression::HEADER,
            axum::http::HeaderValue::from_static(codec.name()),
        );
    }
    Ok(response)
}

/// The client socket with the negotiated compression stream, if any.
struct ClientSocket {
    socket: WebSocket,
    stream: Option<compression::Stream>,
}

impl ClientSocket {
    fn new(socket: WebSocket, codec: Option<Codec>) -> Self {
        let stream = codec.and_then(|codec| {
            compression::Stream::new(codec)
                .inspect_err(|e| eprintln!("Could not start {} stream: {e}", codec.name()))
                .ok()
        });
        Self { socket, stream }
    }

    /// Small messages stay text frames; larger ones become the next chunk
    /// of the compressed stream.
    async fn send_json(&mut self, value: Value) -> std::result::Result<(), ()> {
        let text = value.to_string();
        let message = match &mut self.stream {
            Some(stream) if text.len() >= compression::MIN_COMPRESSED_BYTES => {
                Message::Binary(stream.compress(text.as_bytes()).map_err(|_| ())?.into())
            }
            _ => Message::Text(text.into()),
        };
        time::timeout(Duration::from_secs(10), self.socket.send(message))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())
    }

    /// The next JSON frame. `Err` closes the connection.
    async fn recv(&mut self) -> std::result::Result<Incoming, ()> {
        let Some(Ok(message)) = self.socket.recv().await else {
            return Err(());
        };
        Ok(match message {
            Message::Text(text) => Incoming::Json(serde_json::from_str(&text).ok()),
            Message::Binary(chunk) => {
                // A chunk that does not decompress breaks the shared stream.
                let stream = self.stream.as_mut().ok_or(())?;
                let text = stream.decompress(&chunk).map_err(|_| ())?;
                Incoming::Json(serde_json::from_slice(&text).ok())
            }
            Message::Close(_) => return Err(()),
            _ => Incoming::Control,
        })
    }

    async fn ping(&mut self) -> std::result::Result<(), ()> {
        self.socket
            .send(Message::Ping(Vec::new().into()))
            .await
            .map_err(|_| ())
    }
}

enum Incoming {
    Json(Option<Value>),
    Control,
}

async fn run_client_socket(
    state: AppState,
    client_id: String,
    token_hash: String,
    mut socket: ClientSocket,
    capabilities: Capabilities,
) {
    if !state
        .client_token_is_current(&client_id, &token_hash)
        .unwrap_or(false)
    {
        return;
    }

    let generation = uuid::Uuid::new_v4().to_string();
    // Room for bursts of RPCs (bridge.rs waits when it is full).
    let (outbound_tx, mut outbound_rx) = mpsc::channel(256);
    let (settings_tx, mut settings_rx) = watch::channel(crate::settings::Settings::default());
    let (close_tx, mut close_rx) = watch::channel(false);
    state.bridge.register(
        client_id.clone(),
        PeerHandle {
            capabilities: capabilities.clone(),
            generation: generation.clone(),
            outbound: outbound_tx,
            settings: settings_tx,
            close: close_tx,
            slots: std::sync::Arc::new(tokio::sync::Semaphore::new(
                crate::bridge::MAX_PENDING_PER_CLIENT,
            )),
        },
    );

    state.live.client_online(&state, &client_id, &generation);
    crate::automations::client_changed(&state, &client_id, true);
    let mut current_revision = -1;
    let (Ok(shared_config), Ok(computer)) = (
        crate::sandbox::shared_client(&state, &client_id),
        state.client_name(&client_id),
    ) else {
        state.bridge.unregister(&client_id, &generation);
        state.live.client_offline(&client_id, &generation);
        return;
    };
    let peer = crate::settings::Peer {
        computer: &computer,
        auth: capabilities.auth,
        shared: shared_config,
        access: capabilities.access,
    };
    let canonical_config = capabilities.version.as_deref().is_some_and(|version| {
        let mut parts = version.split('.').filter_map(|n| n.parse::<u32>().ok());
        (
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
            parts.next().unwrap_or(0),
        ) >= (0, 2, 3)
    });
    let mut main_config_skipped = false;
    let (published_tx, mut published_rx) = mpsc::channel::<(i64, Value)>(4);
    let mut heartbeat = time::interval(Duration::from_secs(15));
    let mut last_seen = Instant::now();

    if state
        .client_token_is_current(&client_id, &token_hash)
        .unwrap_or(false)
        && (!capabilities.sync || state.push_sync(&client_id, vec![], None).is_ok())
    {
        loop {
            tokio::select! {
                biased;
                _ = close_rx.changed() => break,
                _ = heartbeat.tick() => {
                    let expired = last_seen.elapsed() > Duration::from_secs(45);
                    if expired || socket.ping().await.is_err() {
                        break;
                    }
                }
                changed = settings_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let settings = settings_rx.borrow_and_update().clone();
                    current_revision = settings.revision;
                    let mut frame = settings.websocket_frame(&peer);
                    main_config_skipped = false;
                    if !shared_config && !canonical_config {
                        if let Some(files) = frame["files"].as_array_mut() {
                            let before = files.len();
                            files.retain(|f| f["path"] != "opencode.json");
                            main_config_skipped = before != files.len();
                        }
                    }
                    if shared_config {
                        // Publishing waits on Docker, which a sandbox being
                        // created or removed can keep busy for a minute. The
                        // socket must keep answering pings and RPC replies
                        // meanwhile, so the frame goes out once it is done.
                        let (state, done, revision) = (state.clone(), published_tx.clone(), current_revision);
                        let (client_id, generation) = (client_id.clone(), generation.clone());
                        tokio::spawn(async move {
                            match crate::sandbox::publish(&state).await {
                                Ok(published) if published == revision => {
                                    let _ = done.send((revision, frame)).await;
                                }
                                Ok(_) => {}
                                Err(error) => {
                                    eprintln!("Could not update sandbox config: {}", error.message());
                                    let _ = state.record_settings_result(
                                        &client_id, &generation, revision,
                                        Some("Shared config update failed; check the manager log and retry sync"),
                                        vec![],
                                    );
                                }
                            }
                        });
                        continue;
                    }
                    if socket.send_json(frame).await.is_err() {
                        break;
                    }
                }
                published = published_rx.recv() => {
                    let Some((revision, frame)) = published else { break };
                    // A newer revision arrived while this one was published.
                    if revision != current_revision {
                        continue;
                    }
                    if socket.send_json(frame).await.is_err() {
                        break;
                    }
                    let bridge = state.bridge.clone();
                    let id = client_id.clone();
                    tokio::spawn(async move {
                        if let Err(e) = bridge.call(&id, "config.reload".into(), json!({})).await {
                            eprintln!("Sandbox {id} reload: {}", e.message());
                        }
                    });
                }
                outbound = outbound_rx.recv() => {
                    let Some(frame) = outbound else { break };
                    if socket.send_json(frame).await.is_err() {
                        break;
                    }
                }
                inbound = socket.recv() => {
                    let Ok(message) = inbound else { break };
                    last_seen = Instant::now();
                    if let Incoming::Json(Some(mut frame)) = message {
                        if main_config_skipped && frame["type"] == "settings_applied" && frame["error"].is_null() {
                            frame["error"] = json!("upgrade_required");
                        }
                        handle_client_frame(&state, &client_id, &generation, current_revision, frame);
                    }
                }
            }
        }
    }

    state.bridge.unregister(&client_id, &generation);
    state.live.client_offline(&client_id, &generation);
    state.tunnels.client_offline(&client_id, &generation);
    // Only when no newer socket took over.
    if !state.bridge.is_online(&client_id) {
        crate::automations::client_changed(&state, &client_id, false);
    }
}

/// On-demand session events from a client (docs/events.md).
async fn events_socket(
    State(state): State<AppState>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response> {
    let (client_id, token_hash) = state.client_for(&headers)?;
    let ticket = headers
        .get("x-osb-ticket")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    if !state
        .bridge
        .capabilities(&client_id)
        .is_some_and(|c| c.events)
        || !state.live.take_ticket(&client_id, ticket)
    {
        return Err(ApiError::unauthorized());
    }
    let codec = headers
        .get(compression::HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(Codec::negotiate);
    let ticket = ticket.to_owned();
    let mut response = upgrade
        .max_message_size(compression::MAX_MESSAGE_BYTES)
        .max_frame_size(compression::MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            let Some(generation) = state.live.open_events(&client_id, &ticket) else { return };
            let mut socket = ClientSocket::new(socket, codec);
            let mut heartbeat = time::interval(Duration::from_secs(20));
            let mut last_seen = Instant::now();
            loop {
                tokio::select! {
                    _ = heartbeat.tick() => {
                        let current = state.live.events_current(&client_id, generation)
                            && state.client_token_is_current(&client_id, &token_hash).unwrap_or(false);
                        if !current || last_seen.elapsed() > Duration::from_secs(60) || socket.ping().await.is_err() {
                            break;
                        }
                    }
                    inbound = socket.recv() => {
                        let Ok(message) = inbound else { break };
                        last_seen = Instant::now();
                        if !state.live.events_current(&client_id, generation) { break }
                        if let Incoming::Json(Some(frame)) = message {
                            if matches!(frame["type"].as_str(), Some("events" | "gap")) {
                                state.live.forward_events(&client_id, generation, &frame);
                            }
                        }
                    }
                }
            }
            state.live.close_events(&state, &client_id, generation);
        })
        .into_response();
    if let Some(codec) = codec {
        response.headers_mut().insert(
            compression::HEADER,
            axum::http::HeaderValue::from_static(codec.name()),
        );
    }
    Ok(response)
}

/// Browser live updates; authenticated by the first frame, never the URL.
async fn ui_socket(
    State(state): State<AppState>,
    axum::extract::RawQuery(query): axum::extract::RawQuery,
    upgrade: WebSocketUpgrade,
) -> Response {
    // `?compress=zlib`: every frame to the browser is the next chunk of one zlib stream.
    let zlib = query
        .as_deref()
        .is_some_and(|q| q.split('&').any(|p| p == "compress=zlib"));
    // RPC frames carry prompts with attachments, so the same limit as the RPC route.
    upgrade
        .max_message_size(compression::MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| crate::live::run_browser(state, socket, zlib))
        .into_response()
}

fn handle_client_frame(
    state: &AppState,
    client_id: &str,
    generation: &str,
    current_revision: i64,
    frame: Value,
) {
    match frame.get("type").and_then(Value::as_str) {
        Some("response") => state.bridge.resolve(client_id, generation, &frame),
        Some("status") => {
            if state
                .bridge
                .capabilities(client_id)
                .is_some_and(|c| c.events)
                && state.bridge.current_generation(client_id).as_deref() == Some(generation)
            {
                let transitions = state.live.apply_status(client_id, generation, &frame);
                crate::discord::dispatch(state, &transitions);
                crate::automations::dispatch(state, &transitions);
                crate::push::dispatch(state, &transitions);
                crate::webhooks::dispatch(state, transitions);
            }
        }
        // Agent network calls from this computer (plugin 0.2.126+).
        Some("network.request") => {
            if state.bridge.current_generation(client_id).as_deref() == Some(generation) {
                crate::network::handle_frame(state, client_id, generation, &frame);
            }
        }
        Some("catalog") => {
            if state.bridge.current_generation(client_id).as_deref() == Some(generation) {
                state.live.catalog_changed(client_id);
            }
        }
        Some("settings_applied") => {
            if frame.get("revision").and_then(Value::as_i64) != Some(current_revision) {
                return;
            }
            let error = match frame.get("error") {
                Some(Value::Null) => None,
                Some(Value::String(e))
                    if matches!(
                        e.as_str(),
                        "credentials_unavailable"
                            | "credentials_failed"
                            | "blob_fetch_failed"
                            | "upgrade_required"
                    ) =>
                {
                    Some(e.as_str())
                }
                _ => Some("Client could not apply settings; check the client log"),
            };
            let Ok(conflicts) =
                serde_json::from_value(frame.get("conflicts").cloned().unwrap_or(json!([])))
            else {
                return;
            };
            let _ = state.record_settings_result(
                client_id,
                generation,
                current_revision,
                error,
                conflicts,
            );
        }
        _ => {}
    }
}
