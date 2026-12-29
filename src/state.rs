use crate::{
    auth::{self, ADMIN_SESSION_SECONDS},
    bridge::ClientBridge,
    db::Database,
    settings::FileStamp,
    sync::SyncStore,
    users::{self, Access},
    ApiError, Result,
};
use axum::http::{HeaderMap, StatusCode};
use duckdb::{params, OptionalExt};
use serde::Serialize;
use std::{
    collections::VecDeque,
    path::Path,
    sync::{Arc, Mutex},
};

#[derive(Clone)]
pub struct AppConfig {
    pub public_url: String,
    /// Absolute path on the Linux Docker host, not the manager's filesystem.
    pub sandbox_root: String,
    /// Manager origin seen by workers: the bridge alias inside a container,
    /// otherwise the public URL.
    pub sandbox_manager_url: String,
    pub sandbox_image: String,
    /// Optional `host:ip` entry for sandbox containers.
    pub sandbox_add_host: Option<String>,
    /// Prefix of the per-sandbox bridges, used when the manager is a container.
    pub sandbox_network: String,
    /// Docker ID of the manager's container. `None` when it runs on the host,
    /// and workers then use the engine's default bridge.
    pub manager_container: Option<String>,
}

#[derive(Serialize)]
pub struct ClientSummary {
    pub sync: Option<bool>,
    pub sync_auth: bool,
    pub plugin_version: Option<String>,
    pub compression: Option<&'static str>,
    pub synced_at: Option<i64>,
    pub conflicts: Vec<FileStamp>,
    pub id: String,
    pub name: String,
    pub location: String,
    pub online: bool,
    pub applied_revision: Option<i64>,
    pub sync_error: Option<String>,
    /// Whether the signed-in user may revoke it: admins, and members for
    /// computers they brought in.
    pub can_revoke: bool,
    #[serde(skip)]
    owner: Option<String>,
}

#[derive(Clone)]
pub struct AppState {
    pub(crate) sync: Arc<SyncStore>,
    pub db: Database,
    pub bridge: ClientBridge,
    pub config: AppConfig,
    setup_code_hash: Arc<Mutex<Option<String>>>,
    login_attempts: Arc<Mutex<VecDeque<i64>>>,
    pub sandbox_lock: Arc<tokio::sync::Mutex<()>>,
    pub(crate) sandbox_revision: Arc<tokio::sync::Mutex<Option<i64>>>,
    /// Sandboxes being created in the background, and failed creations.
    pub(crate) sandbox_pending: Arc<Mutex<Vec<crate::sandbox::Pending>>>,
    pub live: crate::live::LiveHub,
    pub(crate) streams: crate::streams::StreamRelay,
    pub webhooks: crate::webhooks::Webhooks,
    pub discord: crate::discord::Discord,
    pub automations: crate::automations::Automations,
    pub plugin_updates: crate::plugin_updates::PluginUpdates,
    /// Devices using the unified OpenCode API (apps.rs).
    pub apps: crate::apps::Apps,
    /// Plugin tunnels carrying unified-API traffic (tunnel.rs).
    pub tunnels: crate::tunnel::Tunnels,
    /// Routing caches for the unified API (unified/).
    pub unified: crate::unified::Unified,
}

impl AppState {
    pub fn open(
        path: &Path,
        initial_email: Option<String>,
        initial_password: Option<String>,
        config: AppConfig,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let db = Database::open(path)?;
        let sync = Arc::new(SyncStore::open(
            &db,
            path.parent().unwrap_or(Path::new(".")),
        )?);
        let setup_code_hash = {
            let conn = db.lock().map_err(|error| error.message().to_owned())?;
            users::migrate(&conn).map_err(|error| error.message().to_owned())?;
            let has_admin = users::count(&conn).map_err(|error| error.message().to_owned())? > 0;
            if has_admin {
                None
            } else if let (Some(email), Some(password)) = (initial_email, initial_password) {
                let hash = auth::hash_password(&email, &password)
                    .map_err(|error| error.message().to_owned())?;
                users::insert(
                    &conn,
                    &email,
                    &hash,
                    users::Role::Admin,
                    &Default::default(),
                )
                .map_err(|error| error.message().to_owned())?;
                None
            } else {
                let setup_code = auth::random_token();
                eprintln!("First-start setup code: {setup_code}");
                Some(auth::token_hash(&setup_code))
            }
        };

        Ok(Self {
            sync,
            db,
            bridge: ClientBridge::default(),
            config,
            setup_code_hash: Arc::new(Mutex::new(setup_code_hash)),
            login_attempts: Arc::default(),
            sandbox_lock: Arc::default(),
            sandbox_revision: Arc::default(),
            sandbox_pending: Arc::default(),
            live: Default::default(),
            streams: Default::default(),
            webhooks: Default::default(),
            discord: Default::default(),
            automations: Default::default(),
            plugin_updates: Default::default(),
            apps: Default::default(),
            tunnels: Default::default(),
            unified: Default::default(),
        })
    }

