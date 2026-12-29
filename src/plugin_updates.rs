//! Plugin auto-update (docs/plugin-updates.md): on a schedule, each online
//! computer updates the OpenCode plugins it reports as outdated (branch and npm
//! specs, through OpenCode's own `plugin.update`) and moves its OSB plugin to
//! the newest release tag. Admins turn it on and pick the interval.

use crate::{ApiError, AppState, Result};
use axum::{
    extract::State,
    http::HeaderMap,
    routing::{get, post},
    Json, Router,
};
use duckdb::{params, OptionalExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS plugin_updates (
    id INTEGER PRIMARY KEY,
    config TEXT NOT NULL,
    last_run BIGINT,
    report TEXT
);
"#;

/// Plugin versions that answer `plugins.check` / `plugins.update`.
const MIN_PLUGIN: &str = "0.2.124";
const RELEASES: &str = "https://api.github.com/repos/dtvnpoc/osbplugin/tags?per_page=30";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub enabled: bool,
    /// Hours between runs (1..168).
    pub every_hours: u32,
    /// Move the OSB plugin to the newest release tag too.
    pub osb: bool,
    /// Also update other outdated plugins (branch and npm specs).
    pub others: bool,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            enabled: false,
            every_hours: 6,
            osb: true,
            others: true,
        }
    }
}

#[derive(Clone, Default)]
pub struct PluginUpdates {
    running: Arc<tokio::sync::Mutex<()>>,
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/plugin-updates", get(get_state).put(put_config))
        .route("/api/plugin-updates/run", post(run_now))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or_default()
}

fn load(state: &AppState) -> Result<(Config, Option<i64>, Value)> {
    let conn = state.db.lock()?;
    let row = conn
        .query_row(
            "SELECT config, last_run, report FROM plugin_updates WHERE id = 1",
            [],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, Option<String>>(2)?,
                ))
            },
        )
        .optional()?;
    Ok(match row {
        None => (Config::default(), None, json!([])),
        Some((config, last_run, report)) => (
            serde_json::from_str(&config).unwrap_or_default(),
            last_run,
            report
                .and_then(|r| serde_json::from_str(&r).ok())
                .unwrap_or_else(|| json!([])),
        ),
    })
}

fn save_config(state: &AppState, config: &Config) -> Result<()> {
    let conn = state.db.lock()?;
    conn.execute(
        "INSERT INTO plugin_updates (id, config) VALUES (1, ?1)
         ON CONFLICT (id) DO UPDATE SET config = excluded.config",
        [serde_json::to_string(config).unwrap_or_default()],
    )?;
    Ok(())
}

fn save_report(state: &AppState, report: &Value) {
    if let Ok(conn) = state.db.lock() {
        let _ = conn.execute(
            "INSERT INTO plugin_updates (id, config, last_run, report) VALUES (1, ?1, ?2, ?3)
             ON CONFLICT (id) DO UPDATE SET last_run = excluded.last_run, report = excluded.report",
            params![
                serde_json::to_string(&Config::default()).unwrap_or_default(),
                now_ms(),
                report.to_string()
            ],
        );
    }
}

fn public(config: &Config, last_run: Option<i64>, report: Value) -> Value {
    json!({ "config": config, "last_run": last_run, "report": report, "min_plugin": MIN_PLUGIN })
}

async fn get_state(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let (config, last_run, report) = load(&state)?;
    Ok(Json(public(&config, last_run, report)))
}

async fn put_config(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(config): Json<Config>,
) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    if !(1..=168).contains(&config.every_hours) {
        return Err(ApiError::bad_request("Check every 1 to 168 hours"));
    }
    save_config(&state, &config)?;
    let (config, last_run, report) = load(&state)?;
    Ok(Json(public(&config, last_run, report)))
}

async fn run_now(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&headers)?;
    let (config, _, _) = load(&state)?;
    // Spawned so the run finishes even when the browser gives up waiting.
    let task = state.clone();
    let report = tokio::spawn(async move { run(&task, &config).await })
        .await
        .map_err(|_| ApiError::bad_request("The update stopped unexpectedly"))??;
    let (config, last_run, _) = load(&state)?;
    Ok(Json(public(&config, last_run, report)))
}

/// `a >= b` for `x.y.z` versions (an optional leading `v`).
pub fn at_least(version: &str, min: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> {
        v.trim_start_matches('v')
            .split('.')
            .map(|p| p.parse().unwrap_or(0))
            .collect()
    };
    parts(version) >= parts(min)
}

