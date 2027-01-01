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
    /// Socket tickets a computer issued to a device through us (single use).
    tickets: Arc<Mutex<HashMap<String, Ticket>>>,
    /// Whether a computer runs persistent terminals (its `/api/info`).
    persistent_pty: Arc<Mutex<HashMap<String, bool>>>,
    /// Session IDs found on more than one computer -> the copy apps see. Events
    /// and routing for the other copies are dropped, or apps show it twice.
    duplicates: Arc<Mutex<HashMap<String, String>>>,
}

const MAX_TICKETS: usize = 10_000;
/// OpenCode's own ticket lifetime (`core/src/pty/ticket.ts`).
const TICKET_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// A PTY / client-MCP connect ticket the manager passed to a device. Apps
/// open those sockets with only `?ticket=` (browsers can't set headers), so
/// the ticket stands in for the device's credentials, once, for that target.
#[derive(Clone)]
pub(crate) struct Ticket {
    pub client: String,
    /// `pty:<id>`, `persistent-pty:<id>` or `mcp:<name>`.
    pub scope: String,
    pub device: crate::apps::Device,
    expires: std::time::Instant,
}

impl Unified {
    pub(crate) fn remember_ticket(
        &self,
        ticket: &str,
        client: &str,
        scope: String,
        device: crate::apps::Device,
    ) {
        if ticket.is_empty() || ticket.len() > 200 {
            return;
        }
        if let Ok(mut tickets) = self.tickets.lock() {
            let now = std::time::Instant::now();
            tickets.retain(|_, t| t.expires > now);
            if tickets.len() >= MAX_TICKETS {
                return;
            }
            tickets.insert(
                ticket.to_owned(),
                Ticket {
                    client: client.to_owned(),
                    scope,
                    device,
                    expires: now + TICKET_TTL,
                },
            );
        }
    }

    /// Takes a ticket for `scope` (single use). `None` when unknown, expired,
    /// for another target, or its device was revoked since.
    pub(crate) fn take_ticket(&self, ticket: &str, scope: &str) -> Option<Ticket> {
        let mut tickets = self.tickets.lock().ok()?;
        let found = tickets.get(ticket)?;
        if found.scope != scope {
            return None;
        }
        let found = tickets.remove(ticket)?;
        let revoked = *found.device.revoked.borrow() || found.device.revoked.has_changed().is_err();
        (found.expires > std::time::Instant::now() && !revoked).then_some(found)
    }

    pub(crate) fn persistent_pty(&self, client: &str) -> Option<bool> {
        self.persistent_pty.lock().ok()?.get(client).copied()
    }

    pub(crate) fn set_persistent_pty(&self, client: &str, available: bool) {
        if let Ok(mut map) = self.persistent_pty.lock() {
            map.insert(client.to_owned(), available);
        }
    }

    pub(crate) fn owner(&self, id: &str) -> Option<String> {
        self.owners.lock().ok()?.get(id).cloned()
    }

    pub(crate) fn learn(&self, id: &str, client: &str) {
        if !(id.starts_with("ses") || id.starts_with("pty")) || id.len() > 203 {
            return;
        }
        if self.shadowed(id, client) {
            return;
        }
        if let Ok(mut owners) = self.owners.lock() {
            if owners.len() >= MAX_OWNERS && !owners.contains_key(id) {
                owners.clear();
            }
            owners.insert(id.to_owned(), client.to_owned());
        }
    }

    /// `id` is on several computers and apps see `client`'s copy.
    pub(crate) fn pin(&self, id: &str, client: &str) {
        if let Ok(mut map) = self.duplicates.lock() {
            if map.len() >= MAX_OWNERS && !map.contains_key(id) {
                map.clear();
            }
            map.insert(id.to_owned(), client.to_owned());
        }
        if let Ok(mut owners) = self.owners.lock() {
            owners.insert(id.to_owned(), client.to_owned());
        }
    }

    /// Whether `client` holds a copy of `id` that apps don't see.
    pub(crate) fn shadowed(&self, id: &str, client: &str) -> bool {
        self.duplicates
            .lock()
            .ok()
            .and_then(|map| map.get(id).map(|pinned| pinned != client))
            .unwrap_or(false)
    }

    pub(crate) fn forget(&self, id: &str) {
        if let Ok(mut map) = self.duplicates.lock() {
            map.remove(id);
        }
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

/// Every computer this device's user may reach, with a segment, online or
/// not, sorted by segment. A device of a disabled or removed user reaches none.
pub(crate) fn computers(
    state: &AppState,
    device: &crate::apps::Device,
) -> crate::Result<Vec<(Computer, bool)>> {
    let mut clients = state.list_clients()?;
    if let Some(user) = &device.user {
        let access = crate::users::access_for_user(&*state.db.lock()?, user)?;
        clients.retain(|c| access.as_ref().is_some_and(|a| a.client(&c.id)));
    }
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
