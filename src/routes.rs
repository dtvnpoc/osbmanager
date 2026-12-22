use crate::{
    auth,
    bridge::{validate_rpc, Capabilities, PeerHandle},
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
        .route("/api/clients", get(clients))
        .route("/api/clients/{id}", delete(revoke_client))
        .merge(crate::sync::routes())
        .route("/api/clients/{id}/rpc", post(client_rpc))
        .route("/ws/client", get(client_socket))
        .merge(crate::sandbox::routes())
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
    Ok(Json(json!({ "required": state.admin_email()?.is_none() })))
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
    state.authorize_admin(&headers)?;
    state.logout(&headers)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn me(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let email = state.admin_email()?.ok_or_else(ApiError::unauthorized)?;
    Ok(Json(json!({ "email": email })))
}

#[derive(Deserialize)]
struct DeviceCodeRequest {
    client_id: String,
    name: String,
    location: String,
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
    if state.admin_email()?.is_none() {
        return Err(ApiError::unavailable("Manager setup is required"));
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

    Ok(Json(json!({
        "device_code": device_code,
        "user_code": user_code,
        "verification_uri": state.config.public_url,
        "verification_uri_complete": format!("{}?user_code={user_code}", state.config.public_url),
        "expires_in": DEVICE_EXPIRY_SECONDS,
        "interval": 5,
    })))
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
    let grant: Option<(String, String, i64, i64, i64, i64)> = conn
        .query_row(
            "SELECT name, location, expires_at, last_poll_at, interval_seconds, decision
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
                ))
            },
        )
        .optional()?;
    let (name, location, expires_at, last_poll_at, interval, decision) =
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

    let transaction = conn.transaction()?;
    let (client_id, access_token) = insert_client(&transaction, &name, &location)?;
    transaction.execute(
        "DELETE FROM device_grants WHERE device_code_hash = ?1",
        [code_hash],
    )?;
    transaction.commit()?;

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
    state.authorize_admin(&headers)?;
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
    state.authorize_admin(headers)?;
    let conn = state.db.lock()?;
    let changed = conn.execute(
        "UPDATE device_grants SET decision = ?1
         WHERE user_code = ?2 AND decision = 0 AND expires_at > ?3",
        params![decision, user_code, auth::now()],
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
    state.authorize_admin(&headers)?;
    Ok(Json(state.list_clients()?))
}

async fn revoke_client(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    state.revoke_client(&id)?;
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
    state.authorize_admin(&headers)?;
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
    let capabilities = Capabilities {
        sync,
        auth: sync && headers.get("x-osb-sync-auth").is_some_and(|h| h == "1"),
        version: headers
            .get("x-osb-plugin")
            .and_then(|v| v.to_str().ok())
            .filter(|v| v.len() <= 64)
            .map(str::to_owned),
    };
    Ok(upgrade
        .max_message_size(2 * 1024 * 1024)
        .max_frame_size(2 * 1024 * 1024)
        .on_upgrade(move |socket| {
            run_client_socket(state, client_id, token_hash, socket, capabilities)
        })
        .into_response())
}

async fn run_client_socket(
    state: AppState,
    client_id: String,
    token_hash: String,
    mut socket: WebSocket,
    capabilities: Capabilities,
) {
    if !state
        .client_token_is_current(&client_id, &token_hash)
        .unwrap_or(false)
    {
        return;
    }

    let generation = uuid::Uuid::new_v4().to_string();
    let (outbound_tx, mut outbound_rx) = mpsc::channel(32);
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
        },
    );

    let mut current_revision = -1;
    let Ok(shared_config) = crate::sandbox::shared_client(&state, &client_id) else {
        state.bridge.unregister(&client_id, &generation);
        return;
    };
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
                    if expired || socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break;
                    }
                }
                changed = settings_rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                    let settings = settings_rx.borrow_and_update().clone();
                    current_revision = settings.revision;
                    let mut frame = settings.websocket_frame(capabilities.auth);
                    if shared_config {
                        match crate::sandbox::publish(&state).await {
                            Ok(revision) if revision != current_revision => continue,
                            Ok(_) => {},
                            Err(error) => {
                                eprintln!("Could not update sandbox config: {}", error.message());
                                let _ = state.record_settings_result(
                                    &client_id, &generation, current_revision,
                                    Some("Shared config update failed; check the manager log and retry sync"),
                                    vec![],
                                );
                                continue;
                            }
                        }
                        // Files are already present via the read-only bind. The
                        // plugin still applies logins in this worker's own DB.
                        frame["files"] = json!([]);
                        frame["patterns"] = json!([]);
                        frame["force"] = json!([]);
                    }
                    if send_json(&mut socket, frame).await.is_err() {
                        break;
                    }
                    if shared_config {
                        // The socket must keep processing inbound RPC replies.
                        let bridge = state.bridge.clone();
                        let id = client_id.clone();
                        tokio::spawn(async move {
                            if let Err(e) = bridge.call(&id, "config.reload".into(), json!({})).await {
                                eprintln!("Sandbox {id} reload: {}", e.message());
                            }
                        });
                    }
                }
                outbound = outbound_rx.recv() => {
                    let Some(frame) = outbound else { break };
                    if send_json(&mut socket, frame).await.is_err() {
                        break;
                    }
                }
                inbound = socket.recv() => {
                    let Some(Ok(message)) = inbound else { break };
                    last_seen = Instant::now();
                    match message {
                        Message::Text(text) => {
                            if let Ok(frame) = serde_json::from_str::<Value>(&text) {
                                handle_client_frame(&state, &client_id, &generation, current_revision, frame);
                            }
                        }
                        Message::Close(_) => break,
                        _ => {}
                    }
                }
            }
        }
    }

    state.bridge.unregister(&client_id, &generation);
}

async fn send_json(socket: &mut WebSocket, value: Value) -> std::result::Result<(), ()> {
    time::timeout(
        Duration::from_secs(10),
        socket.send(Message::Text(value.to_string().into())),
    )
    .await
    .map_err(|_| ())?
    .map_err(|_| ())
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
        Some("settings_applied") => {
            if frame.get("revision").and_then(Value::as_i64) != Some(current_revision) {
                return;
            }
            let error = match frame.get("error") {
                Some(Value::Null) => None,
                Some(Value::String(e))
                    if matches!(
                        e.as_str(),
                        "credentials_unavailable" | "credentials_failed" | "blob_fetch_failed"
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
