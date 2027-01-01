//! Discord notifications and answers over HTTP only (docs/discord.md).
//!
//! The manager posts to channels with the bot's REST API, and Discord sends
//! button, select and modal clicks to `/api/discord/interactions` (the app's
//! Interactions Endpoint URL), so no gateway connection is ever opened.

use crate::{live::Transition, ApiError, AppState, Result};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use base64::Engine;
use duckdb::{params, OptionalExt};
use rand::RngCore;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS discord_config (
    id INTEGER PRIMARY KEY,
    config TEXT NOT NULL,
    token BLOB,
    last_status TEXT
);
CREATE TABLE IF NOT EXISTS discord_prompts (
    token TEXT PRIMARY KEY,
    client TEXT NOT NULL,
    session TEXT NOT NULL,
    kind TEXT NOT NULL,
    request_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    message_id TEXT,
    payload TEXT NOT NULL,
    answers TEXT NOT NULL,
    created_at BIGINT NOT NULL
);
"#;

/// What a rule can send. `session.done` and `subagents.done` come from live.rs.
pub const EVENTS: &[&str] = &[
    "session.done",
    "subagents.done",
    "session.idle_subagents_running",
    "permission.asked",
    "form.created",
    "session.idle",
    "session.failed",
    "session.interrupted",
    "session.busy",
];
const MAX_RULES: usize = 20;
const MAX_ALLOWED: usize = 100;
/// Unanswered prompts are forgotten after a week; their buttons then say so.
const PROMPT_SECONDS: i64 = 7 * 24 * 3600;
/// View Channel, Send Messages, Embed Links, Read Message History.
const BOT_PERMISSIONS: u64 = 1024 | 2048 | 16384 | 65536;
const BLURPLE: u32 = 0x5865F2;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Rule {
    pub id: String,
    pub name: String,
    pub events: Vec<String>,
    /// Client ids; empty for every client; `!id` leaves one out (only
    /// exclusions: every client but those, new ones included).
    pub clients: Vec<String>,
    pub channel_id: String,
    /// Put in front of the message, e.g. `@here` or `<@&role>`.
    pub mention: String,
    /// Also send run events of subagent sessions.
    pub subagents: bool,
    pub enabled: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub enabled: bool,
    pub application_id: String,
    pub public_key: String,
    pub guild_id: String,
    pub allowed_users: Vec<String>,
    pub allowed_roles: Vec<String>,
    pub rules: Vec<Rule>,
}

#[derive(Clone, Default)]
struct Loaded {
    config: Config,
    token: Option<String>,
    last_status: Option<String>,
}

#[derive(Clone)]
pub struct Discord {
    cache: Arc<Mutex<Option<Arc<Loaded>>>>,
    /// One poster at a time, so a request repeated in quick status frames is posted once.
    posting: Arc<tokio::sync::Mutex<()>>,
    sends: Arc<tokio::sync::Semaphore>,
}

impl Default for Discord {
    fn default() -> Self {
        Self {
            cache: Arc::default(),
            posting: Arc::default(),
            sends: Arc::new(tokio::sync::Semaphore::new(8)),
        }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/discord",
            get(get_config).put(put_config).delete(delete_config),
        )
        .route("/api/discord/guilds", get(guilds))
        .route("/api/discord/guilds/{guild}/channels", get(channels))
        .route("/api/discord/guilds/{guild}/roles", get(roles))
        .route("/api/discord/test", post(test))
        .route("/api/discord/interactions", post(interactions))
}

/* ---------- configuration ---------- */

fn lock_cache(state: &AppState) -> std::sync::MutexGuard<'_, Option<Arc<Loaded>>> {
    state
        .discord
        .cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

fn loaded(state: &AppState) -> Result<Arc<Loaded>> {
    if let Some(current) = lock_cache(state).clone() {
        return Ok(current);
    }
    let row = {
        let conn = state.db.lock()?;
        conn.query_row(
            "SELECT config, token, last_status FROM discord_config WHERE id = 1",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<Vec<u8>>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?
    };
    let current = match row {
        None => Loaded::default(),
        Some((config, token, last_status)) => Loaded {
            config: serde_json::from_str(&config).unwrap_or_default(),
            token: match token {
                Some(sealed) => Some(
                    String::from_utf8(state.sync.vault.unseal("discord", &sealed)?)
                        .map_err(|_| ApiError::bad_request("Unreadable bot token"))?,
                ),
                None => None,
            },
            last_status,
        },
    };
    let current = Arc::new(current);
    *lock_cache(state) = Some(current.clone());
    Ok(current)
}

fn save(state: &AppState, next: &Loaded) -> Result<()> {
    let sealed = match &next.token {
        Some(token) => Some(state.sync.vault.seal("discord", token.as_bytes())?),
        None => None,
    };
    {
        let conn = state.db.lock()?;
        conn.execute(
            "INSERT OR REPLACE INTO discord_config (id, config, token, last_status) VALUES (1, ?1, ?2, ?3)",
            params![
                serde_json::to_string(&next.config).unwrap_or_default(),
                sealed,
                next.last_status
            ],
        )?;
    }
    *lock_cache(state) = Some(Arc::new(next.clone()));
    Ok(())
}

/// Remembers the latest Discord result for the settings page (written only when it changes).
fn record(state: &AppState, status: std::result::Result<(), String>) {
    let status = match status {
        Ok(()) => "sent".to_owned(),
        Err(error) => error,
    };
    let Ok(current) = loaded(state) else { return };
    if current.last_status.as_deref() == Some(status.as_str()) {
        return;
    }
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "UPDATE discord_config SET last_status = ?1 WHERE id = 1",
            [&status],
        );
    }
    let mut next = (*current).clone();
    next.last_status = Some(status);
    *lock_cache(state) = Some(Arc::new(next));
}

fn snowflake(value: &str) -> bool {
    (5..=25).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit())
}

fn one_line(value: &str, max: usize) -> bool {
    value.chars().count() <= max && !value.chars().any(char::is_control)
}

#[derive(Deserialize)]
struct Input {
    enabled: Option<bool>,
    application_id: Option<String>,
    public_key: Option<String>,
    bot_token: Option<String>,
    guild_id: Option<String>,
    allowed_users: Option<Vec<String>>,
    allowed_roles: Option<Vec<String>>,
    rules: Option<Vec<Rule>>,
}

fn validate_rules(rules: &mut [Rule]) -> Result<()> {
    if rules.len() > MAX_RULES {
        return Err(ApiError::bad_request("At most 20 rules"));
    }
    for rule in rules.iter_mut() {
        rule.name = rule.name.trim().to_owned();
        rule.channel_id = rule.channel_id.trim().to_owned();
        rule.mention = rule.mention.trim().to_owned();
        if rule.id.is_empty() {
            rule.id = uuid::Uuid::new_v4().to_string();
        }
        let events_ok = !rule.events.is_empty()
            && rule.events.len() <= EVENTS.len()
            && rule.events.iter().all(|e| EVENTS.contains(&e.as_str()));
        if !one_line(&rule.id, 64)
            || !one_line(&rule.name, 80)
            || !one_line(&rule.mention, 200)
            || rule.clients.len() > 100
            || rule.clients.iter().any(|c| !one_line(c, 65))
        {
            return Err(ApiError::bad_request("Invalid rule"));
        }
        if !snowflake(&rule.channel_id) {
            return Err(ApiError::bad_request("Each rule needs a channel"));
        }
        if !events_ok {
            return Err(ApiError::bad_request("Each rule needs known events"));
        }
    }
    Ok(())
}

