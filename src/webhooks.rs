//! Outgoing webhooks for session status transitions (docs/events.md).

use crate::{live::Transition, ApiError, AppState, Result};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, patch, post},
    Json, Router,
};
use duckdb::params;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::Duration,
};

const MAX_WEBHOOKS: i64 = 20;
const EVENTS: &[&str] = &[
    "session.busy",
    "session.idle",
    "session.done",
    "subagents.done",
    "session.idle_subagents_running",
    "session.failed",
    "session.interrupted",
    "permission.asked",
    "form.created",
];
const RETRY: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(5)];
const MAX_DELIVERIES: usize = 32;
const MAX_DISPATCHES: usize = 8;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    secret BLOB NOT NULL,
    events TEXT NOT NULL,
    clients TEXT NOT NULL,
    enabled BOOLEAN NOT NULL,
    created_at BIGINT NOT NULL,
    last_status TEXT
);
"#;

#[derive(Clone)]
pub struct Webhooks {
    dispatches: Arc<tokio::sync::Semaphore>,
    deliveries: Arc<tokio::sync::Semaphore>,
}

impl Default for Webhooks {
    fn default() -> Self {
        Self {
            dispatches: Arc::new(tokio::sync::Semaphore::new(MAX_DISPATCHES)),
            deliveries: Arc::new(tokio::sync::Semaphore::new(MAX_DELIVERIES)),
        }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/webhooks", get(list).post(create))
        .route("/api/webhooks/{id}", patch(update).delete(remove))
        .route("/api/webhooks/{id}/test", post(test))
}

#[derive(Deserialize)]
struct Input {
    url: Option<String>,
    secret: Option<String>,
    events: Option<Vec<String>>,
    clients: Option<Vec<String>>,
    enabled: Option<bool>,
}

struct Hook {
    id: String,
    url: String,
    secret: Vec<u8>,
    events: Vec<String>,
    clients: Vec<String>,
    enabled: bool,
}

pub(crate) fn validate_url(url: &str) -> Result<url::Url> {
    let parsed = url::Url::parse(url).map_err(|_| ApiError::bad_request("Invalid URL"))?;
    let http_ok = std::env::var("OSB_WEBHOOK_ALLOW_HTTP").is_ok_and(|v| v == "1");
    let scheme_ok = parsed.scheme() == "https" || (http_ok && parsed.scheme() == "http");
    if !scheme_ok
        || url.len() > 2048
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(ApiError::bad_request(
            "Use an https URL without credentials",
        ));
    }
    Ok(parsed)
}

fn validate(input: &Input) -> Result<()> {
    if let Some(url) = &input.url {
        validate_url(url)?;
    }
    if let Some(events) = &input.events {
        if events.is_empty() || events.iter().any(|e| !EVENTS.contains(&e.as_str())) {
            return Err(ApiError::bad_request("Unknown webhook event"));
        }
    }
    if let Some(clients) = &input.clients {
        if clients.len() > 100 || clients.iter().any(|c| c.len() > 64) {
            return Err(ApiError::bad_request("Too many clients"));
        }
    }
    if let Some(secret) = &input.secret {
        if secret.len() < 16 || secret.len() > 256 {
            return Err(ApiError::bad_request("Secret must be 16-256 characters"));
        }
    }
    Ok(())
}

fn load(state: &AppState) -> Result<Vec<(Hook, Option<String>)>> {
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT id, url, secret, events, clients, enabled, last_status FROM webhooks ORDER BY created_at",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Vec<u8>>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, bool>(5)?,
                row.get::<_, Option<String>>(6)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut hooks = Vec::new();
    for (id, url, sealed, events, clients, enabled, status) in rows {
        let secret = state.sync.vault.unseal("webhook", &sealed)?;
        hooks.push((
            Hook {
                id,
                url,
                secret,
                events: serde_json::from_str(&events).unwrap_or_default(),
                clients: serde_json::from_str(&clients).unwrap_or_default(),
                enabled,
            },
            status,
        ));
    }
    Ok(hooks)
}

fn public(hook: &Hook, status: Option<String>) -> Value {
    json!({
        "id": hook.id, "url": hook.url, "events": hook.events, "clients": hook.clients,
        "enabled": hook.enabled, "last_status": status,
    })
}

async fn list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let hooks = load(&state)?;
    Ok(Json(json!(hooks
        .iter()
        .map(|(h, s)| public(h, s.clone()))
        .collect::<Vec<_>>())))
}

