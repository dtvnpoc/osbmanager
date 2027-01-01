//! Agent network (docs/agent-network.md): an agent on one computer runs a
//! session on another. Computers never talk to each other; the manager relays
//! every call and checks the admin's grant for that direction each time.
//!
//! The caller is the computer whose control socket sent the frame (never a
//! field of the request). The target only needs OpenCode's HTTP API
//! (`api.request`), so any OSB plugin version works there.

use crate::{ApiError, AppState, Result};
use axum::{extract::State, http::HeaderMap, routing::get, Json, Router};
use duckdb::{params, OptionalExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, time::Duration};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS network_grants (
    id INTEGER PRIMARY KEY,
    body TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS network_tasks (
    id TEXT PRIMARY KEY,
    from_client TEXT NOT NULL,
    to_client TEXT NOT NULL,
    session TEXT NOT NULL,
    agent TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL,
    result TEXT,
    since BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);
ALTER TABLE network_tasks ADD COLUMN IF NOT EXISTS caller_session TEXT;
ALTER TABLE network_tasks ADD COLUMN IF NOT EXISTS turn BIGINT DEFAULT 0;
ALTER TABLE network_tasks ADD COLUMN IF NOT EXISTS notified BOOLEAN DEFAULT TRUE;
"#;

const MAX_GRANTS: usize = 200;
const MAX_PROMPT: usize = 64 * 1024;
const MAX_RESULT: usize = 32 * 1024;
/// Longest a waiting call stays open (the plugin's tool waits as long).
const WAIT: Duration = Duration::from_secs(30 * 60);
/// How often a waiting call checks the target.
const POLL: Duration = Duration::from_secs(3);
/// A watched task that never finishes is given up after this long.
const WATCH_MS: i64 = 7 * 24 * 60 * 60 * 1000;
/// Failed looks in a row (target online) before a watched task counts as failed.
const MAX_MISSES: u32 = 5;

/// Matches every computer, including ones enrolled later.
pub const ANY: &str = "*";

/// One rule: computers in `from` may run sessions on computers in `to`.
/// Either list may hold `*` (any computer, now or later). A computer never
/// links to itself. When several rules cover a pair, the most specific wins
/// (both named, then one named, then `*` → `*`), then the earlier one.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Grant {
    pub from: Vec<String>,
    pub to: Vec<String>,
    /// Agents the caller may pick (`*`: any agent on the target); empty: the
    /// target's default agent only.
    pub agents: Vec<String>,
    pub edit: bool,
    pub shell: bool,
    /// Folder the remote session works in; empty: the target's default.
    pub directory: String,
    pub enabled: bool,
    /// Shown to the calling agent, e.g. "Production server for the shop".
    pub note: String,
    /// Links saved before rules had lists (one pair each).
    #[serde(skip_serializing)]
    pub from_client: String,
    #[serde(skip_serializing)]
    pub to_client: String,
}

impl Grant {
    fn upgrade(mut self) -> Self {
        if self.from.is_empty() && !self.from_client.is_empty() {
            self.from = vec![std::mem::take(&mut self.from_client)];
        }
        if self.to.is_empty() && !self.to_client.is_empty() {
            self.to = vec![std::mem::take(&mut self.to_client)];
        }
        self
    }

    /// `id` names a computer, `*` any, `!id` excludes one. Only exclusions
    /// (with or without `*`) means any computer except those.
    fn side(list: &[String], client: &str) -> Option<u8> {
        if list.iter().any(|c| c.strip_prefix('!') == Some(client)) {
            None
        } else if list.iter().any(|c| c == client) {
            Some(2)
        } else if list.iter().any(|c| c == ANY) || list.iter().all(|c| c.starts_with('!')) {
            Some(1)
        } else {
            None
        }
    }

    /// How closely this rule names `from` → `to` (higher is more specific).
    fn covers(&self, from: &str, to: &str) -> Option<u8> {
        if !self.enabled || from == to {
            return None;
        }
        Some(Self::side(&self.from, from)? + Self::side(&self.to, to)?)
    }

    fn any_agent(&self) -> bool {
        self.agents.iter().any(|a| a == ANY)
    }
}

/// The rule that applies to `from` → `to`, if any.
pub fn rule_for<'a>(grants: &'a [Grant], from: &str, to: &str) -> Option<&'a Grant> {
    let mut best: Option<(u8, &Grant)> = None;
    for grant in grants {
        if let Some(score) = grant.covers(from, to) {
            if best.is_none_or(|(b, _)| score > b) {
                best = Some((score, grant));
            }
        }
    }
    best.map(|(_, g)| g)
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/network/grants", get(get_grants).put(put_grants))
        .route("/api/network/tasks", get(get_tasks))
        .route("/api/network/agents/{client}", get(get_agents))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn line_ok(value: &str, max: usize) -> bool {
    value.len() <= max && !value.chars().any(char::is_control)
}

