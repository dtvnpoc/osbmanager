use crate::{
    auth::{self, ADMIN_SESSION_SECONDS},
    bridge::ClientBridge,
    db::Database,
    settings::Settings,
    ApiError, Result,
};
use axum::http::{HeaderMap, StatusCode};
use duckdb::{params, OptionalExt};
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

#[derive(Clone)]
pub struct AppConfig {
    pub public_url: String,
    pub sandbox_root: PathBuf,
    pub sandbox_manager_url: String,
    pub sandbox_image: String,
    /// Optional `host:ip` entry so nested sandbox containers can resolve the manager.
    pub sandbox_add_host: Option<String>,
    /// Docker network sandboxes join. `None` uses the engine default bridge.
    pub sandbox_network: Option<String>,
    pub docker_enabled: bool,
}

#[derive(Debug, Serialize)]
pub struct ClientSummary {
    pub id: String,
    pub name: String,
    pub location: String,
    pub online: bool,
    pub applied_revision: Option<i64>,
    pub sync_error: Option<String>,
}

#[derive(Clone)]
pub struct AppState {
    pub db: Database,
    pub bridge: ClientBridge,
    pub config: AppConfig,
    setup_code_hash: Arc<Mutex<Option<String>>>,
    login_attempts: Arc<Mutex<VecDeque<i64>>>,
    pub sandbox_lock: Arc<tokio::sync::Mutex<()>>,
}

impl AppState {
    pub fn open(
        path: &Path,
        initial_email: Option<String>,
        initial_password: Option<String>,
        config: AppConfig,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let db = Database::open(path)?;
        let setup_code_hash = {
            let conn = db.lock().map_err(|error| error.message().to_owned())?;
            conn.execute(
                "INSERT INTO settings (id, snapshot) VALUES (1, ?1) ON CONFLICT DO NOTHING",
                [serde_json::to_string(&Settings::default())?],
            )?;

            let has_admin: bool =
                conn.query_row("SELECT EXISTS (SELECT 1 FROM admin)", [], |row| row.get(0))?;
            if has_admin {
                None
            } else if let (Some(email), Some(password)) = (initial_email, initial_password) {
                let hash = auth::hash_password(&email, &password)
                    .map_err(|error| error.message().to_owned())?;
                conn.execute(
                    "INSERT INTO admin (id, email, password_hash) VALUES (1, ?1, ?2)",
                    params![email, hash],
                )?;
                None
            } else {
                let setup_code = auth::random_token();
                eprintln!("First-start setup code: {setup_code}");
                Some(auth::token_hash(&setup_code))
            }
        };

        Ok(Self {
            db,
            bridge: ClientBridge::default(),
            config,
            setup_code_hash: Arc::new(Mutex::new(setup_code_hash)),
            login_attempts: Arc::default(),
            sandbox_lock: Arc::default(),
        })
    }

    pub fn admin_email(&self) -> Result<Option<String>> {
        let conn = self.db.lock()?;
        Ok(conn
            .query_row("SELECT email FROM admin WHERE id = 1", [], |row| row.get(0))
            .optional()?)
    }

    pub async fn complete_setup(
        &self,
        email: String,
        password: String,
        setup_code: String,
    ) -> Result<String> {
        let expected = auth::token_hash(&setup_code);
        self.require_setup_code(&expected)?;

        let hash_email = email.clone();
        let password_hash =
            tokio::task::spawn_blocking(move || auth::hash_password(&hash_email, &password))
                .await
                .map_err(|_| ApiError::internal("Setup failed"))??;

        let mut setup_code_hash = self
            .setup_code_hash
            .lock()
            .map_err(|_| ApiError::internal("Setup state unavailable"))?;
        if setup_code_hash.as_deref() != Some(expected.as_str()) {
            return Err(ApiError::unauthorized());
        }

        let conn = self.db.lock()?;
        conn.execute(
            "INSERT INTO admin (id, email, password_hash) VALUES (1, ?1, ?2)",
            params![email, password_hash],
        )?;
        *setup_code_hash = None;
        drop(conn);
        drop(setup_code_hash);

        self.create_admin_session()
    }

    pub async fn login(&self, email: String, password: String) -> Result<String> {
        self.record_login_attempt()?;
        if password.len() > 1024 {
            return Err(ApiError::unauthorized());
        }

        let (admin_email, password_hash): (String, String) = {
            let conn = self.db.lock()?;
            conn.query_row(
                "SELECT email, password_hash FROM admin WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or_else(ApiError::unauthorized)?
        };

        let password_matches =
            tokio::task::spawn_blocking(move || auth::verify_password(&password, &password_hash))
                .await
                .map_err(|_| ApiError::internal("Login failed"))?;

        if password_matches && email == admin_email {
            self.create_admin_session()
        } else {
            Err(ApiError::unauthorized())
        }
    }

    pub fn logout(&self, headers: &HeaderMap) -> Result<()> {
        let token = auth::bearer(headers)?;
        let conn = self.db.lock()?;
        conn.execute(
            "DELETE FROM admin_sessions WHERE token_hash = ?1",
            [auth::token_hash(token)],
        )?;
        Ok(())
    }

    pub fn authorize_admin(&self, headers: &HeaderMap) -> Result<()> {
        let token_hash = auth::token_hash(auth::bearer(headers)?);
        let conn = self.db.lock()?;
        let authorized: bool = conn.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM admin_sessions WHERE token_hash = ?1 AND expires_at > ?2
            )",
            params![token_hash, auth::now()],
            |row| row.get(0),
        )?;