    /// Deletes stored sync files the current settings no longer use (blocking).
    pub fn prune_sync_files(&self) {
        self.sync.prune_unused(&self.db);
    }

    /// Whether the first admin still has to be created.
    pub fn setup_required(&self) -> Result<bool> {
        Ok(users::count(&*self.db.lock()?)? == 0)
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
        if users::count(&conn)? > 0 {
            return Err(ApiError::unauthorized());
        }
        let user = users::insert(
            &conn,
            &email,
            &password_hash,
            users::Role::Admin,
            &Default::default(),
        )?;
        *setup_code_hash = None;
        drop(conn);
        drop(setup_code_hash);

        self.create_session(&user)
    }

    pub async fn login(&self, email: String, password: String) -> Result<String> {
        self.record_login_attempt()?;
        if password.len() > 1024 || email.len() > 254 {
            return Err(ApiError::unauthorized());
        }

        let found = users::credentials(&*self.db.lock()?, &email)?;
        // An unknown email still costs a hash check, so timing does not tell
        // which emails have accounts.
        let (user, password_hash) = match found {
            Some((id, hash)) => (Some(id), hash),
            None => (None, dummy_hash().to_owned()),
        };

        let password_matches =
            tokio::task::spawn_blocking(move || auth::verify_password(&password, &password_hash))
                .await
                .map_err(|_| ApiError::internal("Login failed"))?;

        match user {
            Some(user) if password_matches => self.create_session(&user),
            _ => Err(ApiError::unauthorized()),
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

    /// The signed-in user's access for a session token given outside an HTTP
    /// header (sockets). `None` when the session ended or the user was disabled.
    pub fn token_access(&self, token: &str) -> Result<Option<Access>> {
        if !crate::live::token_shape_ok(token) {
            return Ok(None);
        }
        let conn = self.db.lock()?;
        match users::user_for_session(&conn, &auth::token_hash(token))? {
            Some(user) => Ok(Some(users::resolve(&conn, user)?)),
            None => Ok(None),
        }
    }

    /// The signed-in user behind `Authorization: Bearer`, any role.
    pub fn access(&self, headers: &HeaderMap) -> Result<Access> {
        let token = auth::bearer(headers)?;
        self.token_access(token)?.ok_or_else(ApiError::unauthorized)
    }

    /// Admin-only routes: 401 without a session, 403 for members.
    pub fn authorize_admin(&self, headers: &HeaderMap) -> Result<()> {
        self.access(headers)?.require_admin()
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

    /// The computer a client belongs to, as used by access rules.
    pub fn client_name(&self, client_id: &str) -> Result<String> {
        let conn = self.db.lock()?;
        conn.query_row(
            "SELECT name FROM clients WHERE id = ?1",
            [client_id],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(ApiError::unauthorized)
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
        insert_client(&conn, name, location, None)
    }

    /// Gives an existing client a new token and drops its current connection.
    pub fn rotate_client_token(&self, client_id: &str) -> Result<String> {
        let token = auth::random_token();
        let conn = self.db.lock()?;
        let changed = conn.execute(
            "UPDATE clients SET token_hash = ?2 WHERE id = ?1",
            params![client_id, auth::token_hash(&token)],
        )?;
        drop(conn);
        if changed == 0 {
            return Err(ApiError::unavailable("Sandbox has no associated client"));
        }
        self.bridge.disconnect(client_id);
        Ok(token)
    }

    /// A new token for a sandbox's client, recreating the client under the same
    /// id when it was revoked (Docker labels name that id).
    pub fn reissue_client(&self, client_id: &str, name: &str, location: &str) -> Result<String> {
        let token = auth::random_token();
        let conn = self.db.lock()?;
        let changed = conn.execute(
            "UPDATE clients SET token_hash = ?2 WHERE id = ?1",
            params![client_id, auth::token_hash(&token)],
        )?;
        if changed == 0 {
            conn.execute(
                "INSERT INTO clients (id, name, location, token_hash) VALUES (?1, ?2, ?3, ?4)",
                params![client_id, name, location, auth::token_hash(&token)],
            )?;
        }
        drop(conn);
        self.bridge.disconnect(client_id);
        Ok(token)
    }

    pub fn client_exists(&self, client_id: &str) -> Result<bool> {
        Ok(self.db.lock()?.query_row(
            "SELECT EXISTS (SELECT 1 FROM clients WHERE id = ?1)",
            [client_id],
            |row| row.get(0),
        )?)
    }

    pub fn revoke_client(&self, client_id: &str) -> Result<()> {
        let conn = self.db.lock()?;
        conn.execute("DELETE FROM clients WHERE id = ?1", [client_id])?;
        drop(conn);
        self.bridge.disconnect(client_id);
        Ok(())
    }

    /// The clients this user may see.
    pub fn visible_clients(&self, access: &Access) -> Result<Vec<ClientSummary>> {
        let mut clients = self.list_clients()?;
        clients.retain(|c| access.client(&c.id));
        for client in &mut clients {
            client.can_revoke =
                access.admin() || client.owner.as_deref() == Some(access.user.id.as_str());
        }
        Ok(clients)
    }

    pub fn list_clients(&self) -> Result<Vec<ClientSummary>> {
        let conn = self.db.lock()?;
        let mut statement = conn.prepare(
            "SELECT id, name, location, applied_revision, sync_error, conflicts, synced_at, owner_id
             FROM clients ORDER BY name, id",
        )?;
        let rows = statement.query_map([], |row| {
            let id: String = row.get(0)?;
            let caps = self.bridge.capabilities(&id);
            let conflicts: Option<String> = row.get(5)?;
            Ok(ClientSummary {
                online: caps.is_some(),
                sync: caps.as_ref().map(|c| c.sync),
                sync_auth: caps.as_ref().is_some_and(|c| c.auth),
                compression: caps.as_ref().and_then(|c| c.compression),
                plugin_version: caps.and_then(|c| c.version),
                conflicts: serde_json::from_str(conflicts.as_deref().unwrap_or("[]"))
                    .unwrap_or_default(),
                synced_at: row.get(6)?,
                id,
                name: row.get(1)?,
                location: row.get(2)?,
                applied_revision: row.get(3)?,
                sync_error: row.get(4)?,
                can_revoke: true,
                owner: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn record_settings_result(
        &self,
        client_id: &str,
        generation: &str,
        revision: i64,
        error: Option<&str>,
        conflicts: Vec<FileStamp>,
    ) -> Result<()> {
        if self.bridge.current_generation(client_id).as_deref() != Some(generation) {
            return Ok(());
        }

        let conn = self.db.lock()?;
        if revision != crate::sync::head_number(&conn)?
            || conflicts.len() > 3000
            || conflicts.iter().any(|f| {
                !crate::settings::is_safe_config_path(&f.path)
                    || !crate::settings::digest_valid(&f.sha256)
            })
        {
            return Ok(());
        }
        let conflicts = serde_json::to_string(&conflicts)
            .map_err(|_| ApiError::internal("Invalid conflicts"))?;
        conn.execute(
            "UPDATE clients SET applied_revision=COALESCE(?1,applied_revision),
             sync_error=?2, conflicts=?3, synced_at=?4 WHERE id=?5",
            params![
                error.is_none().then_some(revision),
                error,
                conflicts,
                auth::now(),
                client_id
            ],
        )?;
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

    fn create_session(&self, user_id: &str) -> Result<String> {
        let token = auth::random_token();
        let conn = self.db.lock()?;
        conn.execute(
            "DELETE FROM admin_sessions WHERE expires_at <= ?1",
            [auth::now()],
        )?;
        conn.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at, user_id) VALUES (?1, ?2, ?3)",
            params![
                auth::token_hash(&token),
                auth::now() + ADMIN_SESSION_SECONDS,
                user_id
            ],
        )?;
        Ok(token)
    }
}

/// A valid Argon2 hash of a random password, checked when the email is unknown.
fn dummy_hash() -> &'static str {
    static HASH: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    HASH.get_or_init(|| {
        auth::hash_password("nobody@invalid", &auth::random_token()).unwrap_or_default()
    })
}

/// `owner`: the member who brought this computer in (their setup code or
/// approval), so they reach it; `None` for admins and sandboxes.
pub fn insert_client(
    conn: &duckdb::Connection,
    name: &str,
    location: &str,
    owner: Option<&str>,
) -> Result<(String, String)> {
    let token = auth::random_token();
    // The same computer and folder enrolling again (lost enrollment file, a new
    // install) gets its existing client back with a new token, instead of a
    // second entry. The old token stops working.
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM clients WHERE name = ?1 AND location = ?2 ORDER BY id LIMIT 1",
            params![name, location],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(id) = existing {
        conn.execute(
            "UPDATE clients SET token_hash = ?2 WHERE id = ?1",
            params![id, auth::token_hash(&token)],
        )?;
        return Ok((id, token));
    }
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO clients (id, name, location, token_hash, owner_id) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, name, location, auth::token_hash(&token), owner],
    )?;
    Ok((id, token))
}
