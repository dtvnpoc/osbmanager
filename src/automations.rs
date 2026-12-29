//! Built-in automations (docs/automations.md): when an event happens and its
//! filters match, run steps in order: Discord messages, webhooks, shell commands
//! on a computer or in a sandbox, prompts, permission answers, sandbox start and
//! stop, waits, and conditions on earlier results. Admins only; nothing outside
//! the manager is loaded or run besides the steps themselves.

use crate::{live::Transition, ApiError, AppState, Result};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post, put},
    Json, Router,
};
use duckdb::{params, OptionalExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS automations (
    id TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    last_run BIGINT,
    last_status TEXT
);
CREATE TABLE IF NOT EXISTS automation_runs (
    id TEXT PRIMARY KEY,
    automation_id TEXT NOT NULL,
    name TEXT NOT NULL,
    event TEXT NOT NULL,
    started_at BIGINT NOT NULL,
    finished_at BIGINT,
    ok BOOLEAN,
    steps TEXT NOT NULL
);
"#;

/// Session events: the same ones webhooks and Discord rules get.
const SESSION_EVENTS: &[&str] = &[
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
const OTHER_EVENTS: &[&str] = &[
    "client.online",
    "client.offline",
    "manager.started",
    "manager.stopping",
    "schedule",
    "manual",
];
const MAX_AUTOMATIONS: usize = 50;
const MAX_STEPS: usize = 40;
/// How deep if blocks may nest.
const MAX_DEPTH: usize = 4;
const KEEP_RUNS: i64 = 200;
const MAX_OUTPUT: usize = 16 * 1024;
/// Runs at once, and runs allowed to wait for a slot.
const RUNNING: usize = 4;
const WAITING: usize = 32;
/// An automation fires at most this often per session in ten minutes, so an
/// automation that prompts its own session cannot loop forever.
const PER_SESSION: usize = 5;
const STOPPING_LIMIT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Trigger {
    pub event: String,
    pub clients: Vec<String>,
    pub title: String,
    pub directory: String,
    pub subagents: bool,
    pub every_minutes: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Condition {
    pub left: String,
    pub op: String,
    pub right: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Step {
    pub kind: String,
    #[serde(rename = "if")]
    pub condition: Option<Condition>,
    pub channel_id: String,
    pub text: String,
    pub url: String,
    pub body: String,
    pub target: String,
    pub client_id: String,
    pub sandbox_id: String,
    pub directory: String,
    pub command: String,
    pub timeout_seconds: u32,
    pub delivery: String,
    pub decision: String,
    pub action: String,
    pub seconds: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Automation {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub trigger: Trigger,
    pub steps: Vec<Step>,
    pub last_run: Option<i64>,
    pub last_status: Option<String>,
}

/// (automation, session) -> when it last fired, for the loop guard.
type Recent = HashMap<(String, String), VecDeque<i64>>;

#[derive(Clone)]
pub struct Automations {
    running: Arc<tokio::sync::Semaphore>,
    waiting: Arc<tokio::sync::Semaphore>,
    recent: Arc<Mutex<Recent>>,
}

impl Default for Automations {
    fn default() -> Self {
        Self {
            running: Arc::new(tokio::sync::Semaphore::new(RUNNING)),
            waiting: Arc::new(tokio::sync::Semaphore::new(WAITING)),
            recent: Arc::default(),
        }
    }
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/automations", get(list).post(create))
        .route("/api/automations/runs", get(runs))
        .route("/api/automations/{id}", put(update).delete(remove))
        .route("/api/automations/{id}/run", post(run_now))
}

/* ---------- storage ---------- */

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn load_all(state: &AppState) -> Result<Vec<Automation>> {
    let conn = state.db.lock()?;
    let mut statement =
        conn.prepare("SELECT body, last_run, last_status FROM automations ORDER BY created_at")?;
    let rows = statement
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<i64>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .filter_map(|(body, last_run, last_status)| {
            let mut automation: Automation = serde_json::from_str(&body).ok()?;
            automation.last_run = last_run;
            automation.last_status = last_status;
            Some(automation)
        })
        .collect())
}

fn load_one(state: &AppState, id: &str) -> Result<Automation> {
    load_all(state)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Unknown automation"))
}

fn body_of(automation: &Automation) -> String {
    let mut stored = automation.clone();
    stored.last_run = None;
    stored.last_status = None;
    serde_json::to_string(&stored).unwrap_or_default()
}

fn snowflake(value: &str) -> bool {
    (5..=25).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit())
}

fn text_ok(value: &str, max: usize) -> bool {
    value.len() <= max
}

fn line_ok(value: &str, max: usize) -> bool {
    value.len() <= max && !value.chars().any(char::is_control)
}

fn session_event(event: &str) -> bool {
    SESSION_EVENTS.contains(&event)
}

fn validate(automation: &mut Automation) -> Result<()> {
    let bad = |message: &str| Err(ApiError::bad_request(message.to_owned()));
    automation.name = automation.name.trim().to_owned();
    if automation.name.is_empty() || !line_ok(&automation.name, 80) {
        return bad("Give the automation a name (up to 80 characters)");
    }
    let trigger = &mut automation.trigger;
    if !session_event(&trigger.event) && !OTHER_EVENTS.contains(&trigger.event.as_str()) {
        return bad("Unknown trigger");
    }
    if trigger.clients.len() > 100 || trigger.clients.iter().any(|c| !line_ok(c, 64)) {
        return bad("Too many computers");
    }
    if !line_ok(&trigger.title, 200) || !line_ok(&trigger.directory, 4096) {
        return bad("Filters are too long");
    }
    if trigger.event == "schedule" && !(1..=10080).contains(&trigger.every_minutes) {
        return bad("A schedule runs every 1 to 10080 minutes");
    }
    let session = session_event(&trigger.event);
    if automation.steps.is_empty() || automation.steps.len() > MAX_STEPS {
        return bad("Add 1 to 40 steps");
    }
    // if / else / end markers must pair up like brackets.
    let mut open: Vec<bool> = Vec::new(); // per open block: seen its else
    for (i, step) in automation.steps.iter().enumerate() {
        let n = i + 1;
        match step.kind.as_str() {
            "if" if step.condition.is_none() => {
                return bad(&format!("Step {n}: the if block needs a condition"))
            }
            "if" if open.len() >= MAX_DEPTH => return bad("If blocks nest at most 4 deep"),
            "if" => open.push(false),
            "else" => match open.last_mut() {
                Some(seen @ false) => *seen = true,
                Some(true) => return bad(&format!("Step {n}: this if block already has an else")),
                None => return bad(&format!("Step {n}: else without an if")),
            },
            "end" if open.pop().is_none() => return bad(&format!("Step {n}: end without an if")),
            _ => {}
        }
    }
    if !open.is_empty() {
        return bad("Close every if block with an end");
    }
    if automation
        .steps
        .iter()
        .all(|s| ["if", "else", "end"].contains(&s.kind.as_str()))
    {
        return bad("Add a step that does something");
    }
    for (i, step) in automation.steps.iter_mut().enumerate() {
        let n = i + 1;
        let fail = |message: String| Err(ApiError::bad_request(format!("Step {n}: {message}")));
        if let Some(condition) = &step.condition {
            if !["eq", "ne", "contains", "not_contains"].contains(&condition.op.as_str())
                || !text_ok(&condition.left, 2000)
                || !text_ok(&condition.right, 2000)
            {
                return fail("invalid condition".into());
            }
        }
        match step.kind.as_str() {
            "discord" => {
                if !snowflake(step.channel_id.trim()) {
                    return fail("pick a Discord channel".into());
                }
                if step.text.trim().is_empty() || !text_ok(&step.text, 4000) {
                    return fail("write the message".into());
                }
            }
            "webhook" => {
                crate::webhooks::validate_url(step.url.trim())
                    .map_err(|e| ApiError::bad_request(format!("Step {n}: {}", e.message())))?;
                if !text_ok(&step.body, 64 * 1024) {
                    return fail("the body is too long".into());
                }
            }
            "shell" => {
                if step.command.trim().is_empty() || !text_ok(&step.command, 8 * 1024) {
                    return fail("write the command".into());
                }
                if step.timeout_seconds == 0 {
                    step.timeout_seconds = 60;
                }
                if step.timeout_seconds > 600 || !line_ok(&step.directory, 4096) {
                    return fail("the timeout is 1 to 600 seconds".into());
                }
                match step.target.as_str() {
                    "session" if !session => {
                        return fail("“this session” needs a session trigger".into())
                    }
                    "session" => {}
                    "client" if step.client_id.is_empty() || !line_ok(&step.client_id, 64) => {
                        return fail("pick a computer".into())
                    }
                    "client" => {}
                    "sandbox" if step.sandbox_id.is_empty() || !line_ok(&step.sandbox_id, 64) => {
                        return fail("pick a sandbox".into())
                    }
                    "sandbox" => {}
                    _ => return fail("pick where to run it".into()),
                }
                if !step.directory.is_empty() && !step.directory.starts_with('/') {
                    return fail("the folder must be an absolute path".into());
                }
            }
            "prompt" => {
                if !session {
                    return fail("prompts need a session trigger".into());
                }
                if step.text.trim().is_empty() || !text_ok(&step.text, 64 * 1024) {
                    return fail("write the prompt".into());
                }
                if step.delivery.is_empty() {
                    step.delivery = "queue".into();
                }
                if !["queue", "steer"].contains(&step.delivery.as_str()) {
                    return fail("invalid delivery".into());
                }
            }
            "permission" => {
                if !session {
                    return fail("answering permissions needs a session trigger".into());
                }
                if !["once", "always", "reject"].contains(&step.decision.as_str()) {
                    return fail("pick allow once, always or deny".into());
                }
            }
            "sandbox" => {
                if step.sandbox_id.is_empty() || !line_ok(&step.sandbox_id, 64) {
                    return fail("pick a sandbox".into());
                }
                if !["start", "stop"].contains(&step.action.as_str()) {
                    return fail("pick start or stop".into());
                }
            }
            "wait" => {
                if !(1..=3600).contains(&step.seconds) {
                    return fail("wait 1 to 3600 seconds".into());
                }
            }
            "stop" | "if" | "end" => {}
            "else" => step.condition = None,
            _ => return fail("unknown step".into()),
        }
    }
    Ok(())
}

/* ---------- API ---------- */

async fn list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    Ok(Json(json!(load_all(&state)?)))
}

async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(mut automation): Json<Automation>,
) -> Result<Json<Automation>> {
    state.authorize_admin(&headers)?;
    validate(&mut automation)?;
    automation.id = uuid::Uuid::new_v4().to_string();
    automation.last_run = None;
    automation.last_status = None;
    let conn = state.db.lock()?;
    let count: i64 = conn.query_row("SELECT count(*) FROM automations", [], |r| r.get(0))?;
    if count as usize >= MAX_AUTOMATIONS {
        return Err(ApiError::bad_request("At most 50 automations"));
    }
    conn.execute(
        "INSERT INTO automations (id, body, created_at) VALUES (?1, ?2, ?3)",
        params![automation.id, body_of(&automation), now_ms()],
    )?;
    Ok(Json(automation))
}

async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(mut automation): Json<Automation>,
) -> Result<Json<Automation>> {
    state.authorize_admin(&headers)?;
    let current = load_one(&state, &id)?;
    validate(&mut automation)?;
    automation.id = id;
    automation.last_run = current.last_run;
    automation.last_status = current.last_status;
    let conn = state.db.lock()?;
    conn.execute(
        "UPDATE automations SET body = ?2 WHERE id = ?1",
        params![automation.id, body_of(&automation)],
    )?;
    Ok(Json(automation))
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    let conn = state.db.lock()?;
    conn.execute("DELETE FROM automations WHERE id = ?1", [&id])?;
    conn.execute(
        "DELETE FROM automation_runs WHERE automation_id = ?1",
        [&id],
    )?;
    Ok(StatusCode::NO_CONTENT)
}