fn load(state: &AppState) -> Result<Vec<Grant>> {
    let conn = state.db.lock()?;
    let body: Option<String> = conn
        .query_row("SELECT body FROM network_grants WHERE id = 1", [], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(body
        .and_then(|b| serde_json::from_str::<Vec<Grant>>(&b).ok())
        .unwrap_or_default()
        .into_iter()
        .map(Grant::upgrade)
        .collect())
}

fn validate(grants: &mut [Grant]) -> Result<()> {
    let bad = |m: String| Err(ApiError::bad_request(m));
    if grants.len() > MAX_GRANTS {
        return bad(format!("At most {MAX_GRANTS} links"));
    }
    let clean = |list: &mut Vec<String>| {
        let mut seen = std::collections::HashSet::new();
        list.retain_mut(|c| {
            *c = c.trim().to_owned();
            !c.is_empty() && seen.insert(c.clone())
        });
        // `*` already covers every named computer; exclusions still apply.
        if list.iter().any(|c| c == ANY) {
            list.retain(|c| c == ANY || c.starts_with('!'));
        }
    };
    let mut seen = std::collections::HashSet::new();
    for grant in grants.iter_mut() {
        *grant = std::mem::take(grant).upgrade();
        clean(&mut grant.from);
        clean(&mut grant.to);
        clean(&mut grant.agents);
        grant.directory = grant.directory.trim().to_owned();
        grant.note = grant.note.trim().to_owned();
        if grant.from.is_empty() || grant.to.is_empty() {
            return bad("Pick the computers on both sides".into());
        }
        if grant.from.len() > 100
            || grant.to.len() > 100
            || grant.from.iter().chain(&grant.to).any(|c| !line_ok(c, 64))
        {
            return bad("Invalid computer".into());
        }
        if grant.from.len() == 1 && grant.from == grant.to && grant.from[0] != ANY {
            return bad("A computer can't link to itself".into());
        }
        let mut key = (grant.from.clone(), grant.to.clone());
        key.0.sort();
        key.1.sort();
        if !seen.insert(key) {
            return bad("Two rules have the same computers; merge them".into());
        }
        if grant.agents.len() > 20 || grant.agents.iter().any(|a| !line_ok(a, 64)) {
            return bad("Up to 20 agent names".into());
        }
        if !line_ok(&grant.directory, 4096)
            || (!grant.directory.is_empty() && !grant.directory.starts_with('/'))
        {
            return bad("The folder must be an absolute path".into());
        }
        if !line_ok(&grant.note, 300) {
            return bad("The note is up to 300 characters".into());
        }
    }
    Ok(())
}

async fn get_grants(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    Ok(Json(json!({ "grants": load(&state)? })))
}

async fn put_grants(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let mut grants: Vec<Grant> = serde_json::from_value(body["grants"].clone())
        .map_err(|_| ApiError::bad_request("Invalid links"))?;
    validate(&mut grants)?;
    {
        let conn = state.db.lock()?;
        conn.execute(
            "INSERT INTO network_grants (id, body) VALUES (1, ?1)
             ON CONFLICT (id) DO UPDATE SET body = excluded.body",
            [serde_json::to_string(&grants).unwrap_or_default()],
        )?;
    }
    Ok(Json(json!({ "grants": grants })))
}

/// Agents on one computer (main agents and subagents), for the rule editor.
async fn get_agents(
    State(state): State<AppState>,
    headers: HeaderMap,
    axum::extract::Path(client): axum::extract::Path<String>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    // OpenCode's own list: ids (what a session takes) and modes, any plugin version.
    let list = api(&state, &client, "GET", "/api/agent", None, "")
        .await
        .map_err(|e| ApiError::new(axum::http::StatusCode::BAD_GATEWAY, e))?;
    let agents: Vec<Value> = list
        .as_array()
        .into_iter()
        .flatten()
        .filter(|a| a["hidden"] != json!(true))
        .filter_map(|a| {
            let id = a["id"].as_str().or(a["name"].as_str())?;
            let kind = if a["mode"] == "subagent" {
                "subagent"
            } else {
                "primary"
            };
            Some(json!({
                "name": id,
                "label": a["name"].as_str().unwrap_or(id),
                "description": a["description"],
                "kind": kind,
            }))
        })
        .collect();
    Ok(Json(json!({ "agents": agents })))
}

async fn get_tasks(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT id, from_client, to_client, session, agent, prompt, status, result, created_at, updated_at
         FROM network_tasks ORDER BY created_at DESC LIMIT 100",
    )?;
    let rows = statement
        .query_map([], |r| {
            Ok(json!({
                "id": r.get::<_, String>(0)?, "from_client": r.get::<_, String>(1)?,
                "to_client": r.get::<_, String>(2)?, "session": r.get::<_, String>(3)?,
                "agent": r.get::<_, String>(4)?,
                "prompt": cut(&r.get::<_, String>(5)?, 300),
                "status": r.get::<_, String>(6)?,
                "result": r.get::<_, Option<String>>(7)?.map(|t| cut(&t, 600)),
                "created_at": r.get::<_, i64>(8)?, "updated_at": r.get::<_, i64>(9)?,
            }))
        })?
        .collect::<duckdb::Result<Vec<_>>>()?;
    Ok(Json(json!({ "tasks": rows })))
}