fn apply(current: &Loaded, input: Input) -> Result<Loaded> {
    let mut next = current.clone();
    let config = &mut next.config;
    if let Some(id) = input.application_id {
        let id = id.trim().to_owned();
        if !id.is_empty() && !snowflake(&id) {
            return Err(ApiError::bad_request("Invalid application ID"));
        }
        config.application_id = id;
    }
    if let Some(key) = input.public_key {
        let key = key.trim().to_ascii_lowercase();
        if !key.is_empty() && (key.len() != 64 || hex::decode(&key).is_err()) {
            // A 32-character mixed-case value is the OAuth2 Client Secret, a common mix-up.
            let hint = if key.len() == 32 && !key.bytes().all(|b| b.is_ascii_hexdigit()) {
                " You pasted the Client Secret from the OAuth2 page; it is not used here."
            } else {
                ""
            };
            // The id from this request or the saved one, for a direct link to the right page.
            let app = Some(config.application_id.as_str())
                .filter(|id| snowflake(id))
                .map(|id| {
                    format!(" Open https://discord.com/developers/applications/{id}/information")
                })
                .unwrap_or_default();
            return Err(ApiError::bad_request(format!(
                "Wrong Public Key.{hint} Copy “Public Key” (64 characters, 0-9 and a-f) from General Information, under Application ID.{app}"
            )));
        }
        config.public_key = key;
    }
    if let Some(guild) = input.guild_id {
        let guild = guild.trim().to_owned();
        if !guild.is_empty() && !snowflake(&guild) {
            return Err(ApiError::bad_request("Invalid server ID"));
        }
        config.guild_id = guild;
    }
    for (list, target, what) in [
        (input.allowed_users, &mut config.allowed_users, "user"),
        (input.allowed_roles, &mut config.allowed_roles, "role"),
    ] {
        if let Some(list) = list {
            let list: Vec<String> = list.into_iter().map(|v| v.trim().to_owned()).collect();
            if list.len() > MAX_ALLOWED || list.iter().any(|v| !snowflake(v)) {
                return Err(ApiError::bad_request(format!("Invalid {what} ID")));
            }
            *target = list;
        }
    }
    if let Some(mut rules) = input.rules {
        validate_rules(&mut rules)?;
        config.rules = rules;
    }
    if let Some(token) = input.bot_token.map(|t| t.trim().to_owned()) {
        if !token.is_empty() {
            if !one_line(&token, 256) || token.contains(' ') {
                return Err(ApiError::bad_request("Invalid bot token"));
            }
            next.token = Some(token);
        }
    }
    if let Some(enabled) = input.enabled {
        next.config.enabled = enabled;
    }
    let config = &next.config;
    if config.enabled
        && (config.application_id.is_empty()
            || config.public_key.is_empty()
            || next.token.is_none()
            || config.guild_id.is_empty())
    {
        return Err(ApiError::bad_request(
            "Add the application ID, public key, bot token and server first",
        ));
    }
    Ok(next)
}

fn public(state: &AppState, current: &Loaded) -> Value {
    let config = &current.config;
    let base = state.config.public_url.trim_end_matches('/');
    json!({
        "enabled": config.enabled,
        "application_id": config.application_id,
        "public_key": config.public_key,
        "has_token": current.token.is_some(),
        "guild_id": config.guild_id,
        "allowed_users": config.allowed_users,
        "allowed_roles": config.allowed_roles,
        "rules": config.rules,
        "interactions_url": format!("{base}/api/discord/interactions"),
        "invite_url": (!config.application_id.is_empty()).then(|| format!(
            "https://discord.com/oauth2/authorize?client_id={}&scope=bot&permissions={BOT_PERMISSIONS}",
            config.application_id
        )),
        "last_status": current.last_status,
    })
}

async fn get_config(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    Ok(Json(public(&state, &*loaded(&state)?)))
}

async fn put_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<Input>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let next = apply(&*loaded(&state)?, input)?;
    save(&state, &next)?;
    Ok(Json(public(&state, &next)))
}

async fn delete_config(State(state): State<AppState>, headers: HeaderMap) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    {
        let conn = state.db.lock()?;
        conn.execute_batch("DELETE FROM discord_config; DELETE FROM discord_prompts;")?;
    }
    *lock_cache(&state) = Some(Arc::new(Loaded::default()));
    Ok(StatusCode::NO_CONTENT)
}

fn bot_token(state: &AppState) -> Result<String> {
    loaded(state)?
        .token
        .clone()
        .ok_or_else(|| ApiError::bad_request("Save a bot token first"))
}

fn discord_error(error: String) -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, format!("Discord: {error}"))
}

async fn guilds(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let token = bot_token(&state)?;
    let list = request(Some(&token), Method::GET, "/users/@me/guilds", None)
        .await
        .map_err(discord_error)?;
    let guilds: Vec<Value> = list
        .as_array()
        .into_iter()
        .flatten()
        .map(|g| json!({ "id": g["id"], "name": g["name"] }))
        .collect();
    Ok(Json(json!(guilds)))
}

async fn channels(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild): Path<String>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    if !snowflake(&guild) {
        return Err(ApiError::bad_request("Invalid server ID"));
    }
    let token = bot_token(&state)?;
    let list = request(
        Some(&token),
        Method::GET,
        &format!("/guilds/{guild}/channels"),
        None,
    )
    .await
    .map_err(discord_error)?;
    let all = list.as_array().cloned().unwrap_or_default();
    let categories: HashMap<&str, (&str, i64)> = all
        .iter()
        .filter(|c| c["type"] == 4)
        .filter_map(|c| {
            Some((
                c["id"].as_str()?,
                (
                    c["name"].as_str().unwrap_or_default(),
                    c["position"].as_i64().unwrap_or(0),
                ),
            ))
        })
        .collect();
    // Text and announcement channels, in the order Discord shows them.
    let mut text: Vec<(i64, i64, Value)> = all
        .iter()
        .filter(|c| c["type"] == 0 || c["type"] == 5)
        .map(|c| {
            let parent = c["parent_id"].as_str().and_then(|p| categories.get(p));
            (
                parent.map(|p| p.1 + 1).unwrap_or(0),
                c["position"].as_i64().unwrap_or(0),
                json!({
                    "id": c["id"], "name": c["name"], "type": c["type"],
                    "parent": parent.map(|p| p.0),
                }),
            )
        })
        .collect();
    text.sort_by_key(|(category, position, _)| (*category, *position));
    Ok(Json(json!(text
        .into_iter()
        .map(|(_, _, c)| c)
        .collect::<Vec<_>>())))
}

async fn roles(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(guild): Path<String>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    if !snowflake(&guild) {
        return Err(ApiError::bad_request("Invalid server ID"));
    }
    let token = bot_token(&state)?;
    let list = request(
        Some(&token),
        Method::GET,
        &format!("/guilds/{guild}/roles"),
        None,
    )
    .await
    .map_err(discord_error)?;
    let mut roles: Vec<Value> = list
        .as_array()
        .into_iter()
        .flatten()
        // Bot roles cannot be given to people.
        .filter(|r| r["managed"] != true)
        .cloned()
        .collect();
    roles.sort_by_key(|r| -r["position"].as_i64().unwrap_or(0));
    Ok(Json(json!(roles
        .iter()
        .map(|r| json!({ "id": r["id"], "name": r["name"], "color": r["color"].as_u64().unwrap_or(0) }))
        .collect::<Vec<_>>())))
}

#[derive(Deserialize)]
struct TestInput {
    channel_id: String,
}

async fn test(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(input): Json<TestInput>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    if !snowflake(&input.channel_id) {
        return Err(ApiError::bad_request("Invalid channel ID"));
    }
    let token = bot_token(&state)?;
    let result = request(
        Some(&token),
        Method::POST,
        &format!("/channels/{}/messages", input.channel_id),
        Some(&json!({
            "content": "✅ OSB Manager can post in this channel.",
            "allowed_mentions": { "parse": [] },
        })),
    )
    .await
    .map(|_| ());
    record(&state, result.clone());
    Ok(Json(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    }))
}

/* ---------- Discord REST ---------- */

fn api_base() -> String {
    std::env::var("OSB_DISCORD_API")
        .unwrap_or_else(|_| "https://discord.com/api/v10".into())
        .trim_end_matches('/')
        .to_owned()
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(15))
            .build()
            .expect("http client")
    })
}

/// One Discord API call; a rate limit is waited out once.
async fn request(
    token: Option<&str>,
    method: Method,
    path: &str,
    body: Option<&Value>,
) -> std::result::Result<Value, String> {
    for attempt in 0..2 {
        let mut call = http()
            .request(method.clone(), format!("{}{path}", api_base()))
            .header(
                "user-agent",
                "DiscordBot (https://github.com/dtvnpoc/osbmanager, 0.2)",
            );
        if let Some(token) = token {
            call = call.header("authorization", format!("Bot {token}"));
        }
        if let Some(body) = body {
            call = call.json(body);
        }
        let response = call.send().await.map_err(|e| {
            if e.is_timeout() {
                "Discord timed out".to_owned()
            } else {
                "Could not reach Discord".to_owned()
            }
        })?;
        let status = response.status();
        let value: Value = response.json().await.unwrap_or(Value::Null);
        if status.as_u16() == 429 && attempt == 0 {
            let wait = value["retry_after"].as_f64().unwrap_or(1.0).clamp(0.1, 5.0);
            tokio::time::sleep(Duration::from_secs_f64(wait)).await;
            continue;
        }
        if status.is_success() {
            return Ok(value);
        }
        let message = value["message"].as_str().unwrap_or("request failed");
        return Err(format!("HTTP {}: {}", status.as_u16(), cut(message, 200)));
    }
    Err("HTTP 429: rate limited".into())
}

/// Posts plain text to a channel with the saved bot (automations). Mentions in
/// the text work, since an admin wrote it.
pub(crate) async fn send_text(
    state: &AppState,
    channel: &str,
    text: &str,
) -> std::result::Result<(), String> {
    if !snowflake(channel) {
        return Err("Invalid channel ID".into());
    }
    let token = bot_token(state).map_err(|e| e.message().to_owned())?;
    let content = cut(text, 2000);
    if content.trim().is_empty() {
        return Err("Empty message".into());
    }
    let result = request(
        Some(&token),
        Method::POST,
        &format!("/channels/{channel}/messages"),
        Some(&json!({ "content": content, "allowed_mentions": { "parse": ["users", "roles", "everyone"] } })),
    )
    .await
    .map(|_| ());
    record(state, result.clone());
    result
}