async fn run_now(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let automation = load_one(&state, &id)?;
    let event = Event::bare("manual");
    let run_id = start(&state, automation, event)
        .ok_or_else(|| ApiError::unavailable("Too many automations are running"))?;
    Ok(Json(json!({ "run_id": run_id })))
}

#[derive(Deserialize)]
struct RunsQuery {
    automation: Option<String>,
}

async fn runs(
    State(state): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<RunsQuery>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT id, automation_id, name, event, started_at, finished_at, ok, steps FROM automation_runs
         WHERE ?1 IS NULL OR automation_id = ?1 ORDER BY started_at DESC LIMIT 50",
    )?;
    let rows = statement
        .query_map([query.automation], |r| {
            let steps: String = r.get(7)?;
            Ok(json!({
                "id": r.get::<_, String>(0)?,
                "automation_id": r.get::<_, String>(1)?,
                "name": r.get::<_, String>(2)?,
                "event": r.get::<_, String>(3)?,
                "started_at": r.get::<_, i64>(4)?,
                "finished_at": r.get::<_, Option<i64>>(5)?,
                "ok": r.get::<_, Option<bool>>(6)?,
                "steps": serde_json::from_str::<Value>(&steps).unwrap_or(json!([])),
            }))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(Json(json!(rows)))
}

/* ---------- events ---------- */

/// What happened, and the session or computer it happened to.
#[derive(Clone, Debug, Default)]
pub struct Event {
    name: String,
    client: Option<String>,
    session: Option<Value>,
}

impl Event {
    fn bare(name: &str) -> Self {
        Self {
            name: name.to_owned(),
            ..Self::default()
        }
    }
}

fn matches(automation: &Automation, event: &Event) -> bool {
    let trigger = &automation.trigger;
    if !automation.enabled || trigger.event != event.name {
        return false;
    }
    if let Some(client) = &event.client {
        if !trigger.clients.is_empty() && !trigger.clients.contains(client) {
            return false;
        }
    }
    if let Some(session) = &event.session {
        let title = session["title"].as_str().unwrap_or_default().to_lowercase();
        let directory = session["directory"].as_str().unwrap_or_default();
        if !trigger.title.is_empty() && !title.contains(&trigger.title.to_lowercase()) {
            return false;
        }
        if !trigger.directory.is_empty() && !directory.starts_with(&trigger.directory) {
            return false;
        }
        // Run events of subagents are opt-in; requests and "done" always count.
        let run_event = matches!(
            event.name.as_str(),
            "session.idle" | "session.failed" | "session.interrupted" | "session.busy"
        );
        if run_event && session["parent"].is_string() && !trigger.subagents {
            return false;
        }
    }
    true
}

/// Fires automations for one event, off the caller's path.
fn fire(state: &AppState, event: Event) {
    let state = state.clone();
    tokio::task::spawn_blocking(move || {
        let Ok(all) = load_all(&state) else { return };
        for automation in all.into_iter().filter(|a| matches(a, &event)) {
            if let Some(session) = event.session.as_ref().and_then(|s| s["id"].as_str()) {
                if !allow_again(&state, &automation.id, session) {
                    continue;
                }
            }
            start(&state, automation, event.clone());
        }
    });
}

fn allow_again(state: &AppState, automation: &str, session: &str) -> bool {
    let now = now_ms();
    let mut recent = state
        .automations
        .recent
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if recent.len() > 10_000 {
        recent.clear();
    }
    let times = recent
        .entry((automation.to_owned(), session.to_owned()))
        .or_default();
    while times.front().is_some_and(|t| now - t > 10 * 60_000) {
        times.pop_front();
    }
    if times.len() >= PER_SESSION {
        return false;
    }
    times.push_back(now);
    true
}

/// Session status transitions (the same feed as webhooks and Discord).
pub fn dispatch(state: &AppState, transitions: &[Transition]) {
    for transition in transitions {
        if !session_event(transition.event) {
            continue;
        }
        let state = state.clone();
        let transition = transition.clone();
        tokio::spawn(async move {
            let session =
                crate::live::with_title(&state, &transition.client, &transition.session).await;
            fire(
                &state,
                Event {
                    name: transition.event.to_owned(),
                    client: Some(transition.client.clone()),
                    session: Some(session),
                },
            );
        });
    }
}

/// A computer's control socket connected or went away.
pub fn client_changed(state: &AppState, client: &str, online: bool) {
    let name = if online {
        "client.online"
    } else {
        "client.offline"
    };
    fire(
        state,
        Event {
            name: name.into(),
            client: Some(client.to_owned()),
            session: None,
        },
    );
}

/// Init: runs once the manager is listening, and starts the schedule clock.
pub fn manager_started(state: &AppState) {
    fire(state, Event::bare("manager.started"));
    let state = state.clone();
    tokio::spawn(async move {
        let mut fired: HashMap<String, i64> = HashMap::new();
        let mut tick = tokio::time::interval(Duration::from_secs(20));
        loop {
            tick.tick().await;
            let due = {
                let state = state.clone();
                let fired = fired.clone();
                tokio::task::spawn_blocking(move || {
                    let now = now_ms();
                    load_all(&state)
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|a| a.enabled && a.trigger.event == "schedule")
                        .filter(|a| {
                            let last = fired.get(&a.id).copied().or(a.last_run).unwrap_or(0);
                            now - last >= i64::from(a.trigger.every_minutes) * 60_000
                        })
                        .collect::<Vec<_>>()
                })
                .await
                .unwrap_or_default()
            };
            for automation in due {
                fired.insert(automation.id.clone(), now_ms());
                start(&state, automation, Event::bare("schedule"));
            }
        }
    });
}