fn cut(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut out: String = text.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/* ---------- permissions for the remote session ---------- */

/// Session rules from a grant: edits and shell are denied unless granted.
/// Evaluated after the agent's own rules; the last matching rule wins.
pub fn session_rules(grant: &Grant) -> Vec<Value> {
    let mut rules = Vec::new();
    if !grant.edit {
        for action in ["edit", "write", "patch", "apply_patch", "multiedit"] {
            rules.push(json!({ "action": action, "resource": "*", "effect": "deny" }));
        }
    }
    if !grant.shell {
        for action in ["bash", "shell"] {
            rules.push(json!({ "action": action, "resource": "*", "effect": "deny" }));
        }
    }
    rules
}

/// The rule for `from` → `to`.
fn grant_for(state: &AppState, from: &str, to: &str) -> std::result::Result<Grant, String> {
    let grants = load(state).map_err(|e| e.message().to_owned())?;
    rule_for(&grants, from, to)
        .cloned()
        .ok_or_else(|| "This computer has no access to that device".to_owned())
}

/* ---------- calls from a computer's control socket ---------- */

/// A `network.*` request frame from computer `from`. Answers on its socket.
pub fn handle_frame(state: &AppState, from: &str, generation: &str, frame: &Value) {
    let Some(id) = frame["id"].as_str().map(str::to_owned) else {
        return;
    };
    let method = frame["method"].as_str().unwrap_or_default().to_owned();
    let params = frame["params"].clone();
    let state = state.clone();
    let from = from.to_owned();
    let generation = generation.to_owned();
    tokio::spawn(async move {
        let result = match method.as_str() {
            "network.devices" => devices(&state, &from),
            "network.task" => task(&state, &from, &params).await,
            "network.status" => status(&state, &from, &params).await,
            "network.permission" => permission(&state, &from, &params).await,
            _ => Err("Unknown network call".to_owned()),
        };
        // The task this answer is about, when it has a session to report to.
        let row = result
            .as_ref()
            .ok()
            .and_then(|v| v["task"].as_str())
            .and_then(|task| load_task(&state, task))
            .filter(|row| row.caller.is_some() && !row.notified);
        let shown = result.as_ref().map(request_ids).unwrap_or_default();
        let reply = match result {
            Ok(value) => json!({ "type": "network.reply", "id": id, "result": value }),
            Err(error) => json!({ "type": "network.reply", "id": id, "error": error }),
        };
        let sent = state.bridge.send_frame(&from, &generation, reply).is_ok();
        let Some(row) = row else { return };
        if sent && row.status != "running" {
            // The agent has the result from this answer.
            set_notified(&state, &row);
        } else if method == "network.task" {
            // Still going, or the answer was lost: tell the session later.
            watch(&state, row, if sent { shown } else { HashSet::new() });
        }
    });
}

fn devices(state: &AppState, from: &str) -> std::result::Result<Value, String> {
    let grants = load(state).map_err(|e| e.message().to_owned())?;
    let clients = state.list_clients().map_err(|e| e.message().to_owned())?;
    let list: Vec<Value> = clients
        .iter()
        .filter_map(|client| {
            let g = rule_for(&grants, from, &client.id)?;
            Some(json!({
                "device": client.name, "id": client.id, "online": client.online,
                "agents": g.agents, "edit": g.edit, "shell": g.shell,
                "directory": g.directory, "note": g.note,
            }))
        })
        .collect();
    Ok(json!(list))
}

/// Finds the target by id or (unique) name among this computer's grants.
fn target(
    state: &AppState,
    from: &str,
    device: &str,
) -> std::result::Result<(String, Grant), String> {
    let grants = load(state).map_err(|e| e.message().to_owned())?;
    let clients = state.list_clients().map_err(|e| e.message().to_owned())?;
    let matches: Vec<(&str, &Grant)> = clients
        .iter()
        .filter(|c| c.id == device || c.name.eq_ignore_ascii_case(device))
        .filter_map(|c| Some((c.id.as_str(), rule_for(&grants, from, &c.id)?)))
        .collect();
    match matches.as_slice() {
        [(id, grant)] => Ok(((*id).to_owned(), (*grant).clone())),
        [] => Err(format!(
            "No access to “{}”. Call osb_devices for the devices you can use.",
            cut(device, 80)
        )),
        _ => Err("Several devices have that name; use its id".into()),
    }
}

/// OpenCode's HTTP API on `client` through `api.request`.
async fn api(
    state: &AppState,
    client: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
    directory: &str,
) -> std::result::Result<Value, String> {
    let mut params = json!({ "method": method, "path": path });
    if let Some(body) = body {
        params["body"] = body;
    }
    if !directory.is_empty() {
        params["directory"] = json!(directory);
    }
    crate::bridge::validate_rpc("api.request", &params).map_err(|e| e.message().to_owned())?;
    let response = state
        .bridge
        .call(client, "api.request".into(), params)
        .await
        .map_err(|e| e.message().to_owned())?;
    let status = response["status"].as_u64().unwrap_or(0);
    if !(200..300).contains(&status) {
        let detail = response["data"]["error"]["message"]
            .as_str()
            .or(response["data"]["message"].as_str())
            .or(response["text"].as_str())
            .unwrap_or("");
        return Err(format!(
            "The device's OpenCode answered {status} {}",
            cut(detail, 200)
        ));
    }
    // OpenCode wraps results as `{ "data": … }` (lists add a cursor).
    let body = &response["data"];
    Ok(body.get("data").cloned().unwrap_or_else(|| body.clone()))
}

fn new_id() -> String {
    format!("rt_{}", uuid::Uuid::new_v4().simple())
}

fn save_task(state: &AppState, row: &TaskRow) {
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "INSERT INTO network_tasks
             (id, from_client, to_client, session, agent, prompt, status, result, since, created_at, updated_at,
              caller_session, turn, notified)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT (id) DO UPDATE SET status = excluded.status, result = excluded.result,
               prompt = excluded.prompt, since = excluded.since, updated_at = excluded.updated_at,
               caller_session = excluded.caller_session, turn = excluded.turn,
               notified = CASE WHEN excluded.turn > coalesce(network_tasks.turn, 0) THEN excluded.notified
                               ELSE network_tasks.notified OR excluded.notified END
             -- A look at an earlier prompt must not undo a follow-up.
             WHERE excluded.turn >= coalesce(network_tasks.turn, 0)",
            params![
                row.id,
                row.from,
                row.to,
                row.session,
                row.agent,
                row.prompt,
                row.status,
                row.result,
                row.since,
                row.created,
                now_ms(),
                row.caller,
                row.turn,
                row.notified
            ],
        );
    }
}