async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Input>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    validate(&input)?;
    let (Some(url), Some(secret)) = (&input.url, &input.secret) else {
        return Err(ApiError::bad_request("URL and secret are required"));
    };
    let events = input
        .events
        .clone()
        .unwrap_or_else(|| vec!["session.idle".into(), "permission.asked".into()]);
    let id = uuid::Uuid::new_v4().to_string();
    let sealed = state.sync.vault.seal("webhook", secret.as_bytes())?;
    let conn = state.db.lock()?;
    let count: i64 = conn.query_row("SELECT count(*) FROM webhooks", [], |r| r.get(0))?;
    if count >= MAX_WEBHOOKS {
        return Err(ApiError::bad_request("At most 20 webhooks"));
    }
    conn.execute(
        "INSERT INTO webhooks (id, url, secret, events, clients, enabled, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            id,
            url,
            sealed,
            json!(events).to_string(),
            json!(input.clients.clone().unwrap_or_default()).to_string(),
            input.enabled.unwrap_or(true),
            crate::auth::now()
        ],
    )?;
    Ok(Json(json!({ "id": id })))
}

async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<Input>,
) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    validate(&input)?;
    let sealed = match &input.secret {
        Some(secret) => Some(state.sync.vault.seal("webhook", secret.as_bytes())?),
        None => None,
    };
    let conn = state.db.lock()?;
    let changed = conn.execute(
        "UPDATE webhooks SET
            url = coalesce(?2, url),
            secret = coalesce(?3, secret),
            events = coalesce(?4, events),
            clients = coalesce(?5, clients),
            enabled = coalesce(?6, enabled)
         WHERE id = ?1",
        params![
            id,
            input.url,
            sealed,
            input.events.map(|e| json!(e).to_string()),
            input.clients.map(|c| json!(c).to_string()),
            input.enabled
        ],
    )?;
    if changed == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Unknown webhook"));
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    let conn = state.db.lock()?;
    conn.execute("DELETE FROM webhooks WHERE id = ?1", [&id])?;
    Ok(StatusCode::NO_CONTENT)
}

async fn test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let hook = load(&state)?
        .into_iter()
        .map(|(h, _)| h)
        .find(|h| h.id == id)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Unknown webhook"))?;
    let body = json!({
        "event": "test", "client": null, "session": null, "time": now_ms(),
    });
    let result = deliver_once(&hook, "test", &body, uuid::Uuid::new_v4()).await;
    record(&state, &hook.id, &result);
    Ok(Json(match result {
        Ok(status) => json!({ "ok": (200..300).contains(&status), "status": status }),
        Err(error) => json!({ "ok": false, "error": error }),
    }))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn record(state: &AppState, id: &str, result: &std::result::Result<u16, String>) {
    let status = match result {
        Ok(code) => format!("HTTP {code}"),
        Err(error) => error.clone(),
    };
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "UPDATE webhooks SET last_status = ?2 WHERE id = ?1",
            params![id, status],
        );
    }
}

/// Fires matching webhooks for status transitions, off the socket's hot path.
pub fn dispatch(state: &AppState, transitions: Vec<Transition>) {
    if transitions.is_empty() {
        return;
    }
    let Ok(permit) = state.webhooks.dispatches.clone().try_acquire_owned() else {
        return;
    };
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        dispatch_loaded(&state, transitions);
    });
}

fn dispatch_loaded(state: &AppState, transitions: Vec<Transition>) {
    let Ok(hooks) = load(state) else { return };
    let hooks: Vec<Hook> = hooks
        .into_iter()
        .map(|(h, _)| h)
        .filter(|h| h.enabled)
        .collect();
    if hooks.is_empty() {
        return;
    }
    let name = transitions
        .first()
        .and_then(|t| state.client_name(&t.client).ok())
        .unwrap_or_default();
    for transition in transitions {
        for hook in hooks.iter().filter(|h| {
            h.events.iter().any(|e| e == transition.event)
                && (h.clients.is_empty() || h.clients.contains(&transition.client))
        }) {
            let Ok(permit) = state.webhooks.deliveries.clone().try_acquire_owned() else {
                return;
            };
            let mut body = json!({
                "event": transition.event,
                "client": { "id": transition.client, "name": name },
                "session": {
                    "id": transition.session["id"], "title": transition.session["title"],
                    "directory": transition.session["directory"],
                    "state": transition.session["state"], "pending": transition.session["pending"],
                },
                "time": now_ms(),
            });
            let client = transition.client.clone();
            let session = transition.session.clone();
            let hook = Hook {
                id: hook.id.clone(),
                url: hook.url.clone(),
                secret: hook.secret.clone(),
                events: vec![],
                clients: vec![],
                enabled: true,
            };
            let state = state.clone();
            let event = transition.event;
            tokio::spawn(async move {
                let _permit = permit;
                let named = crate::live::with_title(&state, &client, &session).await;
                body["session"]["title"] = named["title"].clone();
                body["session"]["directory"] = named["directory"].clone();
                let delivery = uuid::Uuid::new_v4();
                let mut result = deliver_once(&hook, event, &body, delivery).await;
                for delay in RETRY {
                    if matches!(result, Ok(200..=299)) {
                        break;
                    }
                    tokio::time::sleep(delay).await;
                    result = deliver_once(&hook, event, &body, delivery).await;
                }
                record(&state, &hook.id, &result);
            });
        }
    }
}