/// Deinit: runs `manager.stopping` automations and waits for them, up to 10 s.
pub async fn manager_stopping(state: &AppState) {
    let state = state.clone();
    let event = Event::bare("manager.stopping");
    let work = async move {
        let all = {
            let state = state.clone();
            tokio::task::spawn_blocking(move || load_all(&state).unwrap_or_default())
                .await
                .unwrap_or_default()
        };
        let mut tasks = Vec::new();
        for automation in all.into_iter().filter(|a| matches(a, &event)) {
            let state = state.clone();
            let event = event.clone();
            tasks.push(tokio::spawn(async move {
                let run_id = uuid::Uuid::new_v4().to_string();
                execute(&state, &automation, &event, &run_id).await;
            }));
        }
        for task in tasks {
            let _ = task.await;
        }
    };
    let _ = tokio::time::timeout(STOPPING_LIMIT, work).await;
}

/* ---------- running ---------- */

/// Queues a run; `None` when too many are already waiting.
fn start(state: &AppState, automation: Automation, event: Event) -> Option<String> {
    let waiting = state.automations.waiting.clone().try_acquire_owned().ok()?;
    let run_id = uuid::Uuid::new_v4().to_string();
    let state = state.clone();
    let id = run_id.clone();
    tokio::spawn(async move {
        let _waiting = waiting;
        let Ok(_running) = state.automations.running.clone().acquire_owned().await else {
            return;
        };
        execute(&state, &automation, &event, &id).await;
    });
    Some(run_id)
}