#[derive(Clone, Debug)]
struct TaskRow {
    id: String,
    from: String,
    to: String,
    session: String,
    agent: String,
    prompt: String,
    status: String,
    result: Option<String>,
    created: i64,
    /// The session's `time.idle` before this prompt: done means a newer idle.
    since: i64,
    /// The calling agent's session, told when the task ends or needs a
    /// permission. None: an older plugin, or an automation nobody waits on.
    caller: Option<String>,
    /// Counts prompts, so a watcher of an earlier prompt stops.
    turn: i64,
    /// The caller knows how this prompt ended.
    notified: bool,
}

fn load_task(state: &AppState, id: &str) -> Option<TaskRow> {
    let conn = state.db.lock().ok()?;
    conn.query_row(
        "SELECT id, from_client, to_client, session, agent, prompt, status, result, created_at, since,
                caller_session, coalesce(turn, 0), coalesce(notified, TRUE)
         FROM network_tasks WHERE id = ?1",
        [id],
        |r| {
            Ok(TaskRow {
                id: r.get(0)?,
                from: r.get(1)?,
                to: r.get(2)?,
                session: r.get(3)?,
                agent: r.get(4)?,
                prompt: r.get(5)?,
                status: r.get(6)?,
                result: r.get(7)?,
                created: r.get(8)?,
                since: r.get(9)?,
                caller: r.get(10)?,
                turn: r.get(11)?,
                notified: r.get(12)?,
            })
        },
    )
    .optional()
    .ok()
    .flatten()
}