/* ---------- prompts: posted requests waiting for a click ---------- */

#[derive(Clone, Debug)]
struct Prompt {
    token: String,
    client: String,
    session: String,
    kind: String,
    request_id: String,
    channel_id: String,
    message_id: Option<String>,
    /// `{meta, item}`: what the message shows and the request itself.
    payload: Value,
    /// Form answers chosen so far: field index -> option indexes.
    answers: Map<String, Value>,
}

const PROMPT_COLUMNS: &str =
    "token, client, session, kind, request_id, channel_id, message_id, payload, answers";

fn prompt_row(row: &duckdb::Row<'_>) -> duckdb::Result<Prompt> {
    let payload: String = row.get(7)?;
    let answers: String = row.get(8)?;
    Ok(Prompt {
        token: row.get(0)?,
        client: row.get(1)?,
        session: row.get(2)?,
        kind: row.get(3)?,
        request_id: row.get(4)?,
        channel_id: row.get(5)?,
        message_id: row.get(6)?,
        payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
        answers: serde_json::from_str(&answers).unwrap_or_default(),
    })
}

fn prompts_where(state: &AppState, filter: &str, values: &[&str]) -> Result<Vec<Prompt>> {
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(&format!(
        "SELECT {PROMPT_COLUMNS} FROM discord_prompts WHERE {filter} ORDER BY created_at"
    ))?;
    let rows = statement
        .query_map(duckdb::params_from_iter(values.iter()), prompt_row)?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn insert_prompt(state: &AppState, prompt: &Prompt) -> Result<()> {
    let conn = state.db.lock()?;
    let now = crate::auth::now();
    conn.execute(
        "DELETE FROM discord_prompts WHERE created_at < ?1",
        [now - PROMPT_SECONDS],
    )?;
    conn.execute(
        "INSERT INTO discord_prompts (token, client, session, kind, request_id, channel_id, message_id, payload, answers, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            prompt.token,
            prompt.client,
            prompt.session,
            prompt.kind,
            prompt.request_id,
            prompt.channel_id,
            prompt.message_id,
            prompt.payload.to_string(),
            Value::Object(prompt.answers.clone()).to_string(),
            now
        ],
    )?;
    Ok(())
}

fn delete_prompts(state: &AppState, tokens: &[String]) {
    if let Ok(conn) = state.db.lock() {
        for token in tokens {
            let _ = conn.execute("DELETE FROM discord_prompts WHERE token = ?1", [token]);
        }
    }
}