        if authorized {
            Ok(())
        } else {
            Err(ApiError::unauthorized())
        }
    }

    pub fn client_for(&self, headers: &HeaderMap) -> Result<(String, String)> {
        let token_hash = auth::token_hash(auth::bearer(headers)?);
        let conn = self.db.lock()?;
        let client_id = conn
            .query_row(
                "SELECT id FROM clients WHERE token_hash = ?1",
                [&token_hash],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(ApiError::unauthorized)?;
        Ok((client_id, token_hash))
    }

    pub fn client_token_is_current(&self, client_id: &str, token_hash: &str) -> Result<bool> {
        let conn = self.db.lock()?;
        Ok(conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM clients WHERE id = ?1 AND token_hash = ?2)",
            params![client_id, token_hash],
            |row| row.get(0),
        )?)
    }

    pub fn provision_client(&self, name: &str, location: &str) -> Result<(String, String)> {
        let conn = self.db.lock()?;
        insert_client(&conn, name, location)
    }

    pub fn revoke_client(&self, client_id: &str) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute("DELETE FROM clients WHERE id = ?1", [client_id])?;
        drop(conn);
        self.bridge.disconnect(client_id);
        Ok(())
    }

    pub fn list_clients(&self) -> Result<Vec<ClientSummary>> {
        let conn = self.db.lock()?;
        let mut statement = conn.prepare(
            "SELECT id, name, location, applied_revision, sync_error
             FROM clients ORDER BY name, id",
        )?;
        let rows = statement.query_map([], |row| {
            let id: String = row.get(0)?;
            Ok(ClientSummary {
                online: self.bridge.is_online(&id),
                id,
                name: row.get(1)?,
                location: row.get(2)?,
                applied_revision: row.get(3)?,
                sync_error: row.get(4)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn settings(&self) -> Result<Settings> {
        let conn = self.db.lock()?;
        load_settings(&conn)
    }

    pub fn save_settings(&self, mut settings: Settings) -> Result<Settings> {
        settings.validate()?;
        let conn = self.db.lock()?;
        let current = load_settings(&conn)?;
        if settings.revision != current.revision {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Settings changed; refresh before saving",
            ));
        }

        settings.revision += 1;
        conn.execute(
            "UPDATE settings SET snapshot = ?1 WHERE id = 1",
            [serde_json::to_string(&settings)
                .map_err(|_| ApiError::bad_request("Invalid settings"))?],
        )?;
        drop(conn);
        self.bridge.publish_settings(&settings);
        Ok(settings)
    }

    pub fn sync_client(&self, client_id: &str) -> Result<()> {
        self.bridge.sync_client(client_id, self.settings()?)
    }

    pub fn record_settings_result(
        &self,
        client_id: &str,
        generation: &str,
        revision: i64,
        error: Option<&str>,
    ) -> Result<()> {
        if self.bridge.current_generation(client_id).as_deref() != Some(generation) {
            return Ok(());
        }

        let conn = self.db.lock()?;
        if let Some(error) = error {
            conn.execute(
                "UPDATE clients SET sync_error = ?1 WHERE id = ?2",
                params![error, client_id],
            )?;
        } else {
            conn.execute(
                "UPDATE clients SET applied_revision = ?1, sync_error = NULL WHERE id = ?2",
                params![revision, client_id],
            )?;
        }
        Ok(())
    }

    fn require_setup_code(&self, expected: &str) -> Result<()> {
        let setup_code_hash = self
            .setup_code_hash
            .lock()
            .map_err(|_| ApiError::internal("Setup state unavailable"))?;
        if setup_code_hash.as_deref() == Some(expected) {
            Ok(())
        } else {
            Err(ApiError::unauthorized())
        }
    }

    fn record_login_attempt(&self) -> Result<()> {
        let mut attempts = self
            .login_attempts
            .lock()
            .map_err(|_| ApiError::internal("Login state unavailable"))?;
        let cutoff = auth::now() - 60;
        while attempts.front().is_some_and(|attempt| *attempt <= cutoff) {
            attempts.pop_front();
        }
        if attempts.len() >= 10 {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "Too many login attempts; try again in a minute",
            ));
        }
        attempts.push_back(auth::now());
        Ok(())
    }

    fn create_admin_session(&self) -> Result<String> {
        let token = auth::random_token();
        let conn = self.db.lock()?;
        conn.execute(
            "DELETE FROM admin_sessions WHERE expires_at <= ?1",
            [auth::now()],
        )?;
        conn.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?1, ?2)",
            params![
                auth::token_hash(&token),
                auth::now() + ADMIN_SESSION_SECONDS
            ],
        )?;
        Ok(token)
    }
}

pub fn load_settings(conn: &duckdb::Connection) -> Result<Settings> {
    let snapshot: String =
        conn.query_row("SELECT snapshot FROM settings WHERE id = 1", [], |row| {
            row.get(0)
        })?;
    serde_json::from_str(&snapshot).map_err(|_| ApiError::internal("Stored settings are invalid"))
}

pub fn insert_client(
    conn: &duckdb::Connection,
    name: &str,
    location: &str,
) -> Result<(String, String)> {
    let id = uuid::Uuid::new_v4().to_string();
    let token = auth::random_token();
    conn.execute(
        "INSERT INTO clients (id, name, location, token_hash) VALUES (?1, ?2, ?3, ?4)",
        params![id, name, location, auth::token_hash(&token)],
    )?;
    Ok((id, token))
}
