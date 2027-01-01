//! Phone notifications for the official OpenCode apps, sent by the manager
//! itself, so the computers need no notify plugin (docs/push.md).
//!
//! - Android (and newer apps) use OpenCode's push API: `PUT
//!   /api/experimental/push/device/:id` registers a relay callback and a P-256
//!   key; the manager answers with its own key and later posts encrypted
//!   `permission` / `form` / `turn` / `clear` messages (opencode
//!   `specs/v2/push.md`).
//! - The iOS app checks for the `opencode-notify-callback` plugin, pairs with
//!   `POST /api/rpc/mobile-notifications/pair`, and puts
//!   `metadata.notification.callbackURL` on prompts (or `always` on the
//!   session). The manager answers the plugin list and the pairing, remembers
//!   the callback per session and posts `{title, body, sessionID, status}`
//!   when the run ends.
//!
//! Both seal with HKDF-SHA256 (salt = phone id/ref, info = CONTEXT) and
//! AES-256-GCM (AAD = `CONTEXT:<id>`), box = nonce ‖ ciphertext ‖ tag.

use crate::{live::Transition, AppState, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use duckdb::{params, OptionalExt};
use ring::{aead, agreement, hkdf, rand::SecureRandom};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::time::Duration;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS push_devices (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    app_device TEXT,
    user_id TEXT,
    name TEXT NOT NULL,
    platform TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    phone_key TEXT NOT NULL,
    server_key TEXT NOT NULL,
    secret BLOB NOT NULL,
    level TEXT NOT NULL,
    muted TEXT NOT NULL DEFAULT '[]',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_sessions (
    session TEXT PRIMARY KEY,
    callback_url TEXT NOT NULL,
    pending BOOLEAN NOT NULL,
    always BOOLEAN NOT NULL,
    updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS push_sent (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    devices TEXT NOT NULL,
    created_at BIGINT NOT NULL
);
"#;

pub const CONTEXT: &str = "OpenCode mobile notifications v2";
/// The plugin id the iOS app looks for in `GET /api/plugin`.
pub const NOTIFY_PLUGIN: &str = "opencode-notify-callback";
const RELAY: &str = "https://opencode-notify-relay.anomalyco.workers.dev";
const MAX_DEVICES: i64 = 200;
const MAX_MESSAGE: usize = 2600;
const MAX_BODY: usize = 200;
const CALLBACK_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1000;

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

/* ---------- crypto ---------- */

struct Len(usize);
impl hkdf::KeyType for Len {
    fn len(&self) -> usize {
        self.0
    }
}

/// A fresh server key pair against `phone_key` (base64 uncompressed P-256):
/// `(server public key base64, 32-byte shared secret)`.
pub fn agree(phone_key: &str, id: &str) -> Option<(String, Vec<u8>)> {
    let phone = STANDARD.decode(phone_key).ok()?;
    if phone.len() != 65 || phone[0] != 4 || STANDARD.encode(&phone) != phone_key {
        return None;
    }
    let rng = ring::rand::SystemRandom::new();
    let private = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).ok()?;
    let public = STANDARD.encode(private.compute_public_key().ok()?.as_ref());
    let peer = agreement::UnparsedPublicKey::new(&agreement::ECDH_P256, phone);
    let secret = agreement::agree_ephemeral(private, &peer, |shared| {
        let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, id.as_bytes()).extract(shared);
        let info = [CONTEXT.as_bytes()];
        let okm = prk.expand(&info, Len(32)).ok()?;
        let mut key = vec![0u8; 32];
        okm.fill(&mut key).ok()?;
        Some(key)
    })
    .ok()??;
    Some((public, secret))
}

/// base64(nonce ‖ AES-256-GCM(plaintext) ‖ tag) with AAD `CONTEXT:<id>`.
pub fn seal(secret: &[u8], id: &str, plaintext: &[u8]) -> Option<String> {
    let key = aead::LessSafeKey::new(aead::UnboundKey::new(&aead::AES_256_GCM, secret).ok()?);
    let mut nonce = [0u8; 12];
    ring::rand::SystemRandom::new().fill(&mut nonce).ok()?;
    let mut data = plaintext.to_vec();
    key.seal_in_place_append_tag(
        aead::Nonce::assume_unique_for_key(nonce),
        aead::Aad::from(format!("{CONTEXT}:{id}").as_bytes()),
        &mut data,
    )
    .ok()?;
    let mut out = nonce.to_vec();
    out.extend(data);
    Some(STANDARD.encode(out))
}

/* ---------- validation ---------- */

/// An https relay callback without credentials, query or fragment.
fn callback_ok(url: &str) -> bool {
    url.len() <= 4096
        && url::Url::parse(url).is_ok_and(|u| {
            (u.scheme() == "https" || test_http(&u))
                && u.username().is_empty()
                && u.password().is_none()
                && u.query().is_none()
                && u.fragment().is_none()
                && u.host_str().is_some()
        })
}

/// Debug builds only: `OSB_TEST_PUSH_HTTP=1` allows plain-http loopback
/// callbacks, so a fake relay can stand in during tests.
fn test_http(u: &url::Url) -> bool {
    cfg!(debug_assertions)
        && u.scheme() == "http"
        && u.host_str() == Some("127.0.0.1")
        && std::env::var("OSB_TEST_PUSH_HTTP").is_ok_and(|v| v == "1")
}

/// The iOS plugin protocol only posts to the official relay's notify paths.
fn ios_callback_ok(url: &str) -> bool {
    callback_ok(url)
        && url::Url::parse(url).is_ok_and(|u| {
            (url.starts_with(&format!("{RELAY}/")) || test_http(&u)) && {
                let p: Vec<&str> = u.path().split('/').collect();
                p.len() == 4
                    && (p[1] == "v1" || p[1] == "v2")
                    && p[2] == "notify"
                    && !p[3].is_empty()
                    && p[3]
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
            }
        })
}

fn device_id_ok(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn session_ok(id: &str) -> bool {
    id.starts_with("ses")
        && (4..=200).contains(&id.len())
        && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/* ---------- storage ---------- */

#[derive(Clone, Debug)]
struct Phone {
    id: String,
    /// `push` (OpenCode push API) or `ios` (notify plugin pairing).
    kind: String,
    user: Option<String>,
    name: String,
    platform: String,
    callback: String,
    expires_at: i64,
    secret: Vec<u8>,
    level: String,
    muted: Vec<String>,
    created_at: i64,
    updated_at: i64,
}

fn phones(state: &AppState, filter: &str, args: &[&dyn duckdb::ToSql]) -> Result<Vec<Phone>> {
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(&format!(
        "SELECT id, kind, app_device, user_id, name, platform, callback_url, expires_at,
                server_key, secret, level, muted, created_at, updated_at
         FROM push_devices WHERE {filter}"
    ))?;
    let rows = statement
        .query_map(args, |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<String>>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, String>(5)?,
                r.get::<_, String>(6)?,
                r.get::<_, i64>(7)?,
                r.get::<_, String>(8)?,
                r.get::<_, Vec<u8>>(9)?,
                r.get::<_, String>(10)?,
                r.get::<_, String>(11)?,
                r.get::<_, i64>(12)?,
                r.get::<_, i64>(13)?,
            ))
        })?
        .collect::<duckdb::Result<Vec<_>>>()?;
    drop(statement);
    drop(conn);
    let mut out = Vec::new();
    for row in rows {
        let Ok(secret) = state.sync.vault.unseal("push", &row.9) else {
            continue;
        };
        out.push(Phone {
            id: row.0,
            kind: row.1,
            user: row.3,
            name: row.4,
            platform: row.5,
            callback: row.6,
            expires_at: row.7,
            secret,
            level: row.10,
            muted: serde_json::from_str(&row.11).unwrap_or_default(),
            created_at: row.12,
            updated_at: row.13,
        });
    }
    Ok(out)
}