/// `{device, prompt, agent?, background?, task?}`: a new remote session, or a
/// follow-up prompt in an earlier task's session.
async fn task(state: &AppState, from: &str, params: &Value) -> std::result::Result<Value, String> {
    let prompt = params["prompt"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_owned();
    if prompt.is_empty() || prompt.len() > MAX_PROMPT {
        return Err("Write the prompt (up to 64 KiB)".into());
    }
    let background = params["background"].as_bool().unwrap_or(false);
    let caller = params["session"]
        .as_str()
        .filter(|s| session_id_ok(s))
        .map(str::to_owned);
    let mut row = if let Some(id) = params["task"].as_str().filter(|t| !t.is_empty()) {
        // Follow-up: the same session, still under a valid grant.
        let row = load_task(state, id)
            .filter(|r| r.from == from)
            .ok_or("Unknown task")?;
        grant_for(state, from, &row.to)?;
        TaskRow {
            prompt: prompt.clone(),
            status: "running".into(),
            result: None,
            notified: caller.is_none(),
            caller,
            turn: row.turn + 1,
            ..row
        }
    } else {
        let device = params["device"].as_str().unwrap_or_default();
        let (to, grant) = target(state, from, device)?;
        let agent = params["agent"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned();
        if !agent.is_empty() && !grant.any_agent() && !grant.agents.iter().any(|a| a == &agent) {
            return Err(if grant.agents.is_empty() {
                "This link only allows the device's default agent".into()
            } else {
                format!("Allowed agents here: {}", grant.agents.join(", "))
            });
        }
        let agent = if agent.is_empty() {
            grant
                .agents
                .iter()
                .find(|a| *a != ANY)
                .cloned()
                .unwrap_or_default()
        } else {
            agent
        };
        let computer = state.client_name(from).unwrap_or_else(|_| from.to_owned());
        let mut body = json!({
            "title": cut(&format!("From {computer}: {prompt}"), 120),
            "permissions": session_rules(&grant),
            "metadata": { "osb": { "network": true, "from": from } },
        });
        if !agent.is_empty() {
            body["agent"] = json!(agent);
        }
        if !grant.directory.is_empty() {
            body["location"] = json!({ "directory": grant.directory });
        }
        let created = api(
            state,
            &to,
            "POST",
            "/api/session",
            Some(body),
            &grant.directory,
        )
        .await?;
        let session = created["id"]
            .as_str()
            .ok_or("The device did not create a session")?
            .to_owned();
        TaskRow {
            id: new_id(),
            from: from.to_owned(),
            to,
            session,
            agent,
            prompt: prompt.clone(),
            status: "running".into(),
            result: None,
            created: now_ms(),
            since: 0,
            notified: caller.is_none(),
            caller,
            turn: 0,
        }
    };
    if let Ok(info) = api(
        state,
        &row.to,
        "GET",
        &format!("/api/session/{}", row.session),
        None,
        "",
    )
    .await
    {
        row.since = info["time"]["idle"].as_i64().unwrap_or(0);
    }
    api(
        state,
        &row.to,
        "POST",
        &format!("/api/session/{}/prompt", row.session),
        Some(json!({ "text": prompt, "delivery": "queue" })),
        "",
    )
    .await?;
    save_task(state, &row);
    if background {
        return Ok(describe(state, &row));
    }
    let requests = wait(state, &mut row).await;
    let mut value = describe(state, &row);
    value["permissions"] = json!(requests);
    Ok(value)
}

fn describe(state: &AppState, row: &TaskRow) -> Value {
    let base = state.config.public_url.trim_end_matches('/');
    json!({
        "task": row.id,
        "device": state.client_name(&row.to).unwrap_or_else(|_| row.to.clone()),
        "agent": row.agent,
        "status": row.status,
        "result": row.result,
        "link": format!("{base}/c/{}/s/{}", row.to, row.session),
        // The calling session gets a message when this ends.
        "notify": row.caller.is_some() && row.status == "running",
    })
}

/// Waits (up to 30 min) until the remote session is idle, then stores the
/// last assistant reply. Returns early with the permission requests the
/// calling agent has to answer.
async fn wait(state: &AppState, row: &mut TaskRow) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + WAIT;
    // Let the prompt start before the first idle check.
    tokio::time::sleep(Duration::from_secs(2)).await;
    loop {
        match check(state, row).await {
            Ok(true) => return Vec::new(),
            Ok(false) => {}
            Err(error) => {
                row.status = "failed".into();
                row.result = Some(error);
                save_task(state, row);
                return Vec::new();
            }
        }
        let requests = pending(state, row).await;
        if !requests.is_empty() {
            return requests;
        }
        if tokio::time::Instant::now() >= deadline {
            row.status = "running".into();
            row.result = Some("Still running after 30 minutes.".into());
            return Vec::new();
        }
        tokio::time::sleep(POLL).await;
    }
}

/// One look at the remote session: done (with the reply stored) or not.
async fn check(state: &AppState, row: &mut TaskRow) -> std::result::Result<bool, String> {
    let info = api(
        state,
        &row.to,
        "GET",
        &format!("/api/session/{}", row.session),
        None,
        "",
    )
    .await
    .map_err(|_| "The remote session is gone".to_owned())?;
    let active = api(state, &row.to, "GET", "/api/session/active", None, "").await?;
    let idle = info["time"]["idle"].as_i64().unwrap_or(0);
    if busy(&info, &active, &row.session) || idle <= row.since {
        return Ok(false);
    }
    let messages = api(
        state,
        &row.to,
        "GET",
        &format!("/api/session/{}/message", row.session),
        None,
        "",
    )
    .await?;
    let (status, text) = last_reply(&messages);
    row.status = status.into();
    row.result = Some(cut(&text, MAX_RESULT));
    save_task(state, row);
    Ok(true)
}

/// Running: listed as active, or started (`time.busy`) after it last went idle.
fn busy(session: &Value, active: &Value, id: &str) -> bool {
    let started = session["time"]["busy"].as_i64();
    let idle = session["time"]["idle"].as_i64();
    active.as_object().is_some_and(|map| map.contains_key(id))
        || matches!((started, idle), (Some(b), Some(i)) if b > i)
        || (started.is_some() && idle.is_none())
}

/// The final assistant text of a message list (OpenCode's `/message`: newest first).
fn last_reply(messages: &Value) -> (&'static str, String) {
    let Some(list) = messages.as_array() else {
        return ("done", String::new());
    };
    for message in list {
        let kind = message["type"].as_str().unwrap_or("");
        if kind == "user" {
            // Nothing after the prompt: no reply.
            break;
        }
        if kind != "assistant" {
            continue;
        }
        if let Some(error) = message["error"]["message"].as_str() {
            return ("failed", error.to_owned());
        }
        let mut text = String::new();
        collect_text(&message["content"], &mut text);
        if !text.trim().is_empty() {
            return ("done", text.trim().to_owned());
        }
    }
    ("done", String::new())
}

fn collect_text(node: &Value, out: &mut String) {
    match node {
        Value::Array(list) => list.iter().for_each(|v| collect_text(v, out)),
        Value::Object(map) if map.get("type").and_then(Value::as_str) == Some("text") => {
            if let Some(text) = map.get("text").and_then(Value::as_str) {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str(text);
            }
        }
        _ => {}
    }
}

async fn status(
    state: &AppState,
    from: &str,
    params: &Value,
) -> std::result::Result<Value, String> {
    let id = params["task"].as_str().unwrap_or_default();
    let mut row = load_task(state, id)
        .filter(|r| r.from == from)
        .ok_or("Unknown task")?;
    if row.status == "running" {
        check(state, &mut row).await?;
    }
    let mut value = describe(state, &row);
    value["permissions"] = json!(pending(state, &row).await);
    Ok(value)
}

/* ---------- telling the calling agent ---------- */

fn session_id_ok(id: &str) -> bool {
    id.len() <= 64
        && id
            .strip_prefix("ses_")
            .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
}

/// Permission requests of a running task (its subagents' too) that the calling
/// agent answers. Empty when it can't: no session, or the rule is gone.
async fn pending(state: &AppState, row: &TaskRow) -> Vec<Value> {
    if row.status != "running"
        || row.caller.is_none()
        || grant_for(state, &row.from, &row.to).is_err()
    {
        return Vec::new();
    }
    state
        .bridge
        .call(
            &row.to,
            "permissions.list".into(),
            json!({ "sessionID": row.session }),
        )
        .await
        .ok()
        .and_then(|list| list.as_array().cloned())
        .unwrap_or_default()
}

fn request_ids(value: &Value) -> HashSet<String> {
    value["permissions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r["id"].as_str().map(str::to_owned))
        .collect()
}

/// `{task, request, decision: once|reject, message?}`: the calling agent
/// answers a permission request of its own task. What the rule denies never
/// asks, so this can't widen the rule; "always" stays with people because it
/// outlives the task.
async fn permission(
    state: &AppState,
    from: &str,
    params: &Value,
) -> std::result::Result<Value, String> {
    let id = params["task"].as_str().unwrap_or_default();
    let row = load_task(state, id)
        .filter(|r| r.from == from)
        .ok_or("Unknown task")?;
    grant_for(state, from, &row.to)?;
    let decision = params["decision"].as_str().unwrap_or_default();
    if !matches!(decision, "once" | "reject") {
        return Err("The decision is once or reject".into());
    }
    let request = params["request"].as_str().unwrap_or_default();
    // Only requests of this task's session tree.
    let list = pending(state, &row).await;
    let item = list
        .iter()
        .find(|r| r["id"].as_str() == Some(request))
        .ok_or("That request is no longer pending; someone may have answered it")?;
    let owner = item["sessionID"].as_str().unwrap_or(&row.session);
    let mut body = json!({ "decision": decision });
    if let Some(message) = params["message"].as_str().filter(|m| !m.trim().is_empty()) {
        body["message"] = json!(cut(message, 2000));
    }
    api(
        state,
        &row.to,
        "POST",
        &format!("/api/session/{owner}/permission/{request}/reply"),
        Some(body),
        "",
    )
    .await?;
    let mut value = describe(state, &row);
    let left: Vec<&Value> = list
        .iter()
        .filter(|r| r["id"].as_str() != Some(request))
        .collect();
    value["permissions"] = json!(left);
    Ok(value)
}

/// True when the calling agent, not a person, is asked about this session's
/// permission requests: Discord and phones stay quiet then.
pub fn agent_answers(state: &AppState, client: &str, session: &Value) -> bool {
    [&session["id"], &session["parent"]]
        .into_iter()
        .filter_map(Value::as_str)
        .any(|id| {
            let from = state.db.lock().ok().and_then(|conn| {
                conn.query_row(
                    "SELECT from_client FROM network_tasks
                     WHERE to_client = ?1 AND session = ?2 AND status = 'running'
                       AND caller_session IS NOT NULL LIMIT 1",
                    params![client, id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
            });
            from.is_some_and(|from| {
                state.bridge.is_online(&from) && grant_for(state, &from, client).is_ok()
            })
        })
}

fn set_notified(state: &AppState, row: &TaskRow) {
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "UPDATE network_tasks SET notified = TRUE WHERE id = ?1 AND turn = ?2",
            params![row.id, row.turn],
        );
    }
}

/// Picks up tasks whose caller was still waiting when the manager stopped.
pub fn start(state: &AppState) {
    let ids: Vec<String> = state
        .db
        .lock()
        .ok()
        .and_then(|conn| {
            let mut statement = conn
                .prepare(
                    "SELECT id FROM network_tasks
                     WHERE caller_session IS NOT NULL AND notified = FALSE",
                )
                .ok()?;
            let rows = statement.query_map([], |r| r.get(0)).ok()?;
            Some(rows.flatten().collect())
        })
        .unwrap_or_default();
    for row in ids.iter().filter_map(|id| load_task(state, id)) {
        watch(state, row, HashSet::new());
    }
}

/// Follows a task in the background and posts its permission requests and its
/// end into the calling session, which wakes the agent there. `told`: requests
/// the agent already knows.
fn watch(state: &AppState, row: TaskRow, mut told: HashSet<String>) {
    let state = state.clone();
    tokio::spawn(async move {
        let turn = row.turn;
        let started = now_ms();
        let mut misses = 0;
        loop {
            tokio::time::sleep(POLL).await;
            let Some(mut row) = load_task(&state, &row.id) else {
                return;
            };
            if row.turn != turn || row.notified {
                return;
            }
            let expired = now_ms() - started > WATCH_MS;
            if row.status == "running" && (expired || state.client_name(&row.to).is_err()) {
                row.status = "failed".into();
                row.result = Some("The remote computer never reported back".into());
                save_task(&state, &row);
            }
            // An offline target may come back with the session still there.
            if row.status == "running" && state.bridge.is_online(&row.to) {
                match check(&state, &mut row).await {
                    Ok(_) => misses = 0,
                    Err(_) if !state.bridge.is_online(&row.to) => {}
                    Err(error) => {
                        misses += 1;
                        if misses >= MAX_MISSES {
                            row.status = "failed".into();
                            row.result = Some(error);
                            save_task(&state, &row);
                        }
                    }
                }
            }
            if !state.bridge.is_online(&row.from) {
                if expired {
                    return;
                }
                continue;
            }
            if row.status != "running" {
                let text = finished_text(&describe(&state, &row));
                let label = format!("Remote task {}", row.status);
                match tell(&state, &row, "end", &label, &text).await {
                    Ok(()) => {
                        set_notified(&state, &row);
                        return;
                    }
                    // The calling session was deleted.
                    Err(error) if expired || error.contains("answered 404") => {
                        set_notified(&state, &row);
                        return;
                    }
                    Err(_) => continue,
                }
            }
            for request in pending(&state, &row).await {
                let Some(id) = request["id"].as_str() else {
                    continue;
                };
                if told.contains(id) {
                    continue;
                }
                let text = permission_text(&describe(&state, &row), &request);
                if tell(&state, &row, id, "Remote task needs permission", &text)
                    .await
                    .is_ok()
                {
                    told.insert(id.to_owned());
                }
            }
        }
    });
}

/// Adds a message to the calling session and wakes its agent. The ID is fixed
/// per notice, so a retry never adds it twice.
async fn tell(
    state: &AppState,
    row: &TaskRow,
    key: &str,
    label: &str,
    text: &str,
) -> std::result::Result<(), String> {
    let Some(session) = &row.caller else {
        return Ok(());
    };
    let key: String = key.chars().filter(char::is_ascii_alphanumeric).collect();
    let task = row.id.trim_start_matches("rt_");
    api(
        state,
        &row.from,
        "POST",
        &format!("/api/session/{session}/synthetic"),
        Some(json!({
            "id": format!("msg_{task}{}{key}", row.turn),
            "text": text,
            "description": label,
            "metadata": { "osb": { "network": true, "task": row.id } },
        })),
        "",
    )
    .await
    .map(|_| ())
}

fn finished_text(task: &Value) -> String {
    let field = |key: &str| task[key].as_str().unwrap_or_default();
    let result = match field("result") {
        "" => "(no final reply)",
        text => text,
    };
    format!(
        "<background-result kind=\"remote-task\" task=\"{}\" status=\"{}\">\nThe task on {} ended.\nSession: {}\n\n{result}\n</background-result>",
        field("task"), field("status"), field("device"), field("link"),
    )
}

fn permission_text(task: &Value, request: &Value) -> String {
    let field = |key: &str| task[key].as_str().unwrap_or_default();
    let resources: Vec<&str> = request["resources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    format!(
        "<remote-permission task=\"{}\" request=\"{}\">\nThe task on {} is waiting for your permission.\nAction: {}\nResources: {}\n{}\n</remote-permission>\nAnswer with osb_remote_permission: allow it once only if the task you gave needs it, otherwise reject it and say why.",
        field("task"),
        request["id"].as_str().unwrap_or_default(),
        field("device"),
        request["action"].as_str().unwrap_or_default(),
        cut(&resources.join("\n"), 4000),
        request["message"].as_str().unwrap_or_default(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(from: &str, to: &str) -> Grant {
        Grant {
            from: vec![from.into()],
            to: vec![to.into()],
            enabled: true,
            ..Grant::default()
        }
    }

    #[test]
    fn caller_sessions_are_plain_ids() {
        assert!(session_id_ok("ses_d63461903ffe1oFsqiaodmgSCV"));
        for bad in ["", "ses_", "ses_a/../b", "ses_a?b", "msg_abc"] {
            assert!(!session_id_ok(bad), "{bad}");
        }
    }

    #[test]
    fn grants_are_checked() {
        let mut ok = vec![grant("a", "b"), grant("b", "a")];
        assert!(validate(&mut ok).is_ok(), "both directions are separate");
        assert!(validate(&mut [grant("a", "a")]).is_err(), "itself");
        assert!(
            validate(&mut [grant("a", "b"), grant("a", "b")]).is_err(),
            "twice"
        );
        let mut relative = grant("a", "b");
        relative.directory = "srv/app".into();
        assert!(validate(&mut [relative]).is_err());
        let mut agents = grant("a", "b");
        agents.agents = vec![" explore ".into(), "".into()];
        let mut list = [agents];
        validate(&mut list).unwrap();
        assert_eq!(list[0].agents, ["explore"]);
    }

    #[test]
    fn the_most_specific_rule_wins_and_any_covers_new_computers() {
        let mut everyone = grant(ANY, ANY);
        everyone.note = "any".into();
        let mut main = grant("main", ANY);
        main.shell = true;
        let mut pair = grant("main", "prod");
        pair.note = "pair".into();
        let mut many = grant("x", "y");
        many.from = vec!["a".into(), "b".into()];
        let rules = vec![everyone, main, pair, many];
        assert_eq!(rule_for(&rules, "main", "prod").unwrap().note, "pair");
        assert!(
            rule_for(&rules, "main", "brand-new").unwrap().shell,
            "main reaches new computers"
        );
        assert_eq!(rule_for(&rules, "other", "brand-new").unwrap().note, "any");
        assert!(
            rule_for(&rules, "b", "y").is_some(),
            "several callers in one rule"
        );
        assert!(rule_for(&rules, "main", "main").is_none(), "never itself");
        assert!(rule_for(&[grant("a", "b")], "b", "a").is_none(), "one way");
        let old: Grant = serde_json::from_value(
            json!({ "from_client": "a", "to_client": "b", "enabled": true }),
        )
        .unwrap();
        assert!(
            rule_for(&[old.upgrade()], "a", "b").is_some(),
            "old links still work"
        );
        let mut list = [grant("a", "b")];
        list[0].to = vec!["b".into(), "*".into(), " b ".into()];
        validate(&mut list).unwrap();
        assert_eq!(list[0].to, ["*"]);
        let all_but = grant("main", "!thedt");
        assert!(
            rule_for(std::slice::from_ref(&all_but), "main", "thedt").is_none(),
            "excluded"
        );
        assert!(
            rule_for(std::slice::from_ref(&all_but), "main", "new-one").is_some(),
            "every other, new ones too"
        );
        let mut any_but = grant("main", ANY);
        any_but.to.push("!thedt".into());
        assert!(rule_for(&[any_but], "main", "thedt").is_none());
    }

    #[test]
    fn rules_deny_what_the_grant_does_not_allow() {
        let mut g = grant("a", "b");
        let actions = |g: &Grant| -> Vec<String> {
            session_rules(g)
                .iter()
                .map(|r| r["action"].as_str().unwrap().to_owned())
                .collect()
        };
        assert!(actions(&g).contains(&"edit".into()) && actions(&g).contains(&"bash".into()));
        g.edit = true;
        assert!(!actions(&g).contains(&"edit".into()) && actions(&g).contains(&"bash".into()));
        g.shell = true;
        assert!(actions(&g).is_empty());
    }

    #[test]
    fn the_last_assistant_text_is_the_result() {
        // Real shape: newest first, an idle marker before the reply.
        let messages = json!([
            { "type": "idle", "outcome": "succeeded" },
            { "type": "assistant", "content": [{ "type": "text", "text": "Deployed v2" }, { "type": "tool" }] },
            { "type": "assistant", "content": [{ "type": "text", "text": "older" }] },
            { "type": "user", "text": "deploy" },
        ]);
        assert_eq!(last_reply(&messages), ("done", "Deployed v2".into()));
        let failed = json!([{ "type": "assistant", "error": { "message": "rate limited" } }]);
        assert_eq!(last_reply(&failed).0, "failed");
        let none = json!([{ "type": "user", "text": "x" }, { "type": "assistant", "content": [{ "type": "text", "text": "previous task" }] }]);
        assert_eq!(last_reply(&none).1, "", "a reply from before this prompt");
    }

    #[test]
    fn busy_follows_the_session_times() {
        let s = |busy: i64, idle: i64| json!({ "time": { "busy": busy, "idle": idle } });
        assert!(busy(&s(20, 10), &json!({}), "x"));
        assert!(!busy(&s(10, 20), &json!({}), "x"));
        assert!(busy(
            &s(10, 20),
            &json!({ "x": { "type": "running" } }),
            "x"
        ));
        assert!(!busy(&json!({ "time": {} }), &json!({}), "x"), "never ran");
    }
}
