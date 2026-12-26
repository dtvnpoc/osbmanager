//! The unified OpenCode API: every connected computer behind one
//! OpenCode-compatible server at the manager's root (docs/unified-api.md).
//!
//! A request is authenticated as an app device, checked against the blocked
//! routes, then either answered here (merged lists, the event stream, the
//! virtual folders) or rewritten for one computer and sent over its tunnel.

pub(crate) mod paths;
pub(crate) mod rewrite;
mod route;

use crate::AppState;
use axum::{routing::any, Router};
use paths::Platform;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS unified_names (
    client_id TEXT PRIMARY KEY,
    segment TEXT UNIQUE NOT NULL
);
"#;

const MAX_OWNERS: usize = 50_000;

/// Routing caches: which computer owns a session or terminal.
#[derive(Clone, Default)]
pub struct Unified {
    owners: Arc<Mutex<HashMap<String, String>>>,
    tmp: Arc<Mutex<HashMap<String, String>>>,
}

impl Unified {
    pub(crate) fn owner(&self, id: &str) -> Option<String> {
        self.owners.lock().ok()?.get(id).cloned()
    }

    pub(crate) fn learn(&self, id: &str, client: &str) {
        if !(id.starts_with("ses") || id.starts_with("pty")) || id.len() > 203 {
            return;
        }
        if let Ok(mut owners) = self.owners.lock() {
            if owners.len() >= MAX_OWNERS && !owners.contains_key(id) {
                owners.clear();
            }
            owners.insert(id.to_owned(), client.to_owned());
        }
    }

    pub(crate) fn forget(&self, id: &str) {
        if let Ok(mut owners) = self.owners.lock() {
            owners.remove(id);
        }
    }

    pub(crate) fn temp_dir(&self, client: &str) -> Option<String> {
        self.tmp.lock().ok()?.get(client).cloned()
    }

    pub(crate) fn set_temp_dir(&self, client: &str, dir: String) {
        if let Ok(mut tmp) = self.tmp.lock() {
            tmp.insert(client.to_owned(), dir);
        }
    }
}

/// A computer taking part in the unified API.
#[derive(Clone, Debug)]
pub(crate) struct Computer {
    pub id: String,
    pub seg: String,
    pub platform: Platform,
    /// The client's location (its OpenCode home), real path.
    pub home: String,
}

impl Computer {
    pub(crate) fn rewrite(&self) -> rewrite::Computer<'_> {
        rewrite::Computer {
            seg: &self.seg,
            platform: self.platform,
        }
    }
}

/// Every computer with a segment, online or not, sorted by segment.
pub(crate) fn computers(state: &AppState) -> crate::Result<Vec<(Computer, bool)>> {
    let clients = state.list_clients()?;
    let conn = state.db.lock()?;
    let mut known: HashMap<String, String> = HashMap::new();
    {
        let mut statement = conn.prepare("SELECT client_id, segment FROM unified_names")?;
        let rows =
            statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (client, seg) = row?;
            known.insert(client, seg);
        }
    }
    let mut taken: std::collections::HashSet<String> =
        known.values().map(|s| s.to_ascii_lowercase()).collect();
    let mut out = Vec::new();
    for client in clients {
        let seg = match known.get(&client.id) {
            Some(seg) => seg.clone(),
            None => {
                let base = paths::segment_base(&client.name);
                let mut seg = base.clone();
                let mut n = 2;
                while taken.contains(&seg.to_ascii_lowercase()) {
                    seg = format!("{base}-{n}");
                    n += 1;
                }
                conn.execute(
                    "INSERT INTO unified_names (client_id, segment) VALUES (?1, ?2)",
                    [&client.id, &seg],
                )?;
                taken.insert(seg.to_ascii_lowercase());
                seg
            }
        };
        let online = client.online
            && state
                .bridge
                .capabilities(&client.id)
                .is_some_and(|c| c.tunnel);
        out.push((
            Computer {
                platform: paths::platform_of(&client.location),
                home: client.location,
                id: client.id,
                seg,
            },
            online,
        ));
    }
    out.sort_by(|a, b| a.0.seg.cmp(&b.0.seg));
    Ok(out)
}

/// Every `/api/*` path the manager does not serve itself. Registered last.
pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api", any(route::handle))
        .route("/api/{*rest}", any(route::handle))
}
