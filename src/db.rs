use crate::{ApiError, Result};
use duckdb::Connection;
use std::{
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
};

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS admin (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    location TEXT NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    applied_revision BIGINT,
    sync_error TEXT
);

CREATE TABLE IF NOT EXISTS device_grants (
    device_code_hash TEXT PRIMARY KEY,
    user_code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    location TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    last_poll_at BIGINT NOT NULL DEFAULT 0,
    interval_seconds BIGINT NOT NULL DEFAULT 5,
    decision BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS setup_codes (
    code_hash TEXT PRIMARY KEY,
    expires_at BIGINT NOT NULL,
    failures BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    snapshot TEXT NOT NULL
);

ALTER TABLE clients ADD COLUMN IF NOT EXISTS conflicts TEXT DEFAULT '[]';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS synced_at BIGINT;
CREATE TABLE IF NOT EXISTS sync_revisions (
    revision BIGINT PRIMARY KEY,
    detail TEXT NOT NULL,
    summary TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sync_logins (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    sealed BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS sandboxes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    client_id TEXT,
    container_name TEXT UNIQUE NOT NULL,
    state TEXT NOT NULL,
    created_at BIGINT NOT NULL
);
ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS host_root TEXT;
ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS vscode_sync BOOLEAN DEFAULT TRUE;
ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS docker BOOLEAN DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS vscode_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision BIGINT NOT NULL,
    body TEXT NOT NULL,
    updated_at BIGINT NOT NULL,
    updated_by TEXT NOT NULL
);
"#;

#[derive(Clone)]
pub struct Database {
    connection: Arc<Mutex<Connection>>,
}

impl Database {
    pub fn open(path: &Path) -> std::result::Result<Self, duckdb::Error> {
        let connection = Connection::open(path)?;
        connection.execute_batch(SCHEMA)?;
        connection.execute_batch(crate::webhooks::SCHEMA)?;
        connection.execute_batch(crate::discord::SCHEMA)?;
        connection.execute_batch(crate::automations::SCHEMA)?;
        connection.execute_batch(crate::plugin_updates::SCHEMA)?;
        connection.execute_batch(crate::network::SCHEMA)?;
        connection.execute_batch(crate::apps::SCHEMA)?;
        connection.execute_batch(crate::push::SCHEMA)?;
        connection.execute_batch(crate::unified::SCHEMA)?;
        connection.execute_batch(crate::git_profile::SCHEMA)?;
        // Last: it extends tables the others create.
        connection.execute_batch(crate::users::SCHEMA)?;
        Ok(Self {
            connection: Arc::new(Mutex::new(connection)),
        })
    }

    pub fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.connection
            .lock()
            .map_err(|_| ApiError::internal("Database lock poisoned"))
    }
}