fn new_token() -> String {
    let mut bytes = [0_u8; 12];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/* ---------- message rendering ---------- */

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Components V2 messages (flag `IS_COMPONENTS_V2`): no `content` or embeds,
/// everything is a component, laid out in one coloured Container.
const COMPONENTS_V2: u64 = 1 << 15;
/// A select option that opens a text popup ("Other…", custom answers).
const OTHER: &str = "other";

fn link_button(url: &str, label: &str) -> Value {
    json!({ "type": 2, "style": 5, "label": label, "url": url })
}

fn button(token: &str, action: &str, style: u8, label: &str) -> Value {
    json!({ "type": 2, "style": style, "label": label, "custom_id": format!("osb:{token}:{action}") })
}

fn text(content: impl Into<String>) -> Value {
    json!({ "type": 10, "content": content.into() })
}

fn row(components: Vec<Value>) -> Value {
    json!({ "type": 1, "components": components })
}

fn separator() -> Value {
    json!({ "type": 14, "divider": true, "spacing": 1 })
}

/// `### title`, then the session title linking to the session. Discord
/// doesn't render links inside headings, so the link goes on the line below.
fn heading(title: &str, meta: &Value) -> Value {
    let session =
        cut(meta["title"].as_str().unwrap_or("Untitled session"), 200).replace(['[', ']'], "");
    let link = meta["link"].as_str().unwrap_or_default();
    let title = cut(title, 200);
    if link.is_empty() {
        text(format!("### {title}\n{session}"))
    } else {
        text(format!("### {title}\n[{session}]({link})"))
    }
}

/// Computer and folder in small text.
fn footer(meta: &Value) -> Value {
    let mut parts = vec![format!(
        "🖥️ {}",
        cut(meta["client"].as_str().unwrap_or("?"), 120)
    )];
    if let Some(dir) = meta["directory"].as_str().filter(|d| !d.is_empty()) {
        parts.push(format!("📁 `{}`", cut(dir, 200).replace('`', "ʼ")));
    }
    text(format!("-# {}", parts.join(" · ")))
}

/// The mention (when any) above one accented container.
fn v2_message(mention: Option<&str>, accent: u32, inner: Vec<Value>) -> Value {
    let mut components = Vec::new();
    let mention = mention.filter(|m| !m.is_empty());
    if let Some(m) = mention {
        components.push(text(m));
    }
    components.push(json!({ "type": 17, "accent_color": accent, "components": inner }));
    json!({
        "flags": COMPONENTS_V2,
        "components": components,
        "allowed_mentions": allowed_mentions(mention.unwrap_or_default()),
    })
}

fn status_message(event: &str, meta: &Value, mention: &str) -> Value {
    let (title, color) = match event {
        "session.done" => ("✅ All work finished", 0x23A55A),
        "subagents.done" => ("🧩 All subagents finished", 0x23A55A),
        "session.idle_subagents_running" => ("⏳ Reply done, subagents still running", 0xF0B232),
        "session.idle" => ("💬 Reply finished", BLURPLE),
        "session.failed" => ("❌ Run failed", 0xF23F43),
        "session.interrupted" => ("⏹️ Run stopped", 0x80848E),
        "session.busy" => ("▶️ Run started", BLURPLE),
        _ => ("OpenCode", BLURPLE),
    };
    let mut inner = vec![heading(title, meta), footer(meta)];
    if let Some(link) = meta["link"].as_str().filter(|l| !l.is_empty()) {
        inner.push(row(vec![link_button(link, "Open")]));
    }
    v2_message(Some(mention), color, inner)
}

fn allowed_mentions(mention: &str) -> Value {
    if mention.is_empty() {
        json!({ "parse": [] })
    } else {
        json!({ "parse": ["users", "roles", "everyone"] })
    }
}

fn code_block(text: &str) -> String {
    format!("```\n{}\n```", text.replace("```", "ʼʼʼ"))
}

fn permission_message(prompt: &Prompt, mention: &str) -> Value {
    let meta = &prompt.payload["meta"];
    let item = &prompt.payload["item"];
    let mut body = format!(
        "**{}**",
        cut(item["action"].as_str().unwrap_or("permission"), 200)
    );
    if let Some(message) = item["message"].as_str().filter(|m| !m.is_empty()) {
        body.push('\n');
        body.push_str(&cut(message, 1500));
    }
    let resources: Vec<String> = item["resources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(10)
        .map(|r| cut(r, 300))
        .collect();
    if !resources.is_empty() {
        body.push('\n');
        body.push_str(&code_block(&cut(&resources.join("\n"), 1800)));
    }
    let mut inner = vec![
        heading("🔐 Permission needed", meta),
        text(body),
        footer(meta),
        separator(),
        row(vec![json!({
            "type": 3,
            "custom_id": format!("osb:{}:decide", prompt.token),
            "placeholder": "Choose an answer…",
            "options": [
                { "label": "Allow once", "value": "once", "emoji": { "name": "✅" } },
                { "label": "Always allow", "value": "always", "emoji": { "name": "♾️" },
                  "description": "Don't ask again for this in the session" },
                { "label": "Deny", "value": "reject", "emoji": { "name": "⛔" } },
            ],
        })]),
    ];
    if let Some(link) = meta["link"].as_str().filter(|l| !l.is_empty()) {
        inner.push(row(vec![link_button(link, "Open")]));
    }
    v2_message(Some(mention), 0xF0B232, inner)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Form {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    fields: Vec<Field>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Field {
    key: String,
    #[serde(rename = "type")]
    kind: String,
    title: Option<String>,
    description: Option<String>,
    #[serde(default)]
    required: bool,
    placeholder: Option<String>,
    #[serde(default)]
    options: Vec<Choice>,
    #[serde(default)]
    custom: bool,
    default: Option<Value>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Choice {
    value: String,
    #[serde(default)]
    label: String,
    description: Option<String>,
}

impl Choice {
    fn shown(&self) -> &str {
        if self.label.is_empty() {
            &self.value
        } else {
            &self.label
        }
    }
}

impl Field {
    /// The title, else the description (untitled OpenCode prompts), else the key.
    fn name(&self) -> &str {
        self.title
            .as_deref()
            .filter(|t| !t.is_empty())
            .or(self.description.as_deref().filter(|d| !d.is_empty()))
            .unwrap_or(&self.key)
    }

    fn answerable(&self) -> bool {
        self.kind != "external"
    }

    /// A string field that also takes a typed answer: its select gets "Other…".
    fn other(&self) -> bool {
        self.kind == "string" && self.custom
    }

    /// Fixed choices that fit a Discord select (25 options, one kept for
    /// "Other…"), as (label, description). None: answered by typing.
    fn choices(&self) -> Option<Vec<(String, Option<String>)>> {
        let room = if self.other() { 24 } else { 25 };
        match self.kind.as_str() {
            "boolean" => Some(vec![("Yes".into(), None), ("No".into(), None)]),
            "string" | "multiselect" if !self.options.is_empty() && self.options.len() <= room => {
                Some(
                    self.options
                        .iter()
                        .map(|o| (o.shown().to_owned(), o.description.clone()))
                        .collect(),
                )
            }
            _ => None,
        }
    }
}

fn form_of(prompt: &Prompt) -> Option<Form> {
    serde_json::from_value(prompt.payload["item"].clone()).ok()
}

fn answerable(form: &Form) -> impl Iterator<Item = (usize, &Field)> {
    form.fields
        .iter()
        .enumerate()
        .filter(|(_, f)| f.answerable())
}

/// Typed-answer fields (no select): answered together in one popup (5 at most).
fn typed(form: &Form) -> Vec<usize> {
    answerable(form)
        .filter(|(_, f)| f.choices().is_none())
        .map(|(i, _)| i)
        .collect()
}

/// Everything fits in the message: up to 8 questions (Discord allows 40
/// components) and a popup for the typed ones.
fn fits(form: &Form) -> bool {
    let count = answerable(form).count();
    (1..=8).contains(&count) && typed(form).len() <= 5
}

/// One single-choice question: picking an option answers at once.
fn instant(form: &Form) -> bool {
    let mut fields = answerable(form);
    matches!(
        (fields.next(), fields.next()),
        (Some((_, f)), None) if f.kind != "multiselect" && f.choices().is_some()
    )
}

fn select(
    custom_id: String,
    field: &Field,
    choices: &[(String, Option<String>)],
    chosen: &[String],
    typed: Option<&str>,
) -> Value {
    let mut options: Vec<Value> = choices
        .iter()
        .enumerate()
        .map(|(i, (label, description))| {
            let mut option = json!({
                "label": cut(label, 100),
                "value": i.to_string(),
                "default": typed.is_none() && chosen.iter().any(|c| c == &i.to_string()),
            });
            if let Some(d) = description.as_deref().filter(|d| !d.is_empty()) {
                option["description"] = json!(cut(d, 100));
            }
            option
        })
        .collect();
    if field.other() {
        options.push(json!({
            "label": typed.map_or_else(|| "Other…".to_owned(), |t| cut(t, 100)),
            "value": OTHER,
            "description": "Type your own answer",
            "emoji": { "name": "✏️" },
            "default": typed.is_some(),
        }));
    }
    let multi = field.kind == "multiselect";
    json!({
        "type": 3,
        "custom_id": custom_id,
        "placeholder": cut(field.name(), 150),
        "options": options,
        "min_values": if multi || !field.required { 0 } else { 1 },
        "max_values": if multi { choices.len() } else { 1 },
    })
}

/// Option indexes chosen so far for field `index`, falling back to its default.
fn chosen(field: &Field, answers: &Map<String, Value>, index: usize) -> Vec<String> {
    if let Some(list) = answers.get(&index.to_string()).and_then(Value::as_array) {
        return list
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
    }
    let position = |value: &str| field.options.iter().position(|o| o.value == value);
    match (&field.default, field.kind.as_str()) {
        (Some(Value::Bool(b)), "boolean") => vec![if *b { "0" } else { "1" }.into()],
        (Some(Value::String(s)), _) => position(s).map(|i| vec![i.to_string()]).unwrap_or_default(),
        (Some(Value::Array(list)), _) => list
            .iter()
            .filter_map(|v| v.as_str().and_then(position))
            .map(|i| i.to_string())
            .collect(),
        _ => Vec::new(),
    }
}

/// What was typed for field `index` (an "Other…" answer or a text field).
fn typed_answer(answers: &Map<String, Value>, index: usize) -> Option<&str> {
    answers.get(&index.to_string()).and_then(Value::as_str)
}

fn form_message(prompt: &Prompt, mention: Option<&str>) -> Value {
    let meta = &prompt.payload["meta"];
    let link = meta["link"].as_str().unwrap_or_default();
    let Some(form) = form_of(prompt) else {
        return v2_message(None, BLURPLE, vec![text("Unreadable question")]);
    };
    let token = &prompt.token;
    let title = if form.title.is_empty() {
        "Question"
    } else {
        &form.title
    };
    let mut inner = vec![heading(&format!("❓ {title}"), meta)];
    let several = form.fields.len() > 1;
    let room = fits(&form);
    let mut budget = 3600usize;
    for (i, field) in form.fields.iter().enumerate() {
        // Untitled fields (OpenCode's Web Search choice) are headed by their description.
        let untitled = field.title.as_deref().is_none_or(str::is_empty);
        let shown = field
            .description
            .as_deref()
            .filter(|d| untitled && !d.is_empty());
        let name = shown.map_or_else(|| cut(field.name(), 200), |d| cut(d, 600));
        let mut part = if several {
            format!("**{}. {name}**", i + 1)
        } else {
            format!("**{name}**")
        };
        if field.required {
            part.push_str(" *");
        }
        if let Some(d) = field
            .description
            .as_deref()
            .filter(|d| !d.is_empty() && shown.is_none())
        {
            part.push('\n');
            part.push_str(&cut(d, 600));
        }
        let choices = field.choices();
        if choices.is_none() || !room {
            // No select here: list the options, and show what was typed.
            for option in field.options.iter().take(25) {
                part.push_str(&format!("\n• {}", cut(option.shown(), 100)));
            }
            if let Some(answer) = typed_answer(&prompt.answers, i) {
                part.push_str(&format!("\n> {}", cut(answer, 300).replace('\n', "\n> ")));
            }
        }
        if part.chars().count() > budget {
            inner.push(text("…"));
            break;
        }
        budget -= part.chars().count();
        inner.push(text(part));
        if let (Some(choices), true) = (choices, room) {
            let chosen = chosen(field, &prompt.answers, i);
            let typed = typed_answer(&prompt.answers, i);
            inner.push(row(vec![select(
                format!("osb:{token}:f{i}"),
                field,
                &choices,
                &chosen,
                typed,
            )]));
        }
    }
    inner.push(footer(meta));
    inner.push(separator());
    let mut buttons = Vec::new();
    if room {
        if !typed(&form).is_empty() {
            buttons.push(button(token, "text", 1, "✏️ Answer…"));
        }
        if !instant(&form) {
            buttons.push(button(token, "submit", 3, "Submit"));
        }
        buttons.push(button(token, "cancel", 2, "Dismiss"));
        if !link.is_empty() {
            buttons.push(link_button(link, "Open"));
        }
    } else {
        if !link.is_empty() {
            buttons.push(link_button(link, "Answer in OSB Manager"));
        }
        buttons.push(button(token, "cancel", 2, "Dismiss"));
    }
    inner.push(row(buttons));
    v2_message(mention, BLURPLE, inner)
}

/// A popup with text boxes for `indexes` (typed fields, or one "Other…").
fn text_modal(prompt: &Prompt, form: &Form, indexes: &[usize], action: &str) -> Value {
    let labels: Vec<Value> = indexes
        .iter()
        .filter_map(|&i| form.fields.get(i).map(|f| (i, f)))
        .map(|(i, field)| {
            let other = field.choices().is_some();
            let mut input = json!({
                "type": 4,
                "custom_id": format!("f{i}"),
                "style": if field.kind == "string" { 2 } else { 1 },
                "required": field.required || other,
                "max_length": 4000,
            });
            let hint = if other {
                Some("Your answer".to_owned())
            } else {
                field.placeholder.clone().or_else(|| {
                    (!field.options.is_empty()).then(|| {
                        field
                            .options
                            .iter()
                            .map(|o| o.value.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                })
            };
            if let Some(hint) = hint.filter(|h| !h.is_empty()) {
                input["placeholder"] = json!(cut(&hint, 100));
            }
            let current = typed_answer(&prompt.answers, i)
                .map(str::to_owned)
                .or_else(|| match &field.default {
                    Some(Value::String(s)) if !s.is_empty() && !other => Some(s.clone()),
                    Some(Value::Number(n)) => Some(n.to_string()),
                    Some(Value::Array(list)) => {
                        let text: Vec<&str> = list.iter().filter_map(Value::as_str).collect();
                        (!text.is_empty()).then(|| text.join(", "))
                    }
                    _ => None,
                });
            if let Some(value) = current {
                input["value"] = json!(cut(&value, 4000));
            }
            let mut label =
                json!({ "type": 18, "label": cut(field.name(), 45), "component": input });
            if let Some(d) = field.description.as_deref().filter(|d| !d.is_empty()) {
                label["description"] = json!(cut(d, 100));
            }
            label
        })
        .collect();
    let title = if form.title.is_empty() {
        "Answer"
    } else {
        &form.title
    };
    json!({
        "type": 9,
        "data": {
            "custom_id": format!("osb:{}:{action}", prompt.token),
            "title": cut(title, 45),
            "components": labels,
        },
    })
}

/// Collects `custom_id -> value(s)` from a submitted modal, at any depth.
fn modal_values(node: &Value, out: &mut HashMap<String, Value>) {
    match node {
        Value::Object(map) => {
            if let Some(id) = map.get("custom_id").and_then(Value::as_str) {
                if let Some(values) = map.get("values") {
                    out.insert(id.to_owned(), values.clone());
                } else if let Some(value) = map.get("value") {
                    out.insert(id.to_owned(), value.clone());
                }
            }
            for value in map.values() {
                modal_values(value, out);
            }
        }
        Value::Array(list) => list.iter().for_each(|v| modal_values(v, out)),
        _ => {}
    }
}

/// Turns stored picks (option indexes) and typed text into the answer OpenCode expects.
fn build_answer(
    form: &Form,
    stored: &Map<String, Value>,
) -> std::result::Result<Map<String, Value>, String> {
    let mut answer = Map::new();
    for (i, field) in answerable(form) {
        let value = match stored.get(&i.to_string()) {
            Some(Value::String(text)) if !text.trim().is_empty() => {
                let text = text.trim();
                let bad = || format!("“{}” needs a number.", cut(field.name(), 60));
                Some(match field.kind.as_str() {
                    "number" => json!(text
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .ok_or_else(bad)?),
                    "integer" => json!(text.parse::<i64>().map_err(|_| bad())?),
                    "boolean" => json!(matches!(
                        text.to_ascii_lowercase().as_str(),
                        "yes" | "y" | "true" | "1"
                    )),
                    "multiselect" => json!(text
                        .split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()),
                    _ => json!(text),
                })
            }
            _ if field.choices().is_some() => {
                let indexes: Vec<usize> = chosen(field, stored, i)
                    .iter()
                    .filter_map(|v| v.parse().ok())
                    .collect();
                match field.kind.as_str() {
                    "boolean" => indexes.first().map(|i| json!(*i == 0)),
                    "multiselect" => {
                        let values: Vec<&str> = indexes
                            .iter()
                            .filter_map(|i| field.options.get(*i).map(|o| o.value.as_str()))
                            .collect();
                        (!values.is_empty()).then(|| json!(values))
                    }
                    _ => indexes
                        .first()
                        .and_then(|i| field.options.get(*i))
                        .map(|o| json!(o.value)),
                }
            }
            _ => None,
        };
        match value.or_else(|| field.default.clone()) {
            Some(value) => {
                answer.insert(field.key.clone(), value);
            }
            None if field.required => {
                return Err(format!("Answer “{}” first.", cut(field.name(), 60)));
            }
            None => {}
        }
    }
    Ok(answer)
}

fn answer_summary(form: &Form, answer: &Map<String, Value>) -> String {
    let mut lines = Vec::new();
    for field in &form.fields {
        let Some(value) = answer.get(&field.key) else {
            continue;
        };
        let label = |v: &str| {
            field
                .options
                .iter()
                .find(|o| o.value == v)
                .map(|o| {
                    if o.label.is_empty() {
                        o.value.clone()
                    } else {
                        o.label.clone()
                    }
                })
                .unwrap_or_else(|| v.to_owned())
        };
        let shown = match value {
            Value::String(s) => label(s),
            Value::Bool(b) => if *b { "Yes" } else { "No" }.to_owned(),
            Value::Array(list) => list
                .iter()
                .filter_map(Value::as_str)
                .map(label)
                .collect::<Vec<_>>()
                .join(", "),
            other => other.to_string(),
        };
        lines.push(format!(
            "**{}**: {}",
            cut(field.name(), 80),
            cut(&shown, 300)
        ));
    }
    cut(&lines.join("\n"), 1700)
}

/* ---------- sending ---------- */

fn meta(state: &AppState, client: &str, session: &Value) -> Value {
    let base = state.config.public_url.trim_end_matches('/');
    let id = session["id"].as_str().unwrap_or_default();
    json!({
        "client": state.client_name(client).unwrap_or_else(|_| client.to_owned()),
        "title": session["title"].as_str().filter(|t| !t.is_empty()).unwrap_or("Untitled session"),
        "directory": session["directory"],
        "link": format!("{base}/c/{client}/s/{id}"),
    })
}

/// Sends matching rules for status transitions, off the socket's hot path.
pub fn dispatch(state: &AppState, transitions: &[Transition]) {
    if transitions.is_empty() {
        return;
    }
    let Ok(current) = loaded(state) else { return };
    let Some(token) = current.token.clone().filter(|_| current.config.enabled) else {
        return;
    };
    for transition in transitions {
        if transition.event == "requests.changed" {
            let state = state.clone();
            let transition = transition.clone();
            let token = token.clone();
            tokio::spawn(async move { reconcile(&state, &token, &transition).await });
            continue;
        }
        let is_request = matches!(transition.event, "permission.asked" | "form.created");
        let subagent = transition.session["parent"].is_string();
        let mut targets: Vec<(String, String)> = Vec::new();
        for rule in current.config.rules.iter().filter(|r| {
            r.enabled
                && r.events.iter().any(|e| e == transition.event)
                && crate::client_matches(&r.clients, &transition.client)
                // Requests from subagents still need a person; run events are opt-in.
                && (r.subagents || !subagent || is_request || transition.event.ends_with(".done"))
        }) {
            if !targets
                .iter()
                .any(|(channel, _)| channel == &rule.channel_id)
            {
                targets.push((rule.channel_id.clone(), rule.mention.clone()));
            }
        }
        if targets.is_empty()
            || (transition.event == "permission.asked"
                && crate::network::agent_answers(state, &transition.client, &transition.session))
        {
            continue;
        }
        let state = state.clone();
        let mut transition = transition.clone();
        let token = token.clone();
        tokio::spawn(async move {
            let Ok(_permit) = state.discord.sends.clone().acquire_owned().await else {
                return;
            };
            transition.session =
                crate::live::with_title(&state, &transition.client, &transition.session).await;
            if is_request {
                post_requests(&state, &token, &transition, &targets).await;
            } else {
                let meta = meta(&state, &transition.client, &transition.session);
                for (channel, mention) in &targets {
                    let body = status_message(transition.event, &meta, mention);
                    let result = request(
                        Some(&token),
                        Method::POST,
                        &format!("/channels/{channel}/messages"),
                        Some(&body),
                    )
                    .await;
                    record(&state, result.map(|_| ()));
                }
            }
        });
    }
}

/// Posts each pending permission or question of the session to every target channel once.
async fn post_requests(
    state: &AppState,
    token: &str,
    transition: &Transition,
    targets: &[(String, String)],
) {
    let _one = state.discord.posting.lock().await;
    let Some(session_id) = transition.session["id"].as_str() else {
        return;
    };
    let (kind, method) = if transition.event == "permission.asked" {
        ("permission", "permissions.list")
    } else {
        ("form", "forms.list")
    };
    let Ok(list) = state
        .bridge
        .call(
            &transition.client,
            method.into(),
            json!({ "sessionID": session_id }),
        )
        .await
    else {
        return;
    };
    let meta = meta(state, &transition.client, &transition.session);
    for item in list.as_array().into_iter().flatten() {
        let Some(request_id) = item["id"].as_str() else {
            continue;
        };
        for (channel, mention) in targets {
            let posted = prompts_where(
                state,
                "client = ?1 AND request_id = ?2 AND channel_id = ?3",
                &[&transition.client, request_id, channel],
            )
            .map(|rows| !rows.is_empty())
            .unwrap_or(true);
            if posted {
                continue;
            }
            let mut prompt = Prompt {
                token: new_token(),
                client: transition.client.clone(),
                // A subagent's permission is filed under the subagent.
                session: item["sessionID"].as_str().unwrap_or(session_id).to_owned(),
                kind: kind.to_owned(),
                request_id: request_id.to_owned(),
                channel_id: channel.clone(),
                message_id: None,
                payload: json!({ "meta": meta, "item": item }),
                answers: Map::new(),
            };
            if insert_prompt(state, &prompt).is_err() {
                continue;
            }
            let body = if kind == "permission" {
                permission_message(&prompt, mention)
            } else {
                form_message(&prompt, Some(mention))
            };
            let result = request(
                Some(token),
                Method::POST,
                &format!("/channels/{channel}/messages"),
                Some(&body),
            )
            .await;
            match &result {
                Ok(message) => {
                    prompt.message_id = message["id"].as_str().map(str::to_owned);
                    if let Ok(conn) = state.db.lock() {
                        let _ = conn.execute(
                            "UPDATE discord_prompts SET message_id = ?2 WHERE token = ?1",
                            params![prompt.token, prompt.message_id],
                        );
                    }
                }
                Err(_) => delete_prompts(state, &[prompt.token.clone()]),
            }
            record(state, result.map(|_| ()));
        }
    }
}

/// Requests answered elsewhere (the web UI, VS Code, a TUI): their Discord
/// messages lose their buttons.
async fn reconcile(state: &AppState, token: &str, transition: &Transition) {
    let Some(session) = transition.session["id"].as_str() else {
        return;
    };
    let Ok(prompts) = prompts_where(
        state,
        "client = ?1 AND session = ?2",
        &[&transition.client, session],
    ) else {
        return;
    };
    if prompts.is_empty() {
        return;
    }
    let mut pending = HashSet::new();
    for method in ["permissions.list", "forms.list"] {
        let Ok(list) = state
            .bridge
            .call(
                &transition.client,
                method.into(),
                json!({ "sessionID": session }),
            )
            .await
        else {
            return;
        };
        for item in list.as_array().into_iter().flatten() {
            if let Some(id) = item["id"].as_str() {
                pending.insert(id.to_owned());
            }
        }
    }
    let gone: Vec<Prompt> = prompts
        .into_iter()
        .filter(|p| !pending.contains(&p.request_id))
        .collect();
    delete_prompts(
        state,
        &gone.iter().map(|p| p.token.clone()).collect::<Vec<_>>(),
    );
    for prompt in &gone {
        close_message(token, prompt, "✔️ Answered outside Discord").await;
    }
}

/// The closed form of a request message: what was asked, then the outcome, no controls.
fn closed_message(prompt: &Prompt, outcome: &str) -> Value {
    let meta = &prompt.payload["meta"];
    let title = if prompt.kind == "permission" {
        "🔐 Permission".to_owned()
    } else {
        let form = form_of(prompt).map(|f| f.title).unwrap_or_default();
        format!("❓ {}", if form.is_empty() { "Question" } else { &form })
    };
    let mut inner = vec![heading(&title, meta)];
    if prompt.kind == "permission" {
        let action = prompt.payload["item"]["action"]
            .as_str()
            .unwrap_or("permission");
        inner.push(text(format!("**{}**", cut(action, 200))));
    }
    inner.push(footer(meta));
    inner.push(separator());
    inner.push(text(cut(outcome, 3000)));
    let accent = if outcome.starts_with('✅') || outcome.starts_with('✔') {
        0x23A55A
    } else {
        0x80848E
    };
    v2_message(None, accent, inner)
}

async fn close_message(token: &str, prompt: &Prompt, text: &str) {
    let Some(message) = &prompt.message_id else {
        return;
    };
    let path = format!("/channels/{}/messages/{message}", prompt.channel_id);
    let v2 = request(
        Some(token),
        Method::PATCH,
        &path,
        Some(&closed_message(prompt, text)),
    )
    .await;
    if v2.is_err() {
        // Posted before Components V2: such a message can't switch, so edit it the old way.
        let _ = request(
            Some(token),
            Method::PATCH,
            &path,
            Some(&json!({
                "content": text,
                "components": [],
                "allowed_mentions": { "parse": [] },
            })),
        )
        .await;
    }
}

/* ---------- interactions ---------- */

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

/// Discord signs `timestamp + body` with the app's Ed25519 key.
fn verify(public_key: &str, headers: &HeaderMap, body: &[u8], now: i64) -> bool {
    let (Some(signature), Some(timestamp)) = (
        header(headers, "x-signature-ed25519"),
        header(headers, "x-signature-timestamp"),
    ) else {
        return false;
    };
    let (Ok(key), Ok(signature)) = (hex::decode(public_key), hex::decode(signature)) else {
        return false;
    };
    let fresh = timestamp
        .parse::<i64>()
        .is_ok_and(|t| (now - t).abs() <= 300);
    if key.len() != 32 || signature.len() != 64 || !fresh {
        return false;
    }
    let mut message = timestamp.as_bytes().to_vec();
    message.extend_from_slice(body);
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, key)
        .verify(&message, &signature)
        .is_ok()
}

fn ephemeral(text: &str) -> Value {
    json!({ "type": 4, "data": { "content": text, "flags": 64, "allowed_mentions": { "parse": [] } } })
}

/// Whether this server member may answer (the server itself is checked by the caller).
fn allowed(config: &Config, user: &str, roles: &[&str]) -> bool {
    !user.is_empty()
        // @everyone has the server's ID and is never listed in member.roles.
        && (config.allowed_roles.contains(&config.guild_id)
            || config.allowed_users.iter().any(|u| u == user)
            || roles
                .iter()
                .any(|r| config.allowed_roles.iter().any(|a| a == r)))
}

async fn interactions(State(state): State<AppState>, headers: HeaderMap, body: Bytes) -> Response {
    let Ok(current) = loaded(&state) else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    let key = &current.config.public_key;
    if body.len() > 256 * 1024
        || key.is_empty()
        || !verify(key, &headers, &body, crate::auth::now())
    {
        return (StatusCode::UNAUTHORIZED, "invalid request signature").into_response();
    }
    let Ok(interaction) = serde_json::from_slice::<Value>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let reply = match interaction["type"].as_u64() {
        Some(1) => json!({ "type": 1 }),
        Some(3) | Some(5) => handle(&state, &current, &interaction),
        _ => ephemeral("This app only answers OSB Manager buttons."),
    };
    Json(reply).into_response()
}

fn handle(state: &AppState, current: &Loaded, interaction: &Value) -> Value {
    let config = &current.config;
    let Some(token) = current.token.clone() else {
        return ephemeral("OSB Manager has no bot token.");
    };
    if !config.enabled {
        return ephemeral("Answering from Discord is turned off in OSB Manager.");
    }
    if interaction["application_id"].as_str() != Some(config.application_id.as_str()) {
        return ephemeral("Unknown application.");
    }
    let user = interaction["member"]["user"]["id"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let roles: Vec<&str> = interaction["member"]["roles"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if interaction["guild_id"].as_str() != Some(config.guild_id.as_str())
        || !allowed(config, &user, &roles)
    {
        return ephemeral("You are not allowed to answer OSB Manager requests.");
    }
    let custom = interaction["data"]["custom_id"]
        .as_str()
        .unwrap_or_default();
    let Some((key, action)) = custom
        .strip_prefix("osb:")
        .and_then(|rest| rest.split_once(':'))
    else {
        return ephemeral("Unknown button.");
    };
    let prompt = prompts_where(state, "token = ?1", &[key])
        .ok()
        .and_then(|rows| rows.into_iter().next());
    let Some(mut prompt) = prompt else {
        return json!({ "type": 7, "data": {
            "content": "This request was already handled.", "components": [],
            "allowed_mentions": { "parse": [] },
        }});
    };
    let finish = Finish {
        state: state.clone(),
        token,
        application: config.application_id.clone(),
        interaction: interaction["token"].as_str().unwrap_or_default().to_owned(),
        user: user.clone(),
    };
    if prompt.kind == "permission" {
        // The dropdown (`decide`), or the buttons of messages posted before it.
        let picked = interaction["data"]["values"][0].as_str();
        let decision = match (action, picked) {
            ("decide", Some(value)) => value,
            (button, _) => button,
        };
        let text = match decision {
            "once" => "✅ Allowed once",
            "always" => "✅ Always allowed",
            "reject" => "⛔ Denied",
            _ => return ephemeral("Unknown choice."),
        };
        let params = json!({
            "sessionID": prompt.session, "requestID": prompt.request_id, "decision": decision,
        });
        tokio::spawn(finish.run(prompt, "permissions.reply", params, text.to_owned()));
        return json!({ "type": 6 });
    }
    let Some(form) = form_of(&prompt) else {
        return ephemeral("Unreadable question.");
    };
    let submit = |prompt: Prompt| match build_answer(&form, &prompt.answers) {
        Ok(answer) => {
            let summary = answer_summary(&form, &answer);
            let params = json!({
                "sessionID": prompt.session, "formID": prompt.request_id, "answer": answer,
            });
            let text = if summary.is_empty() {
                "✅ Answered".to_owned()
            } else {
                format!("✅ Answered\n{summary}")
            };
            tokio::spawn(finish.clone().run(prompt, "forms.reply", params, text));
            json!({ "type": 6 })
        }
        Err(message) => ephemeral(&message),
    };
    let store = |prompt: &Prompt| {
        if let Ok(conn) = state.db.lock() {
            let _ = conn.execute(
                "UPDATE discord_prompts SET answers = ?2 WHERE token = ?1",
                params![
                    prompt.token,
                    Value::Object(prompt.answers.clone()).to_string()
                ],
            );
        }
    };
    match action {
        "submit" => submit(prompt),
        "text" if fits(&form) && !typed(&form).is_empty() => {
            text_modal(&prompt, &form, &typed(&form), "typed")
        }
        // A submitted popup: typed fields, or one "Other…" answer.
        "typed" => {
            let mut values = HashMap::new();
            modal_values(&interaction["data"]["components"], &mut values);
            let mut other = false;
            for (i, field) in answerable(&form) {
                if let Some(Value::String(text)) = values.get(&format!("f{i}")) {
                    let text = cut(text.trim(), 4000);
                    other |= field.choices().is_some();
                    if text.is_empty() {
                        prompt.answers.remove(&i.to_string());
                    } else {
                        prompt.answers.insert(i.to_string(), json!(text));
                    }
                }
            }
            store(&prompt);
            // A typed answer to the only question sends it; otherwise update the message.
            if instant(&form) || (other && answerable(&form).count() == 1) {
                return submit(prompt);
            }
            let missing = build_answer(&form, &prompt.answers).is_err();
            if !other && !missing && answerable(&form).all(|(_, f)| f.choices().is_none()) {
                return submit(prompt);
            }
            json!({ "type": 7, "data": form_message(&prompt, None) })
        }
        "cancel" => {
            let params = json!({ "sessionID": prompt.session, "formID": prompt.request_id });
            tokio::spawn(
                finish
                    .clone()
                    .run(prompt, "forms.cancel", params, "✖️ Dismissed".into()),
            );
            json!({ "type": 6 })
        }
        pick if pick.starts_with('f') => {
            let index: Option<usize> = pick[1..].parse().ok();
            let Some((index, field)) = index.and_then(|i| form.fields.get(i).map(|f| (i, f)))
            else {
                return ephemeral("Unknown question.");
            };
            let values: Vec<&str> = interaction["data"]["values"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            // "Other…" opens a popup for this question only.
            if field.other() && values.contains(&OTHER) {
                return text_modal(&prompt, &form, &[index], "typed");
            }
            let count = field.choices().map(|c| c.len()).unwrap_or(0);
            let picked: Vec<Value> = values
                .into_iter()
                .filter(|v| v.parse::<usize>().is_ok_and(|i| i < count))
                .map(|v| json!(v))
                .collect();
            prompt.answers.insert(index.to_string(), json!(picked));
            store(&prompt);
            if instant(&form) && !picked.is_empty() {
                return submit(prompt);
            }
            json!({ "type": 7, "data": form_message(&prompt, None) })
        }
        _ => ephemeral("Unknown button."),
    }
}

/// Sends a Discord answer to the computer, then closes every message for that request.
#[derive(Clone)]
struct Finish {
    state: AppState,
    token: String,
    application: String,
    interaction: String,
    user: String,
}

impl Finish {
    async fn run(self, prompt: Prompt, method: &'static str, params: Value, text: String) {
        let state = &self.state;
        // Taken first, so a status update in between doesn't call them "answered elsewhere".
        let siblings = prompts_where(
            state,
            "client = ?1 AND request_id = ?2",
            &[&prompt.client, &prompt.request_id],
        )
        .unwrap_or_else(|_| vec![prompt.clone()]);
        delete_prompts(
            state,
            &siblings.iter().map(|p| p.token.clone()).collect::<Vec<_>>(),
        );
        let result = match crate::bridge::validate_rpc(method, &params) {
            Ok(()) => {
                state
                    .bridge
                    .call(&prompt.client, method.into(), params)
                    .await
            }
            Err(error) => Err(error),
        };
        match result {
            Ok(_) => {
                let (first, rest) = text.split_once('\n').unwrap_or((&text, ""));
                let mut text = format!("{first} by <@{}>", self.user);
                if !rest.is_empty() {
                    text.push('\n');
                    text.push_str(rest);
                }
                for sibling in &siblings {
                    close_message(&self.token, sibling, &text).await;
                }
            }
            Err(error) => {
                for sibling in &siblings {
                    let _ = insert_prompt(state, sibling);
                }
                let _ = request(
                    None,
                    Method::POST,
                    &format!("/webhooks/{}/{}", self.application, self.interaction),
                    Some(&json!({
                        "content": format!("Could not send that to OpenCode: {}", cut(error.message(), 300)),
                        "flags": 64,
                        "allowed_mentions": { "parse": [] },
                    })),
                )
                .await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::KeyPair;

    fn form() -> Form {
        serde_json::from_value(json!({
            "id": "f1",
            "title": "Questions",
            "fields": [
                { "key": "runtime", "type": "string", "title": "Runtime", "required": true,
                  "options": [{ "value": "cpython", "label": "CPython" }, { "value": "monty", "label": "Monty" }] },
                { "key": "who", "type": "multiselect", "title": "Who",
                  "options": [{ "value": "admins", "label": "Admins" }, { "value": "members", "label": "Members" }] },
                { "key": "ok", "type": "boolean", "title": "OK?" },
            ],
        }))
        .unwrap()
    }

    #[test]
    fn signatures_are_checked_with_the_app_key_and_a_fresh_timestamp() {
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = ring::signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let pair = ring::signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let key = hex::encode(pair.public_key().as_ref());
        let body = br#"{"type":1}"#;
        let signed = |timestamp: &str, body: &[u8]| {
            let mut message = timestamp.as_bytes().to_vec();
            message.extend_from_slice(body);
            let mut headers = HeaderMap::new();
            headers.insert(
                "x-signature-ed25519",
                hex::encode(pair.sign(&message)).parse().unwrap(),
            );
            headers.insert("x-signature-timestamp", timestamp.parse().unwrap());
            headers
        };
        let now = 1_800_000_000;
        assert!(verify(&key, &signed("1800000000", body), body, now));
        assert!(
            !verify(&key, &signed("1800000000", body), b"{\"type\":2}", now),
            "tampered"
        );
        assert!(
            !verify(&key, &signed("1799999000", body), body, now),
            "stale"
        );
        assert!(!verify(&key, &HeaderMap::new(), body, now), "unsigned");
        let other = hex::encode([7_u8; 32]);
        assert!(
            !verify(&other, &signed("1800000000", body), body, now),
            "other key"
        );
    }

    #[test]
    fn select_answers_become_form_answers() {
        let form = form();
        assert!(fits(&form) && typed(&form).is_empty() && !instant(&form));
        let mut stored = Map::new();
        assert_eq!(
            build_answer(&form, &stored).unwrap_err(),
            "Answer “Runtime” first."
        );
        stored.insert("0".into(), json!(["1"]));
        stored.insert("1".into(), json!(["0", "1"]));
        stored.insert("2".into(), json!(["0"]));
        let answer = build_answer(&form, &stored).unwrap();
        assert_eq!(
            Value::Object(answer.clone()),
            json!({ "runtime": "monty", "who": ["admins", "members"], "ok": true })
        );
        assert_eq!(
            answer_summary(&form, &answer),
            "**Runtime**: Monty\n**Who**: Admins, Members\n**OK?**: Yes"
        );
    }

    #[test]
    fn modal_text_answers_are_typed() {
        let form: Form = serde_json::from_value(json!({
            "id": "f", "title": "", "fields": [
                { "key": "n", "type": "integer", "title": "Count", "required": true },
                { "key": "why", "type": "string", "title": "Why" },
            ],
        }))
        .unwrap();
        assert!(fits(&form) && typed(&form) == [0, 1]);
        let mut values = HashMap::new();
        modal_values(
            &json!([{ "type": 18, "component": { "type": 4, "custom_id": "f0", "value": "x" } }]),
            &mut values,
        );
        assert_eq!(values["f0"], "x");
        let mut stored = Map::new();
        stored.insert("0".into(), json!("x"));
        assert_eq!(
            build_answer(&form, &stored).unwrap_err(),
            "“Count” needs a number."
        );
        stored.insert("0".into(), json!(" 3 "));
        stored.insert("1".into(), json!("because"));
        assert_eq!(
            Value::Object(build_answer(&form, &stored).unwrap()),
            json!({ "n": 3, "why": "because" })
        );
    }

    #[test]
    fn messages_fit_discord_limits() {
        let prompt = Prompt {
            token: "tok".into(),
            client: "c".into(),
            session: "s".into(),
            kind: "form".into(),
            request_id: "f1".into(),
            channel_id: "123456".into(),
            message_id: None,
            payload: json!({ "meta": { "client": "pc", "title": "T", "link": "https://x/c/c/s/s" }, "item": form() }),
            answers: Map::new(),
        };
        let message = form_message(&prompt, Some("@here"));
        assert_eq!(message["flags"], 1 << 15, "Components V2");
        assert!(message.get("embeds").is_none() && message.get("content").is_none());
        assert_eq!(message["components"][0]["content"], "@here");
        let inner = message["components"][1]["components"].as_array().unwrap();
        assert_eq!(message["components"][1]["type"], 17);
        let selects: Vec<&Value> = inner
            .iter()
            .filter(|c| c["type"] == 1 && c["components"][0]["type"] == 3)
            .map(|c| &c["components"][0])
            .collect();
        assert_eq!(selects.len(), 3, "a select per question");
        assert_eq!(selects[0]["custom_id"], "osb:tok:f0");
        assert_eq!(selects[1]["max_values"], 2);
        let buttons = &inner.last().unwrap()["components"];
        assert_eq!(
            buttons[0]["custom_id"], "osb:tok:submit",
            "several questions: Submit"
        );
        assert!(
            !serde_json::to_string(&message).unwrap().contains(":text"),
            "no typed fields"
        );
        assert_eq!(cut(&"x".repeat(50), 45).chars().count(), 45);
    }

    fn prompt_for(item: Value) -> Prompt {
        Prompt {
            token: "tok".into(),
            client: "c".into(),
            session: "s".into(),
            kind: "form".into(),
            request_id: "f9".into(),
            channel_id: "123456".into(),
            message_id: None,
            payload: json!({ "meta": { "title": "T", "link": "https://x/c/c/s/s" }, "item": item }),
            answers: Map::new(),
        }
    }

    #[test]
    fn custom_answers_get_other_and_a_popup() {
        let item = json!({ "id": "f9", "title": "Pick", "fields": [{
            "key": "lang", "type": "string", "title": "Language", "required": true, "custom": true,
            "options": [{ "value": "rs", "label": "Rust" }, { "value": "go", "label": "Go" }],
        }]});
        let mut prompt = prompt_for(item);
        let form = form_of(&prompt).unwrap();
        let message = form_message(&prompt, None);
        let all = serde_json::to_string(&message).unwrap();
        assert!(all.contains("\"value\":\"other\""), "{all}");
        assert!(all.contains("Other…"));
        assert!(instant(&form));
        let popup = text_modal(&prompt, &form, &[0], "typed");
        assert_eq!(popup["type"], 9);
        assert_eq!(popup["data"]["custom_id"], "osb:tok:typed");
        assert_eq!(
            popup["data"]["components"][0]["component"]["custom_id"],
            "f0"
        );
        assert_eq!(
            popup["data"]["components"][0]["component"]["required"],
            true
        );
        // A typed answer wins over the options and shows in the select.
        prompt.answers.insert("0".into(), json!("Zig"));
        assert_eq!(build_answer(&form, &prompt.answers).unwrap()["lang"], "Zig");
        let shown = serde_json::to_string(&form_message(&prompt, None)).unwrap();
        assert!(shown.contains("\"label\":\"Zig\""), "{shown}");
        // A pick replaces it.
        prompt.answers.insert("0".into(), json!(["1"]));
        assert_eq!(build_answer(&form, &prompt.answers).unwrap()["lang"], "go");
    }

    #[test]
    fn text_questions_answer_in_a_popup_and_permissions_use_a_select() {
        let item = json!({ "id": "f9", "title": "Details", "fields": [
            { "key": "name", "type": "string", "title": "Name", "required": true },
            { "key": "n", "type": "integer", "title": "Count" },
            { "key": "ok", "type": "boolean", "title": "Sure?" },
        ]});
        let mut prompt = prompt_for(item);
        let form = form_of(&prompt).unwrap();
        assert_eq!(typed(&form), [0, 1]);
        let all = serde_json::to_string(&form_message(&prompt, None)).unwrap();
        assert!(all.contains("osb:tok:text") && all.contains("osb:tok:submit"));
        prompt.answers.insert("1".into(), json!("x"));
        assert!(
            build_answer(&form, &prompt.answers).is_err(),
            "not a number / name missing"
        );
        prompt.answers.insert("0".into(), json!("Ann"));
        prompt.answers.insert("1".into(), json!("3"));
        let answer = build_answer(&form, &prompt.answers).unwrap();
        assert_eq!(answer["name"], "Ann");
        assert_eq!(answer["n"], 3);

        prompt.kind = "permission".into();
        prompt.payload["item"] = json!({ "action": "bash", "resources": ["rm -rf build"] });
        let message = permission_message(&prompt, "");
        let all = serde_json::to_string(&message).unwrap();
        assert!(all.contains("osb:tok:decide") && all.contains("\"value\":\"always\""));
        assert!(!all.contains("osb:tok:once"), "no buttons");
        let closed = closed_message(&prompt, "✅ Allowed once by <@1>");
        assert_eq!(closed["flags"], 1 << 15);
        assert!(!serde_json::to_string(&closed)
            .unwrap()
            .contains("custom_id"));
    }

    #[test]
    fn headings_have_no_links() {
        let meta = json!({ "title": "Fix [the] bug", "link": "https://x/c/c/s/s" });
        let heading = heading("✅ All work finished", &meta);
        let content = heading["content"].as_str().unwrap();
        assert_eq!(
            content,
            "### ✅ All work finished\n[Fix the bug](https://x/c/c/s/s)"
        );
    }

    #[test]
    fn everyone_in_the_server_can_be_allowed() {
        let mut config = Config {
            guild_id: "99".into(),
            allowed_roles: vec!["10".into()],
            ..Config::default()
        };
        assert!(allowed(&config, "1", &["10"]));
        assert!(!allowed(&config, "1", &["11"]));
        config.allowed_roles.push("99".into()); // @everyone
        assert!(allowed(&config, "1", &["11"]));
        assert!(allowed(&config, "1", &[]));
        assert!(!allowed(&config, "", &[]), "still needs a member");
    }

    #[test]
    fn untitled_choices_are_headed_by_their_description() {
        // OpenCode's Web Search provider prompt: no field title, three fixed choices.
        let item = json!({ "id": "f2", "title": "Web Search", "fields": [{
            "key": "choice", "type": "string", "required": true,
            "description": "Allow OpenCode to search the web for up-to-date information?",
            "options": [
                { "value": "allow", "label": "Allow search via Exa, Tavily" },
                { "value": "choose", "label": "Choose another provider" },
                { "value": "disable", "label": "Disable web search" },
            ],
        }]});
        let prompt = Prompt {
            token: "tok".into(),
            client: "c".into(),
            session: "s".into(),
            kind: "form".into(),
            request_id: "f2".into(),
            channel_id: "123456".into(),
            message_id: None,
            payload: json!({ "meta": { "title": "T", "link": "https://x/c/c/s/s" }, "item": item }),
            answers: Map::new(),
        };
        let message = form_message(&prompt, None);
        let inner = message["components"][0]["components"].as_array().unwrap();
        let all = serde_json::to_string(&message).unwrap();
        assert!(inner[0]["content"]
            .as_str()
            .unwrap()
            .contains("❓ Web Search"));
        assert!(all.contains("**Allow OpenCode to search the web for up-to-date information?** *"));
        assert!(!all.contains("**choice"));
        let select = inner
            .iter()
            .find(|c| c["type"] == 1 && c["components"][0]["type"] == 3)
            .map(|c| &c["components"][0])
            .unwrap();
        assert_eq!(select["options"].as_array().unwrap().len(), 3);
        assert_eq!(
            select["placeholder"],
            "Allow OpenCode to search the web for up-to-date information?"
        );
        assert!(!all.contains(":submit"), "one choice: picking answers");
    }

    #[test]
    fn config_needs_ids_before_it_can_be_enabled() {
        let input = |v: Value| serde_json::from_value::<Input>(v).unwrap();
        let base = Loaded::default();
        assert!(apply(&base, input(json!({ "enabled": true }))).is_err());
        let next = apply(
            &base,
            input(json!({
                "enabled": true, "application_id": "123456789", "public_key": "ab".repeat(32),
                "bot_token": "abc.def", "guild_id": "987654321",
                "rules": [{ "id": "", "name": " Ping ", "events": ["session.done"], "channel_id": "55555", "enabled": true }],
            })),
        )
        .unwrap();
        assert!(next.config.enabled && next.token.as_deref() == Some("abc.def"));
        assert_eq!(next.config.rules[0].name, "Ping");
        assert!(!next.config.rules[0].id.is_empty());
        let kept = apply(&next, input(json!({ "bot_token": "" }))).unwrap();
        assert_eq!(
            kept.token.as_deref(),
            Some("abc.def"),
            "empty keeps the token"
        );
        assert!(apply(
            &next,
            input(json!({ "rules": [{ "events": ["nope"], "channel_id": "55555" }] }))
        )
        .is_err());
        assert!(apply(&next, input(json!({ "allowed_users": ["<@1>"] }))).is_err());
        let secret = apply(
            &base,
            input(
                json!({ "application_id": "1587347137212186656", "public_key": "ZKBMC3qebQWdefyqaTn4qnJ3JiKrnDzA" }),
            ),
        );
        let message = secret.err().unwrap().message().to_owned();
        assert!(message.contains("Client Secret"), "{message}");
        assert!(
            message.contains(
                "https://discord.com/developers/applications/1587347137212186656/information"
            ),
            "{message}"
        );
    }
}