#[derive(Clone, Debug, Default, Serialize)]
struct StepResult {
    index: usize,
    kind: String,
    skipped: bool,
    ok: bool,
    status: String,
    output: String,
    exit: Option<i64>,
}

fn cut(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_owned();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// Template values for `{{name}}`.
fn context(state: &AppState, event: &Event, results: &[StepResult]) -> HashMap<String, String> {
    let mut values = HashMap::new();
    values.insert("event".into(), event.name.clone());
    values.insert("time".into(), now_ms().to_string());
    if let Some(client) = &event.client {
        values.insert("client.id".into(), client.clone());
        values.insert(
            "client.name".into(),
            state.client_name(client).unwrap_or_else(|_| client.clone()),
        );
    }
    if let Some(session) = &event.session {
        let field = |key: &str| session[key].as_str().unwrap_or_default().to_owned();
        values.insert("session.id".into(), field("id"));
        values.insert("session.title".into(), field("title"));
        values.insert("session.directory".into(), field("directory"));
        if let Some(client) = &event.client {
            values.insert(
                "link".into(),
                format!(
                    "{}/c/{client}/s/{}",
                    state.config.public_url.trim_end_matches('/'),
                    field("id")
                ),
            );
        }
    }
    let mut put = |prefix: &str, result: &StepResult| {
        values.insert(format!("{prefix}.ok"), result.ok.to_string());
        values.insert(format!("{prefix}.status"), result.status.clone());
        values.insert(format!("{prefix}.output"), result.output.clone());
        values.insert(
            format!("{prefix}.exit"),
            result.exit.map(|e| e.to_string()).unwrap_or_default(),
        );
    };
    for result in results {
        put(&format!("steps.{}", result.index), result);
    }
    if let Some(last) = results.iter().rev().find(|r| !r.skipped) {
        put("last", last);
    }
    values
}

/// Replaces `{{ name }}`; unknown names become empty. `quote` shell-quotes each
/// value, so a session title can never break out of a command.
fn render(template: &str, values: &HashMap<String, String>, quote: bool) -> String {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let value = values
            .get(after[..end].trim())
            .map(String::as_str)
            .unwrap_or_default();
        if quote {
            out.push('\'');
            out.push_str(&value.replace('\'', "'\\''"));
            out.push('\'');
        } else {
            out.push_str(value);
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

fn holds(condition: &Condition, values: &HashMap<String, String>) -> bool {
    let left = render(&condition.left, values, false);
    let right = render(&condition.right, values, false);
    match condition.op.as_str() {
        "eq" => left.trim() == right.trim(),
        "ne" => left.trim() != right.trim(),
        "contains" => left.contains(&right),
        "not_contains" => !left.contains(&right),
        _ => false,
    }
}

fn save_run(
    state: &AppState,
    automation: &Automation,
    event: &Event,
    run_id: &str,
    started: i64,
    results: &[StepResult],
    ok: Option<bool>,
) {
    let Ok(conn) = state.db.lock() else { return };
    let steps = serde_json::to_string(results).unwrap_or_else(|_| "[]".into());
    let finished = ok.map(|_| now_ms());
    let _ = conn.execute(
        "INSERT OR REPLACE INTO automation_runs (id, automation_id, name, event, started_at, finished_at, ok, steps)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![run_id, automation.id, automation.name, event.name, started, finished, ok, steps],
    );
    if let Some(ok) = ok {
        // A failure the next step handled still counts as a good run.
        let status = if ok {
            "ok".to_owned()
        } else {
            results
                .iter()
                .rev()
                .find(|r| !r.skipped && !r.ok)
                .map(|r| format!("step {} failed: {}", r.index, cut(&r.status, 200)))
                .unwrap_or_else(|| "failed".into())
        };
        let _ = conn.execute(
            "UPDATE automations SET last_run = ?2, last_status = ?3 WHERE id = ?1",
            params![automation.id, started, status],
        );
        let _ = conn.execute(
            "DELETE FROM automation_runs WHERE id NOT IN
             (SELECT id FROM automation_runs ORDER BY started_at DESC LIMIT ?1)",
            [KEEP_RUNS],
        );
    }
}

/// Tracks if / else / end markers. `blocks` holds, per open block, whether
/// its parent branch runs and whether the current branch runs. Returns the
/// marker's status, or None for an ordinary step.
fn advance(
    blocks: &mut Vec<(bool, bool)>,
    kind: &str,
    met: impl FnOnce() -> bool,
) -> Option<&'static str> {
    let live = blocks.last().is_none_or(|&(_, branch)| branch);
    match kind {
        "if" => {
            let met = live && met();
            blocks.push((live, met));
            Some(if !live {
                "skipped"
            } else if met {
                "condition met"
            } else {
                "condition not met"
            })
        }
        "else" => {
            let block = blocks.last_mut()?;
            block.1 = block.0 && !block.1;
            Some(if block.1 { "else branch" } else { "skipped" })
        }
        "end" => {
            blocks.pop();
            Some("end of block")
        }
        _ => None,
    }
}

async fn execute(state: &AppState, automation: &Automation, event: &Event, run_id: &str) {
    let started = now_ms();
    let mut results: Vec<StepResult> = Vec::new();
    save_run(state, automation, event, run_id, started, &results, None);
    let mut ok = true;
    // Per open if block: (the block's parent ran, this branch runs).
    let mut blocks: Vec<(bool, bool)> = Vec::new();
    for (i, step) in automation.steps.iter().enumerate() {
        let values = context(state, event, &results);
        let mut result = StepResult {
            index: i + 1,
            kind: step.kind.clone(),
            ..StepResult::default()
        };
        let live = blocks.last().is_none_or(|&(_, branch)| branch);
        let marker = advance(&mut blocks, &step.kind, || {
            step.condition.as_ref().is_some_and(|c| holds(c, &values))
        });
        if let Some(status) = marker {
            // Markers never become {{last.*}}.
            result.skipped = true;
            result.ok = true;
            result.status = status.into();
            results.push(result);
            continue;
        }
        if !live {
            result.skipped = true;
            result.ok = true;
            result.status = "skipped: other branch".into();
            results.push(result);
            continue;
        }
        if step.condition.as_ref().is_some_and(|c| !holds(c, &values)) {
            result.skipped = true;
            result.ok = true;
            result.status = "skipped: condition not met".into();
            results.push(result);
            continue;
        }
        if step.kind == "stop" {
            result.ok = true;
            result.status = "stopped here".into();
            results.push(result);
            break;
        }
        match run_step(state, step, event, &values).await {
            Ok(outcome) => {
                result.ok = outcome.exit.is_none_or(|code| code == 0);
                result.status = outcome.status;
                result.output = cut(&outcome.output, MAX_OUTPUT);
                result.exit = outcome.exit;
            }
            Err(error) => {
                result.ok = false;
                result.status = cut(&error, 500);
            }
        }
        let failed = !result.ok;
        results.push(result);
        save_run(state, automation, event, run_id, started, &results, None);
        if failed {
            // A failed step ends the run unless the next step (or if block) checks for it.
            let checks = |c: &Condition| {
                [&c.left, &c.right]
                    .iter()
                    .any(|s| s.contains("last.") || s.contains("steps."))
            };
            let next_checks = automation
                .steps
                .get(i + 1)
                .and_then(|s| s.condition.as_ref())
                .is_some_and(checks);
            if !next_checks {
                ok = false;
                break;
            }
        }
    }
    save_run(
        state,
        automation,
        event,
        run_id,
        started,
        &results,
        Some(ok),
    );
}

#[derive(Default)]
struct Outcome {
    status: String,
    output: String,
    exit: Option<i64>,
}

impl Outcome {
    fn done(status: impl Into<String>) -> Self {
        Self {
            status: status.into(),
            ..Self::default()
        }
    }
}

fn session_of(event: &Event) -> std::result::Result<(String, String), String> {
    let client = event.client.clone().ok_or("No session for this trigger")?;
    let session = event
        .session
        .as_ref()
        .and_then(|s| s["id"].as_str())
        .ok_or("No session for this trigger")?;
    Ok((client, session.to_owned()))
}

async fn rpc(
    state: &AppState,
    client: &str,
    method: &str,
    params: Value,
) -> std::result::Result<Value, String> {
    crate::bridge::validate_rpc(method, &params).map_err(|e| e.message().to_owned())?;
    state
        .bridge
        .call(client, method.into(), params)
        .await
        .map_err(|e| e.message().to_owned())
}

async fn run_step(
    state: &AppState,
    step: &Step,
    event: &Event,
    values: &HashMap<String, String>,
) -> std::result::Result<Outcome, String> {
    match step.kind.as_str() {
        "discord" => {
            let text = render(&step.text, values, false);
            crate::discord::send_text(state, step.channel_id.trim(), &text).await?;
            Ok(Outcome::done("sent"))
        }
        "webhook" => webhook(step, values).await,
        "shell" => shell(state, step, event, values).await,
        "prompt" => {
            let (client, session) = session_of(event)?;
            let text = render(&step.text, values, false);
            rpc(
                state,
                &client,
                "sessions.prompt",
                json!({ "sessionID": session, "text": text, "delivery": step.delivery }),
            )
            .await?;
            Ok(Outcome::done(format!("prompt {}d", step.delivery)))
        }
        "permission" => {
            let (client, session) = session_of(event)?;
            let pending = rpc(
                state,
                &client,
                "permissions.list",
                json!({ "sessionID": session }),
            )
            .await?;
            let mut answered = 0;
            for request in pending.as_array().into_iter().flatten() {
                let Some(id) = request["id"].as_str() else {
                    continue;
                };
                rpc(
                    state,
                    &client,
                    "permissions.reply",
                    json!({ "sessionID": session, "requestID": id, "decision": step.decision }),
                )
                .await?;
                answered += 1;
            }
            Ok(Outcome::done(format!(
                "answered {answered} request(s): {}",
                step.decision
            )))
        }
        "sandbox" => {
            let summary =
                crate::sandbox::set_running(state, step.sandbox_id.clone(), step.action == "start")
                    .await
                    .map_err(|e| e.message().to_owned())?;
            Ok(Outcome::done(format!(
                "{}: {}",
                summary.name, summary.status
            )))
        }
        "wait" => {
            tokio::time::sleep(Duration::from_secs(step.seconds.into())).await;
            Ok(Outcome::done(format!("waited {} s", step.seconds)))
        }
        other => Err(format!("unknown step {other}")),
    }
}

async fn webhook(
    step: &Step,
    values: &HashMap<String, String>,
) -> std::result::Result<Outcome, String> {
    let url = crate::webhooks::validate_url(&render(step.url.trim(), values, false))
        .map_err(|e| e.message().to_owned())?;
    // Pinned to the checked address: no private targets, no DNS tricks.
    let address = crate::webhooks::resolve(&url).await?;
    let host = url.host_str().unwrap_or_default().to_owned();
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .resolve(&host, address)
        .build()
        .map_err(|_| "Client error".to_owned())?;
    let body = render(&step.body, values, false);
    let json_body = serde_json::from_str::<Value>(&body).is_ok();
    let response = client
        .post(url)
        .header(
            "content-type",
            if json_body {
                "application/json"
            } else {
                "text/plain; charset=utf-8"
            },
        )
        .header("user-agent", "osbmanager-automation")
        .body(body)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                "Timed out".to_owned()
            } else {
                "Delivery failed".to_owned()
            }
        })?;
    let status = response.status().as_u16();
    let text = response.text().await.unwrap_or_default();
    Ok(Outcome {
        status: format!("HTTP {status}"),
        output: cut(&text, 4096),
        exit: Some(if (200..300).contains(&status) {
            0
        } else {
            i64::from(status)
        }),
    })
}