pub fn sign(secret: &[u8], body: &[u8]) -> String {
    hex::encode(hmac_sha256(secret, body))
}

/// HMAC-SHA256 (RFC 2104) on top of `sha2`.
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut block = [0_u8; BLOCK];
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let pad = |byte: u8| block.map(|b| b ^ byte);
    let inner = Sha256::new()
        .chain_update(pad(0x36))
        .chain_update(message)
        .finalize();
    Sha256::new()
        .chain_update(pad(0x5c))
        .chain_update(inner)
        .finalize()
        .into()
}

fn allowed_ip(ip: IpAddr) -> bool {
    if std::env::var("OSB_WEBHOOK_ALLOW_PRIVATE").is_ok_and(|v| v == "1") {
        return true;
    }
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_unspecified()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || o[0] == 0
                || (o[0] == 100 && (o[1] & 0xc0) == 64)
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)
                || (o[0] == 198 && (o[1] & 0xfe) == 18)
                || o[0] >= 240)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return allowed_ip(IpAddr::V4(v4));
            }
            let s = v6.segments();
            !(v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00
                || (s[0] & 0xffc0) == 0xfe80)
        }
    }
}

/// Resolves the host once and pins the address, so DNS cannot change between check and use.
pub(crate) async fn resolve(url: &url::Url) -> std::result::Result<SocketAddr, String> {
    let host = url.host_str().ok_or("No host")?.to_owned();
    let port = url.port_or_known_default().ok_or("No port")?;
    let addrs: Vec<SocketAddr> = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host.trim_matches(['[', ']']), port)),
    )
    .await
    .map_err(|_| "Host lookup timed out".to_owned())?
    .map_err(|_| "Could not resolve host".to_owned())?
    .collect();
    if addrs.is_empty() || addrs.iter().any(|a| !allowed_ip(a.ip())) {
        return Err("Refused: private or local address".into());
    }
    Ok(addrs[0])
}

async fn deliver_once(
    hook: &Hook,
    event: &str,
    body: &Value,
    delivery: uuid::Uuid,
) -> std::result::Result<u16, String> {
    let url = validate_url(&hook.url).map_err(|e| e.message().to_owned())?;
    let addr = resolve(&url).await?;
    let host = url.host_str().unwrap_or_default().to_owned();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .resolve(&host, addr)
        .build()
        .map_err(|_| "Client error".to_owned())?;
    let bytes = body.to_string();
    let response = client
        .post(url)
        .header("content-type", "application/json")
        .header("user-agent", "osbmanager-webhook")
        .header("x-osb-event", event)
        .header("x-osb-delivery", delivery.to_string())
        .header(
            "x-osb-signature",
            format!("sha256={}", sign(&hook.secret, bytes.as_bytes())),
        )
        .body(bytes)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "Timed out".to_owned()
            } else {
                "Delivery failed".to_owned()
            }
        })?;
    Ok(response.status().as_u16())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_matches_rfc_4231() {
        // Test case 2.
        assert_eq!(
            sign(b"Jefe", b"what do ya want for nothing?"),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // Test case 6: key longer than the block size.
        assert_eq!(
            sign(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            ),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    #[test]
    fn local_and_private_addresses_are_refused() {
        for ip in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fd00::1",
            "fe80::1",
            "::ffff:127.0.0.1",
        ] {
            assert!(!allowed_ip(ip.parse().unwrap()), "{ip}");
        }
        assert!(allowed_ip("1.1.1.1".parse().unwrap()));
        assert!(allowed_ip("2606:4700::1111".parse().unwrap()));
    }

    #[test]
    fn only_https_urls_without_credentials() {
        assert!(validate_url("https://example.com/hook").is_ok());
        assert!(validate_url("http://example.com/hook").is_err());
        assert!(validate_url("https://user:pass@example.com/").is_err());
        assert!(validate_url("ftp://example.com/").is_err());
    }
}