/// The newest `vX.Y.Z` tag of the OSB plugin on GitHub.
async fn latest_tag() -> std::result::Result<String, String> {
    let url = std::env::var("OSB_PLUGIN_TAGS_URL").unwrap_or_else(|_| RELEASES.into());
    let tags: Value = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| "Client error".to_owned())?
        .get(url)
        .header("user-agent", "osbmanager")
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|_| "Could not reach GitHub".to_owned())?
        .json()
        .await
        .map_err(|_| "Unreadable tag list".to_owned())?;
    tags.as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| t["name"].as_str())
        .filter(|name| {
            let mut parts = name.strip_prefix('v').unwrap_or("").split('.');
            (0..3).all(|_| {
                parts
                    .next()
                    .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
            }) && parts.next().is_none()
        })
        .max_by(|a, b| {
            if at_least(a, b) && a != b {
                std::cmp::Ordering::Greater
            } else if a == b {
                std::cmp::Ordering::Equal
            } else {
                std::cmp::Ordering::Less
            }
        })
        .map(str::to_owned)
        .ok_or_else(|| "No release tags found".into())
}

/// One pass over every online computer. Returns the per-computer report.
pub async fn run(state: &AppState, config: &Config) -> Result<Value> {
    let Ok(_one) = state.plugin_updates.running.try_lock() else {
        return Err(ApiError::bad_request("An update is already running"));
    };
    let tag = if config.osb {
        Some(latest_tag().await)
    } else {
        None
    };
    let clients = state.list_clients()?;
    let mut report = Vec::new();
    for client in clients.iter().filter(|c| c.online) {
        let version = client.plugin_version.clone().unwrap_or_default();
        let mut entry = json!({
            "client": client.id, "name": client.name, "version": version, "time": now_ms(),
        });
        if !at_least(&version, MIN_PLUGIN) {
            entry["status"] = json!(format!(
                "Needs OSB plugin {MIN_PLUGIN}+ (has {}); update it once by hand",
                if version.is_empty() { "?" } else { &version }
            ));
            report.push(entry);
            continue;
        }
        let checked = state
            .bridge
            .call(&client.id, "plugins.check".into(), json!({}))
            .await;
        let checked = match checked {
            Ok(v) => v,
            Err(e) => {
                entry["status"] = json!(format!("Check failed: {}", e.message()));
                report.push(entry);
                continue;
            }
        };
        let targets: Vec<Value> = if config.others {
            checked["outdated"].as_array().cloned().unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut params = json!({ "targets": targets });
        match &tag {
            Some(Ok(tag)) if !at_least(&version, tag) => params["tag"] = json!(tag),
            Some(Err(error)) => entry["osb_error"] = json!(error),
            _ => {}
        }
        if targets.is_empty() && params.get("tag").is_none() {
            entry["status"] = json!("Up to date");
            report.push(entry);
            continue;
        }
        if let Err(e) = crate::bridge::validate_rpc("plugins.update", &params) {
            entry["status"] = json!(format!("Refused: {}", e.message()));
            report.push(entry);
            continue;
        }
        match state
            .bridge
            .call(&client.id, "plugins.update".into(), params)
            .await
        {
            Ok(result) => {
                let updated = result["updated"].as_array().map(Vec::len).unwrap_or(0);
                let osb = result["self"]
                    .as_array()
                    .and_then(|s| s.first())
                    .and_then(|s| s["to"].as_str())
                    .map(|to| format!("; OSB → {}", to.rsplit('#').next().unwrap_or(to)))
                    .unwrap_or_default();
                entry["status"] = json!(format!("Updated {updated} plugin(s){osb}"));
                entry["result"] = result;
            }
            Err(e) => entry["status"] = json!(format!("Update failed: {}", e.message())),
        }
        report.push(entry);
    }
    let report = json!(report);
    save_report(state, &report);
    Ok(report)
}

/// Runs on the configured interval while enabled.
pub fn start(state: &AppState) {
    let state = state.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(300));
        loop {
            tick.tick().await;
            let Ok((config, last_run, _)) = load(&state) else {
                continue;
            };
            let due = last_run
                .is_none_or(|last| now_ms() - last >= i64::from(config.every_hours) * 3_600_000);
            if config.enabled && due {
                let _ = run(&state, &config).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_numerically() {
        assert!(at_least("0.2.124", "0.2.124"));
        assert!(at_least("v0.2.130", "0.2.124"));
        assert!(!at_least("0.2.99", "0.2.124"));
        assert!(at_least("0.10.0", "0.9.9"));
        assert!(!at_least("", "0.2.124"));
    }
}