fn sandbox_client(state: &AppState, id: &str) -> std::result::Result<String, String> {
    let conn = state.db.lock().map_err(|e| e.message().to_owned())?;
    conn.query_row("SELECT client_id FROM sandboxes WHERE id = ?1", [id], |r| {
        r.get::<_, Option<String>>(0)
    })
    .optional()
    .map_err(|_| "Database error".to_owned())?
    .flatten()
    .ok_or_else(|| "Unknown sandbox, or it has no computer yet".to_owned())
}

/// Runs a command through the computer's own OpenCode server (`/api/shell`),
/// then waits for it and reads its output.
async fn shell(
    state: &AppState,
    step: &Step,
    event: &Event,
    values: &HashMap<String, String>,
) -> std::result::Result<Outcome, String> {
    let (client, default_dir) = match step.target.as_str() {
        "session" => {
            let client = event.client.clone().ok_or("No session for this trigger")?;
            let dir = event
                .session
                .as_ref()
                .and_then(|s| s["directory"].as_str())
                .map(str::to_owned);
            (client, dir)
        }
        "client" => (step.client_id.clone(), None),
        "sandbox" => (
            sandbox_client(state, &step.sandbox_id)?,
            Some("/workspace".to_owned()),
        ),
        _ => return Err("Pick where to run the command".into()),
    };
    if !state.bridge.is_online(&client) {
        return Err("That computer is offline".into());
    }
    let directory = Some(step.directory.clone())
        .filter(|d| !d.is_empty())
        .or(default_dir);
    let command = render(&step.command, values, true);
    let timeout = u64::from(step.timeout_seconds.clamp(1, 600));
    let request = |method: &str, path: String, body: Option<Value>| {
        let mut params = json!({ "method": method, "path": path });
        if let Some(body) = body {
            params["body"] = body;
        }
        if let Some(dir) = &directory {
            params["directory"] = json!(dir);
        }
        params
    };
    let mut body = json!({ "command": command, "timeout": timeout * 1000 });
    if let Some(dir) = &directory {
        body["cwd"] = json!(dir);
    }
    let created = rpc(
        state,
        &client,
        "api.request",
        request("POST", "/api/shell".into(), Some(body)),
    )
    .await?;
    let status = created["status"].as_u64().unwrap_or(0);
    let Some(id) = created["data"]["data"]["id"].as_str().map(str::to_owned) else {
        let why = created["data"]["error"]["message"]
            .as_str()
            .or(created["text"].as_str())
            .unwrap_or("no shell id");
        return Err(format!(
            "Could not start the command (HTTP {status}): {}",
            cut(why, 300)
        ));
    };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout + 15);
    let mut info = Value::Null;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let got = rpc(
            state,
            &client,
            "api.request",
            request("GET", format!("/api/shell/{id}"), None),
        )
        .await?;
        info = got["data"]["data"].clone();
        if info["status"].as_str().is_some_and(|s| s != "running") {
            break;
        }
    }
    let output = rpc(
        state,
        &client,
        "api.request",
        json!({
            "method": "GET", "path": format!("/api/shell/{id}/output"),
            "query": { "limit": MAX_OUTPUT },
            "directory": directory,
        }),
    )
    .await
    .ok()
    .and_then(|o| o["data"]["data"]["output"].as_str().map(str::to_owned))
    .unwrap_or_default();
    let state_name = info["status"].as_str().unwrap_or("running").to_owned();
    let exit = info["exit"].as_i64();
    let exit = match state_name.as_str() {
        "exited" => exit.or(Some(0)),
        _ => Some(exit.unwrap_or(124)),
    };
    Ok(Outcome {
        status: match exit {
            Some(code) if state_name == "exited" => format!("exit {code}"),
            _ => state_name,
        },
        output,
        exit,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(v: Value) -> Automation {
        serde_json::from_value(v).unwrap()
    }

    /// Which ordinary steps run, given each if's outcome in order.
    fn runs(kinds: &[&str], conditions: &[bool]) -> Vec<usize> {
        let mut blocks = Vec::new();
        let mut conditions = conditions.iter().copied();
        let mut ran = Vec::new();
        for (i, kind) in kinds.iter().enumerate() {
            let live = blocks.last().is_none_or(|&(_, b): &(bool, bool)| b);
            let marker = advance(&mut blocks, kind, || conditions.next().unwrap());
            if marker.is_none() && live {
                ran.push(i);
            }
        }
        ran
    }

    #[test]
    fn if_else_blocks_pick_one_branch() {
        let k = ["shell", "if", "discord", "else", "webhook", "end", "wait"];
        assert_eq!(runs(&k, &[true]), [0, 2, 6]);
        assert_eq!(runs(&k, &[false]), [0, 4, 6]);
        // Nested: the inner if is not even evaluated in a dead branch.
        let n = [
            "if", "if", "shell", "else", "wait", "end", "else", "discord", "end",
        ];
        assert_eq!(runs(&n, &[true, false]), [4]);
        assert_eq!(runs(&n, &[true, true]), [2]);
        assert_eq!(runs(&n, &[false]), [7]);
    }

    #[test]
    fn if_blocks_must_pair_up() {
        let make = |kinds: &[&str]| {
            let steps: Vec<Value> = kinds
                .iter()
                .map(|k| match *k {
                    "if" => json!({ "kind": "if", "if": { "left": "{{last.ok}}", "op": "eq", "right": "true" } }),
                    "wait" => json!({ "kind": "wait", "seconds": 1 }),
                    k => json!({ "kind": k }),
                })
                .collect();
            validate(&mut parse(
                json!({ "name": "x", "trigger": { "event": "manual" }, "steps": steps }),
            ))
        };
        assert!(make(&["wait", "if", "wait", "else", "wait", "end"]).is_ok());
        assert!(make(&["if", "wait"]).is_err(), "unclosed");
        assert!(make(&["wait", "end"]).is_err(), "end without if");
        assert!(make(&["wait", "else"]).is_err(), "else without if");
        assert!(
            make(&["if", "wait", "else", "wait", "else", "end"]).is_err(),
            "two elses"
        );
        assert!(make(&["if", "end"]).is_err(), "nothing to do");
        assert!(
            validate(&mut parse(
                json!({ "name": "x", "trigger": { "event": "manual" },
            "steps": [{ "kind": "if" }, { "kind": "wait", "seconds": 1 }, { "kind": "end" }] })
            ))
            .is_err(),
            "if needs a condition"
        );
    }

    #[test]
    fn templates_fill_values_and_quote_them_for_shell() {
        let mut values = HashMap::new();
        values.insert("session.title".to_owned(), "it's $(rm -rf /)".to_owned());
        values.insert("last.exit".to_owned(), "0".to_owned());
        assert_eq!(
            render(
                "Done: {{ session.title }} ({{last.exit}}) {{nope}}",
                &values,
                false
            ),
            "Done: it's $(rm -rf /) (0) "
        );
        assert_eq!(
            render("echo {{session.title}}", &values, true),
            r"echo 'it'\''s $(rm -rf /)'"
        );
        assert_eq!(render("open {{ only", &values, false), "open {{ only");
        let condition = |op: &str, right: &str| Condition {
            left: "{{last.exit}}".into(),
            op: op.into(),
            right: right.into(),
        };
        assert!(holds(&condition("eq", "0"), &values));
        assert!(!holds(&condition("ne", "0"), &values));
        assert!(holds(&condition("not_contains", "1"), &values));
    }

    #[test]
    fn automations_are_checked_before_saving() {
        let mut ok = parse(json!({
            "name": " Notify ", "enabled": true,
            "trigger": { "event": "session.done" },
            "steps": [
                { "kind": "shell", "target": "session", "command": "git status" },
                { "kind": "discord", "channel_id": "123456789", "text": "{{last.output}}",
                  "if": { "left": "{{last.exit}}", "op": "eq", "right": "0" } },
            ],
        }));
        validate(&mut ok).unwrap();
        assert_eq!(ok.name, "Notify");
        assert_eq!(ok.steps[0].timeout_seconds, 60);
        let mut prompt_without_session = parse(json!({
            "name": "x", "trigger": { "event": "schedule", "every_minutes": 5 },
            "steps": [{ "kind": "prompt", "text": "hi" }],
        }));
        assert!(validate(&mut prompt_without_session).is_err());
        let mut bad_schedule = parse(json!({
            "name": "x", "trigger": { "event": "schedule" }, "steps": [{ "kind": "wait", "seconds": 1 }],
        }));
        assert!(validate(&mut bad_schedule).is_err());
        let mut private_hook = parse(json!({
            "name": "x", "trigger": { "event": "manual" },
            "steps": [{ "kind": "webhook", "url": "http://example.com" }],
        }));
        assert!(validate(&mut private_hook).is_err(), "https only");
    }

    #[test]
    fn filters_pick_the_right_sessions() {
        let automation = Automation {
            enabled: true,
            trigger: Trigger {
                event: "session.idle".into(),
                clients: vec!["c1".into()],
                title: "deploy".into(),
                directory: "/srv".into(),
                ..Trigger::default()
            },
            ..Automation::default()
        };
        let event = |client: &str, title: &str, dir: &str, parent: bool| Event {
            name: "session.idle".into(),
            client: Some(client.into()),
            session: Some(json!({
                "id": "s", "title": title, "directory": dir,
                "parent": if parent { json!("p") } else { Value::Null },
            })),
        };
        assert!(matches(
            &automation,
            &event("c1", "Deploy API", "/srv/api", false)
        ));
        assert!(!matches(
            &automation,
            &event("c2", "Deploy API", "/srv/api", false)
        ));
        assert!(!matches(
            &automation,
            &event("c1", "Fix bug", "/srv/api", false)
        ));
        assert!(!matches(
            &automation,
            &event("c1", "Deploy API", "/home", false)
        ));
        assert!(
            !matches(&automation, &event("c1", "Deploy API", "/srv/api", true)),
            "subagent"
        );
    }
}
