//! The unified OpenCode API: every connected computer behind one
//! OpenCode-compatible server at the manager's root (docs/unified-api.md).
//!
//! STUB: lane C implements this module. `SCHEMA`, `Unified` and `routes`
//! are the interface other modules rely on.

use crate::AppState;
use axum::Router;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS unified_names (
    client_id TEXT PRIMARY KEY,
    segment TEXT UNIQUE NOT NULL
);
"#;

/// Routing caches: which computer owns a session or terminal.
#[derive(Clone, Default)]
pub struct Unified {}

/// Every `/api/*` path the manager does not serve itself. Registered last.
pub fn routes() -> Router<AppState> {
    Router::new()
}