/// Stores a phone, keeping the server key when the phone key is unchanged.
/// Returns the server's public key.
#[allow(clippy::too_many_arguments)]
fn register(
    state: &AppState,
    kind: &str,
    id: &str,
    device: &crate::apps::Device,
    name: &str,
    platform: &str,
    callback: &str,
    expires_at: i64,
    phone_key: &str,
    level: Option<&str>,
) -> std::result::Result<String, String> {
    let now = now_ms();
    let existing = {
        let conn = state.db.lock().map_err(|e| e.message().to_owned())?;
        conn.query_row(
            "SELECT phone_key, server_key, secret, level, muted, created_at FROM push_devices WHERE id = ?1",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                    r.get::<_, String>(3)?,
                    r.get::<_, String>(4)?,
                    r.get::<_, i64>(5)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
    };
    let (server_key, sealed) = match &existing {
        Some((key, server, sealed, ..)) if key == phone_key => (server.clone(), sealed.clone()),
        _ => {
            let (server, secret) = agree(phone_key, id)
                .ok_or("publicKey must be a base64 uncompressed P-256 public key")?;
            let sealed = state
                .sync
                .vault
                .seal("push", &secret)
                .map_err(|e| e.message().to_owned())?;
            (server, sealed)
        }
    };
    let level = level
        .map(str::to_owned)
        .or_else(|| existing.as_ref().map(|e| e.3.clone()))
        .unwrap_or_else(|| "all".into());
    let muted = existing
        .as_ref()
        .map(|e| e.4.clone())
        .unwrap_or_else(|| "[]".into());
    let created = existing.as_ref().map(|e| e.5).unwrap_or(now);
    let conn = state.db.lock().map_err(|e| e.message().to_owned())?;
    if existing.is_none() {
        let count: i64 = conn
            .query_row("SELECT count(*) FROM push_devices", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if count >= MAX_DEVICES {
            return Err("Too many phones registered".into());
        }
    }
    conn.execute(
        "INSERT INTO push_devices (id, kind, app_device, user_id, name, platform, callback_url, expires_at,
            phone_key, server_key, secret, level, muted, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, app_device = excluded.app_device,
            user_id = excluded.user_id, name = excluded.name, platform = excluded.platform,
            callback_url = excluded.callback_url, expires_at = excluded.expires_at,
            phone_key = excluded.phone_key, server_key = excluded.server_key, secret = excluded.secret,
            level = excluded.level, updated_at = excluded.updated_at",
        params![
            id,
            kind,
            device.id,
            device.user,
            name,
            platform,
            callback,
            expires_at,
            phone_key,
            server_key,
            sealed,
            level,
            muted,
            created,
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(server_key)
}

/* ---------- the app-facing API (called from the unified router) ---------- */

/// Answers the push API and the iOS notify plugin's routes, or `None` for
/// everything else. `segments` are the path after `/api`.
pub async fn handle(
    state: &AppState,
    device: &crate::apps::Device,
    method: &axum::http::Method,
    segments: &[String],
    body: &[u8],
) -> Option<(u16, Value)> {
    use axum::http::Method;
    let s: Vec<&str> = segments.iter().map(String::as_str).collect();
    let body: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let bad = |m: &str| {
        Some((
            400,
            json!({ "_tag": "PushList.InvalidError", "message": m }),
        ))
    };
    match (method, s.as_slice()) {
        (&Method::GET, ["experimental", "push"]) => {
            Some((200, json!({ "data": info(state, device) })))
        }
        (&Method::PUT, ["experimental", "push", "device", id]) => {
            let id = *id;
            if !device_id_ok(id) {
                return bad("Invalid device id");
            }
            let callback = body["callbackURL"].as_str().unwrap_or_default();
            if !callback_ok(callback) {
                return bad("callbackURL must be an https URL without username or password");
            }
            let expires = body["expiresAt"].as_i64().unwrap_or(0);
            if expires <= now_ms() {
                return bad("expiresAt must be in the future");
            }
            let level = body["settings"]["default"].as_str();
            if level.is_some_and(|l| !matches!(l, "all" | "attention" | "none")) {
                return bad("Invalid level");
            }
            let name: String = body["name"]
                .as_str()
                .unwrap_or("Phone")
                .chars()
                .take(64)
                .collect();
            let platform = body["platform"]
                .as_str()
                .filter(|p| matches!(*p, "ios" | "android"))
                .unwrap_or("android");
            match register(
                state,
                "push",
                id,
                device,
                &name,
                platform,
                callback,
                expires,
                body["publicKey"].as_str().unwrap_or_default(),
                level,
            ) {
                Ok(key) => Some((200, json!({ "data": { "publicKey": key } }))),
                Err(m) => bad(&m),
            }
        }
        (&Method::DELETE, ["experimental", "push", "device", id]) => {
            if let Ok(conn) = state.db.lock() {
                let _ = conn.execute(
                    "DELETE FROM push_devices WHERE id = ?1 AND app_device = ?2",
                    params![id, device.id],
                );
            }
            Some((204, Value::Null))
        }
        (&Method::PATCH, ["experimental", "push", "device", id]) => {
            let level = body["settings"]["default"].as_str();
            if let Some(level) = level.filter(|l| matches!(*l, "all" | "attention" | "none")) {
                if let Ok(conn) = state.db.lock() {
                    let _ = conn.execute(
                        "UPDATE push_devices SET level = ?3, updated_at = ?4 WHERE id = ?1 AND app_device = ?2",
                        params![id, device.id, level, now_ms()],
                    );
                }
            }
            Some((
                200,
                json!({ "data": info(state, device)["devices"].as_array().and_then(|d| d.iter().find(|x| x["id"] == *id).cloned()).unwrap_or(Value::Null) }),
            ))
        }
        (m, ["experimental", "push", "device", id, "session", session])
            if *m == Method::PUT || *m == Method::DELETE =>
        {
            if !session_ok(session) {
                return bad("Invalid session");
            }
            let muting = *m == Method::PUT && body["level"] == "none";
            let found = phones(state, "id = ?1 AND app_device = ?2", &[id, &device.id])
                .ok()
                .and_then(|p| p.into_iter().next());
            let Some(phone) = found else {
                return Some((404, json!({ "_tag": "PushList.NotFoundError", "id": id })));
            };
            let mut muted = phone.muted.clone();
            muted.retain(|s| s != session);
            if muting {
                muted.push((*session).to_owned());
                muted.truncate(5000);
            }
            if let Ok(conn) = state.db.lock() {
                let _ = conn.execute(
                    "UPDATE push_devices SET muted = ?2, updated_at = ?3 WHERE id = ?1",
                    params![id, json!(muted).to_string(), now_ms()],
                );
            }
            Some((
                200,
                json!({ "data": { "level": if muting { "none" } else { "all" } } }),
            ))
        }
        // The iOS app's notify plugin: pairing.
        (&Method::POST, ["rpc", "mobile-notifications", "pair"]) => {
            let input = &body["input"];
            let callback = input["callbackURL"].as_str().unwrap_or_default();
            let reference = input["ref"].as_str().unwrap_or_default();
            let ok_ref = uuid::Uuid::parse_str(reference)
                .is_ok_and(|u| u.hyphenated().to_string() == reference);
            if !ios_callback_ok(callback) || !callback.contains("/v2/") || !ok_ref {
                return Some((
                    400,
                    json!({ "_tag": "pairing_failed", "message": "Couldn’t pair mobile notifications" }),
                ));
            }
            let id = format!("ios_{}", &crate::auth::token_hash(callback)[..32]);
            match register(
                state,
                "ios",
                &id,
                device,
                &device.name,
                "ios",
                callback,
                now_ms() + CALLBACK_TTL_MS,
                input["publicKey"].as_str().unwrap_or_default(),
                Some("all"),
            ) {
                Ok(key) => {
                    // The phone's ref is the HKDF salt and AAD on this route.
                    let _ = rekey_ios(
                        state,
                        &id,
                        reference,
                        input["publicKey"].as_str().unwrap_or_default(),
                    );
                    let key = server_key_of(state, &id).unwrap_or(key);
                    Some((200, json!({ "output": { "publicKey": key } })))
                }
                Err(_) => Some((
                    400,
                    json!({ "_tag": "pairing_failed", "message": "Couldn’t pair mobile notifications" }),
                )),
            }
        }
        _ => None,
    }
}

/// iOS pairing uses the phone's `ref` (not the row id) as salt and AAD; the
/// row keeps it in `platform` as `ios:<ref>`, with the secret derived from it.
fn rekey_ios(state: &AppState, id: &str, reference: &str, phone_key: &str) -> Option<()> {
    let platform = format!("ios:{reference}");
    let current: String = state
        .db
        .lock()
        .ok()?
        .query_row(
            "SELECT platform FROM push_devices WHERE id = ?1",
            [id],
            |r| r.get(0),
        )
        .ok()?;
    if current == platform {
        return Some(());
    }
    let (server, secret) = agree(phone_key, reference)?;
    let sealed = state.sync.vault.seal("push", &secret).ok()?;
    state
        .db
        .lock()
        .ok()?
        .execute(
            "UPDATE push_devices SET platform = ?2, server_key = ?3, secret = ?4 WHERE id = ?1",
            params![id, platform, server, sealed],
        )
        .ok()?;
    Some(())
}

fn server_key_of(state: &AppState, id: &str) -> Option<String> {
    state
        .db
        .lock()
        .ok()?
        .query_row(
            "SELECT server_key FROM push_devices WHERE id = ?1",
            [id],
            |r| r.get(0),
        )
        .ok()
}

/// `GET /api/experimental/push` for this app device.
fn info(state: &AppState, device: &crate::apps::Device) -> Value {
    let list =
        phones(state, "app_device = ?1 AND kind = 'push'", &[&device.id]).unwrap_or_default();
    let devices: Vec<Value> = list
        .iter()
        .map(|p| {
            let sessions: Map<String, Value> = p
                .muted
                .iter()
                .map(|s| (s.clone(), json!({ "level": "none" })))
                .collect();
            json!({
                "id": p.id, "name": p.name, "platform": p.platform, "expiresAt": p.expires_at,
                "settings": { "default": p.level }, "paused": false, "sessions": sessions,
                "time": { "created": p.created_at, "updated": p.updated_at },
            })
        })
        .collect();
    json!({ "settings": { "paused": false }, "devices": devices, "sessions": {} })
}

/// The virtual plugin entry the iOS app looks for in `GET /api/plugin`.
pub fn plugin_entry() -> Value {
    json!({
        "id": NOTIFY_PLUGIN,
        "source": { "type": "package", "package": "osb-manager-notifications" },
        "features": {},
        "state": { "status": "active" },
    })
}

/// A prompt or session update from an app passing through the manager: remember
/// its notification callback (iOS protocol) for that session.
pub fn note_request(
    state: &AppState,
    method: &axum::http::Method,
    segments: &[String],
    body: &[u8],
) {
    let s: Vec<&str> = segments.iter().map(String::as_str).collect();
    let Ok(body) = serde_json::from_slice::<Value>(body) else {
        return;
    };
    let (session, notification, pending) = match (method.as_str(), s.as_slice()) {
        ("POST", ["session", id, "prompt" | "command"]) => {
            (*id, &body["metadata"]["notification"], true)
        }
        ("PATCH", ["session", id]) => (*id, &body["metadata"]["notification"], false),
        _ => return,
    };
    if !session_ok(session) {
        return;
    }
    let url = notification["callbackURL"]
        .as_str()
        .filter(|u| ios_callback_ok(u));
    let always = notification["always"] == true;
    let Ok(conn) = state.db.lock() else { return };
    match url {
        Some(url) => {
            let _ = conn.execute(
                "INSERT INTO push_sessions (session, callback_url, pending, always, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (session) DO UPDATE SET callback_url = excluded.callback_url,
                   pending = push_sessions.pending OR excluded.pending,
                   always = CASE WHEN ?6 THEN excluded.always ELSE push_sessions.always END,
                   updated_at = excluded.updated_at",
                params![session, url, pending, always, now_ms(), !pending],
            );
        }
        // Always Notify switched off.
        None if !pending => {
            let _ = conn.execute(
                "UPDATE push_sessions SET always = false WHERE session = ?1",
                [session],
            );
        }
        None => {}
    }
}

/* ---------- sending ---------- */

/// Phones of users allowed to see `client` (devices from before users: all).
fn recipients(state: &AppState, client: &str) -> Vec<Phone> {
    let now = now_ms();
    let all = phones(state, "expires_at > ?1", &[&now]).unwrap_or_default();
    let mut allowed: HashMap<Option<String>, bool> = HashMap::new();
    all.into_iter()
        .filter(|p| {
            *allowed
                .entry(p.user.clone())
                .or_insert_with(|| match &p.user {
                    None => true,
                    Some(user) => state
                        .db
                        .lock()
                        .ok()
                        .and_then(|conn| crate::users::access_for_user(&conn, user).ok().flatten())
                        .is_some_and(|a| a.client(client)),
                })
        })
        .collect()
}

async fn post(state: &AppState, phone: &Phone, payload: Value) {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(10))
        .build();
    let Ok(client) = client else { return };
    for attempt in 0..3 {
        let status = client
            .post(&phone.callback)
            .json(&payload)
            .send()
            .await
            .map(|r| r.status().as_u16());
        match status {
            Ok(s) if s < 300 => return,
            Ok(404 | 410) => {
                if let Ok(conn) = state.db.lock() {
                    let _ = conn.execute(
                        "DELETE FROM push_devices WHERE id = ?1 AND callback_url = ?2",
                        params![phone.id, phone.callback],
                    );
                }
                return;
            }
            Ok(s) if s < 500 => return,
            _ if attempt < 2 => tokio::time::sleep(Duration::from_secs(1)).await,
            _ => {}
        }
    }
}

/// The salt/AAD id: the push API's device id, or an iOS phone's ref.
fn seal_id(phone: &Phone) -> &str {
    phone.platform.strip_prefix("ios:").unwrap_or(&phone.id)
}

fn clip(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= max {
        return flat;
    }
    let mut out: String = flat.chars().take(max - 1).collect();
    out.push('…');
    out
}

/// A push-API message, cut to fit (specs/v2/push.md "Size", simplified).
pub fn message(
    kind: &str,
    id: &str,
    session: &Value,
    attention: bool,
    title: &str,
    body: &str,
    mut data: Value,
) -> String {
    let make = |data: &Value, directory: bool| {
        let mut m = json!({
            "v": 1, "type": kind, "id": id, "time": now_ms(),
            "sessionID": session["id"], "title": title, "body": clip(body, MAX_BODY), "data": data,
        });
        if directory && session["directory"].is_string() {
            m["directory"] = session["directory"].clone();
        }
        if attention {
            m["attention"] = json!(true);
        }
        m.to_string()
    };
    let text = make(&data, true);
    if text.len() <= MAX_MESSAGE {
        return text;
    }
    for key in ["inlineReply", "text"] {
        if data.get(key).is_some() {
            data.as_object_mut().map(|o| o.remove(key));
            data["truncated"] = json!(true);
            let text = make(&data, true);
            if text.len() <= MAX_MESSAGE {
                return text;
            }
        }
    }
    let mut ids = Map::new();
    for key in [
        "requestID",
        "formID",
        "replySessionID",
        "kind",
        "fieldCount",
        "decisions",
        "outcome",
        "messageID",
        "idleMessageID",
    ] {
        if let Some(v) = data.get(key) {
            ids.insert(key.into(), v.clone());
        }
    }
    ids.insert("truncated".into(), json!(true));
    make(&Value::Object(ids), false)
}

/// Whether a notification under `id` already went out (requests are listed again on every new one).
fn already_sent(state: &AppState, id: &str) -> bool {
    state.db.lock().ok().is_some_and(|conn| {
        conn.query_row("SELECT count(*) FROM push_sent WHERE id = ?1", [id], |r| {
            r.get::<_, i64>(0)
        })
        .is_ok_and(|n| n > 0)
    })
}

/// Sends `text` to the phones that want it. `session_id` is the top-level session
/// (mutes), `owner` the session the notification is about (later clearing).
#[allow(clippy::too_many_arguments)]
async fn deliver_push(
    state: &AppState,
    client: &str,
    session_id: &str,
    owner: &str,
    id: &str,
    text: String,
    attention: bool,
) {
    let phones: Vec<Phone> = recipients(state, client)
        .into_iter()
        .filter(|p| p.kind == "push")
        .filter(|p| !p.muted.iter().any(|s| s == session_id))
        .filter(|p| match p.level.as_str() {
            "none" => false,
            "attention" => attention,
            _ => true,
        })
        .collect();
    if phones.is_empty() {
        return;
    }
    if let Ok(conn) = state.db.lock() {
        let previous: Vec<String> = conn
            .query_row("SELECT devices FROM push_sent WHERE id = ?1", [id], |r| {
                r.get::<_, String>(0)
            })
            .ok()
            .and_then(|d| serde_json::from_str(&d).ok())
            .unwrap_or_default();
        let mut all = previous;
        all.extend(phones.iter().map(|p| p.id.clone()));
        all.sort();
        all.dedup();
        let _ = conn.execute(
            "INSERT INTO push_sent (id, session, devices, created_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (id) DO UPDATE SET devices = excluded.devices",
            params![id, owner, json!(all).to_string(), now_ms()],
        );
    }
    for phone in phones {
        if let Some(b) = seal(&phone.secret, seal_id(&phone), text.as_bytes()) {
            post(state, &phone, json!({ "box": b })).await;
        }
    }
}

/// Silent `clear` for notifications sent under `ids`, to the phones that got them.
async fn clear(state: &AppState, ids: &[String]) {
    for id in ids {
        let devices: Option<Vec<String>> = state.db.lock().ok().and_then(|conn| {
            let d = conn
                .query_row("SELECT devices FROM push_sent WHERE id = ?1", [id], |r| {
                    r.get::<_, String>(0)
                })
                .ok()?;
            let _ = conn.execute("DELETE FROM push_sent WHERE id = ?1", [id]);
            serde_json::from_str(&d).ok()
        });
        let Some(devices) = devices else { continue };
        let text = json!({ "v": 1, "type": "clear", "ids": [id], "time": now_ms() }).to_string();
        for phone in phones(state, "kind = 'push'", &[]).unwrap_or_default() {
            if devices.contains(&phone.id) {
                if let Some(b) = seal(&phone.secret, seal_id(&phone), text.as_bytes()) {
                    post(state, &phone, json!({ "box": b, "silent": true })).await;
                }
            }
        }
    }
}

/// Status transitions from a computer's live feed.
pub fn dispatch(state: &AppState, transitions: &[Transition]) {
    if transitions.is_empty() {
        return;
    }
    let has_phones = state
        .db
        .lock()
        .ok()
        .and_then(|c| {
            c.query_row("SELECT count(*) FROM push_devices", [], |r| {
                r.get::<_, i64>(0)
            })
            .ok()
        })
        .unwrap_or(0)
        > 0;
    if !has_phones {
        return;
    }
    if let Ok(conn) = state.db.lock() {
        let week = now_ms() - 7 * 24 * 60 * 60 * 1000;
        let _ = conn.execute("DELETE FROM push_sent WHERE created_at < ?1", [week]);
    }
    for transition in transitions {
        if transition.event == "permission.asked"
            && crate::network::agent_answers(state, &transition.client, &transition.session)
        {
            continue;
        }
        let transition = transition.clone();
        let state = state.clone();
        tokio::spawn(async move { on_transition(&state, &transition).await });
    }
}

async fn on_transition(state: &AppState, t: &Transition) {
    let Some(session_id) = t.session["id"].as_str().map(str::to_owned) else {
        return;
    };
    match t.event {
        "permission.asked" | "form.created" => requests(state, t, &session_id).await,
        "requests.changed" => answered(state, t, &session_id).await,
        "session.done" | "session.failed" => {
            if t.event == "session.failed" && t.session["parent"].is_string() {
                return;
            }
            let session = crate::live::with_title(state, &t.client, &t.session).await;
            turn(state, t, &session).await;
            ios_finished(state, &session, t.event == "session.failed").await;
        }
        "session.busy" => {
            // A new prompt clears the session's "finished" notification.
            if !t.session["parent"].is_string() {
                clear(state, &[session_id]).await;
            }
        }
        _ => {}
    }
}

/// The session's folder as the apps see it on the unified API (`/<computer><path>`).
fn virtual_directory(state: &AppState, client: &str, session: &mut Value) {
    let Some(real) = session["directory"].as_str().map(str::to_owned) else {
        return;
    };
    let found = state.db.lock().ok().and_then(|conn| {
        let seg: String = conn
            .query_row(
                "SELECT segment FROM unified_names WHERE client_id = ?1",
                [client],
                |r| r.get(0),
            )
            .ok()?;
        Some(seg)
    });
    let location = state
        .list_clients()
        .ok()
        .and_then(|all| all.into_iter().find(|c| c.id == client).map(|c| c.location));
    let virt = found.zip(location).and_then(|(seg, location)| {
        crate::unified::paths::to_virtual(
            &seg,
            crate::unified::paths::platform_of(&location),
            &real,
        )
    });
    match virt {
        Some(v) => session["directory"] = json!(v),
        None => {
            session.as_object_mut().map(|o| o.remove("directory"));
        }
    }
}

/// The top-level session of the transition's session, as the live feed knows it.
fn root(state: &AppState, t: &Transition) -> Value {
    t.session["id"]
        .as_str()
        .and_then(|id| state.live.root_session(&t.client, id))
        .unwrap_or_else(|| t.session.clone())
}

async fn requests(state: &AppState, t: &Transition, session_id: &str) {
    let mut session = crate::live::with_title(state, &t.client, &root(state, t)).await;
    virtual_directory(state, &t.client, &mut session);
    let title = session["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("OpenCode")
        .to_owned();
    let top = session["id"].as_str().unwrap_or(session_id).to_owned();
    if t.event == "permission.asked" {
        let Ok(list) = state
            .bridge
            .call(
                &t.client,
                "permissions.list".into(),
                json!({ "sessionID": session_id }),
            )
            .await
        else {
            return;
        };
        for item in list.as_array().into_iter().flatten() {
            let Some(id) = item["id"].as_str() else {
                continue;
            };
            if already_sent(state, id) {
                continue;
            }
            let action = item["action"].as_str().unwrap_or("permission");
            let mut data = json!({
                "requestID": id,
                "replySessionID": item["sessionID"].as_str().unwrap_or(session_id),
                "action": action,
                "resources": item["resources"],
                "decisions": ["once", "always", "reject"],
            });
            if let Some(m) = item["message"].as_str() {
                data["message"] = json!(m);
            }
            let mut s = session.clone();
            s["id"] = json!(top);
            let text = message(
                "permission",
                id,
                &s,
                true,
                &title,
                &format!("Needs permission: {action}"),
                data,
            );
            let owner = item["sessionID"].as_str().unwrap_or(session_id);
            deliver_push(state, &t.client, &top, owner, id, text, true).await;
        }
    } else {
        let Ok(list) = state
            .bridge
            .call(
                &t.client,
                "forms.list".into(),
                json!({ "sessionID": session_id }),
            )
            .await
        else {
            return;
        };
        for form in list.as_array().into_iter().flatten() {
            let Some(id) = form["id"].as_str() else {
                continue;
            };
            if already_sent(state, id) {
                continue;
            }
            let fields = form["fields"].as_array().cloned().unwrap_or_default();
            let first = fields.first().cloned().unwrap_or(Value::Null);
            let question = first["description"]
                .as_str()
                .or(first["title"].as_str())
                .or(form["title"].as_str())
                .unwrap_or("A question for you")
                .to_owned();
            let field = json!({
                "key": first["key"], "type": first["type"],
                "title": first["title"], "description": first["description"],
                "custom": first["custom"] == true,
                "options": first["options"].as_array().map(|o| o.iter().map(|x| {
                    let mut opt = json!({ "label": x["label"] });
                    if x["value"].is_string() && x["value"] != x["label"] { opt["value"] = x["value"].clone(); }
                    if x["description"].is_string() { opt["description"] = x["description"].clone(); }
                    opt
                }).collect::<Vec<_>>()),
            });
            let inline = fields.len() == 1
                && matches!(first["type"].as_str(), Some("string" | "multiselect"));
            let mut data = json!({
                "formID": id,
                "replySessionID": session_id,
                "kind": "question",
                "fieldCount": fields.len(),
                "fields": [field],
            });
            if inline {
                data["inlineReply"] = json!(true);
            }
            let mut s = session.clone();
            s["id"] = json!(top);
            let text = message("form", id, &s, true, &title, &question, data);
            deliver_push(state, &t.client, &top, session_id, id, text, true).await;
        }
    }
}

/// Requests answered elsewhere: clear the ones no longer waiting.
async fn answered(state: &AppState, t: &Transition, session_id: &str) {
    let sent: Vec<String> = state
        .db
        .lock()
        .ok()
        .and_then(|conn| {
            let mut st = conn
                .prepare("SELECT id FROM push_sent WHERE session = ?1 AND id <> ?1")
                .ok()?;
            let rows = st.query_map([session_id], |r| r.get::<_, String>(0)).ok()?;
            Some(rows.flatten().collect())
        })
        .unwrap_or_default();
    if sent.is_empty() {
        return;
    }
    let mut waiting = std::collections::HashSet::new();
    for method in ["permissions.list", "forms.list"] {
        let Ok(list) = state
            .bridge
            .call(&t.client, method.into(), json!({ "sessionID": session_id }))
            .await
        else {
            return;
        };
        for item in list.as_array().into_iter().flatten() {
            if let Some(id) = item["id"].as_str() {
                waiting.insert(id.to_owned());
            }
        }
    }
    let gone: Vec<String> = sent
        .into_iter()
        .filter(|id| !waiting.contains(id))
        .collect();
    clear(state, &gone).await;
}

async fn turn(state: &AppState, t: &Transition, session: &Value) {
    let mut session = session.clone();
    virtual_directory(state, &t.client, &mut session);
    let session = &session;
    let id = session["id"].as_str().unwrap_or_default().to_owned();
    let failed = t.event == "session.failed";
    let title = session["title"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or("OpenCode")
        .to_owned();
    let mut data = json!({ "outcome": if failed { "failed" } else { "succeeded" } });
    if let Some(text) = last_text(state, &t.client, &id).await {
        data["text"] = json!(clip(&text, 600));
    }
    let text = message(
        "turn",
        &id,
        session,
        false,
        &title,
        if failed { "Failed" } else { "Finished" },
        data,
    );
    deliver_push(state, &t.client, &id, &id, &id, text, false).await;
}

/// The final assistant reply's text (for the notification excerpt).
async fn last_text(state: &AppState, client: &str, session: &str) -> Option<String> {
    let response = state
        .bridge
        .call(
            client,
            "api.request".into(),
            json!({ "method": "GET", "path": format!("/api/session/{session}/message") }),
        )
        .await
        .ok()?;
    let list = response["data"]["data"].as_array()?.clone();
    for m in list {
        match m["type"].as_str() {
            Some("user") => return None,
            Some("assistant") => {
                let text: Vec<String> = m["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|c| c["type"] == "text")
                    .filter_map(|c| c["text"].as_str().map(str::to_owned))
                    .collect();
                if !text.is_empty() {
                    return Some(text.join("\n"));
                }
            }
            _ => {}
        }
    }
    None
}

/// iOS notify-plugin protocol: one `{title, body, sessionID, status}` box per
/// prompted run, or every run with Always Notify.
async fn ios_finished(state: &AppState, session: &Value, failed: bool) {
    let Some(id) = session["id"].as_str() else {
        return;
    };
    let row: Option<(String, bool, bool)> = state.db.lock().ok().and_then(|conn| {
        conn.query_row(
            "SELECT callback_url, pending, always FROM push_sessions WHERE session = ?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .ok()
    });
    let Some((url, pending, always)) = row else {
        return;
    };
    if !pending && !always {
        return;
    }
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "UPDATE push_sessions SET pending = false WHERE session = ?1",
            [id],
        );
    }
    let title = clip(
        session["title"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or("OpenCode"),
        80,
    );
    let body = if failed {
        "Stopped because of an error."
    } else {
        "Finished."
    };
    let payload = json!({ "title": title, "body": body, "sessionID": id, "status": if failed { "failed" } else { "succeeded" } }).to_string();
    let found = phones(state, "kind = 'ios' AND callback_url = ?1", &[&url])
        .ok()
        .and_then(|p| p.into_iter().next());
    let body = match found {
        Some(phone) if url.contains("/v2/") => {
            match seal(&phone.secret, seal_id(&phone), payload.as_bytes()) {
                Some(b) => json!({ "box": b }),
                None => json!({}),
            }
        }
        // Not paired (or a v1 callback): a generic alert with nothing in it.
        _ => json!({}),
    };
    let phone = Phone {
        id: String::new(),
        kind: "ios".into(),
        user: None,
        name: String::new(),
        platform: String::new(),
        callback: url,
        expires_at: 0,
        secret: Vec::new(),
        level: String::new(),
        muted: Vec::new(),
        created_at: 0,
        updated_at: 0,
    };
    post(state, &phone, body).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sealed_boxes_open_with_the_phones_key() {
        // Phone side: its own key pair; derive the same secret from the server key.
        let rng = ring::rand::SystemRandom::new();
        let phone = agreement::EphemeralPrivateKey::generate(&agreement::ECDH_P256, &rng).unwrap();
        let phone_pub = STANDARD.encode(phone.compute_public_key().unwrap().as_ref());
        let (server_pub, secret) = agree(&phone_pub, "dev1").unwrap();
        let server = agreement::UnparsedPublicKey::new(
            &agreement::ECDH_P256,
            STANDARD.decode(&server_pub).unwrap(),
        );
        let phone_secret = agreement::agree_ephemeral(phone, &server, |shared| {
            let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, b"dev1").extract(shared);
            let mut key = vec![0u8; 32];
            prk.expand(&[CONTEXT.as_bytes()], Len(32))
                .unwrap()
                .fill(&mut key)
                .unwrap();
            key
        })
        .unwrap();
        assert_eq!(secret, phone_secret);
        let sealed = STANDARD
            .decode(seal(&secret, "dev1", b"{\"v\":1}").unwrap())
            .unwrap();
        let (nonce, rest) = sealed.split_at(12);
        let key = aead::LessSafeKey::new(
            aead::UnboundKey::new(&aead::AES_256_GCM, &phone_secret).unwrap(),
        );
        let mut data = rest.to_vec();
        let plain = key
            .open_in_place(
                aead::Nonce::try_assume_unique_for_key(nonce).unwrap(),
                aead::Aad::from(format!("{CONTEXT}:dev1").as_bytes()),
                &mut data,
            )
            .unwrap();
        assert_eq!(plain, b"{\"v\":1}");
        assert!(agree("not a key", "x").is_none());
    }

    #[test]
    fn callbacks_are_checked() {
        assert!(callback_ok("https://relay.example/v2/notify/abc"));
        assert!(!callback_ok("http://relay.example/v2/notify/abc"));
        assert!(!callback_ok("https://u:p@relay.example/x"));
        assert!(ios_callback_ok(&format!("{RELAY}/v2/notify/abc_-1")));
        assert!(!ios_callback_ok("https://evil.example/v2/notify/abc"));
        assert!(!ios_callback_ok(&format!("{RELAY}/v2/notify/a/b")));
    }

    #[test]
    fn big_messages_are_cut_to_fit() {
        let session = json!({ "id": "ses_1", "directory": "/srv/app" });
        let data = json!({ "outcome": "succeeded", "text": "x".repeat(5000) });
        let text = message("turn", "ses_1", &session, false, "T", "Finished", data);
        assert!(text.len() <= MAX_MESSAGE);
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["data"]["truncated"], true);
        assert_eq!(v["data"]["outcome"], "succeeded");
    }
}
