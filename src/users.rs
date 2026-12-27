//! Manager users (docs/users.md). An admin can do everything, including
//! managing users. A member reaches only what an admin granted: some or all
//! clients and sandboxes, and a few manager areas (creating sandboxes,
//! connecting computers, settings sync, OpenCode apps).
//!
//! Access is resolved per request from the database, so a change applies at
//! once to HTTP calls and within seconds to open sockets. A member also
//! reaches what they brought in themselves: computers enrolled with their
//! setup code or approval, sandboxes they created, and each reachable
//! sandbox's own client.

use crate::{auth, ApiError, AppState, Result};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, patch, put},
    Json, Router,
};
use duckdb::{params, Connection, OptionalExt};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{json, Value};
use std::collections::HashSet;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL,
    permissions TEXT NOT NULL DEFAULT '{}',
    disabled BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL
);
ALTER TABLE admin_sessions ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE clients ADD COLUMN IF NOT EXISTS owner_id TEXT;
ALTER TABLE sandboxes ADD COLUMN IF NOT EXISTS owner_id TEXT;
ALTER TABLE setup_codes ADD COLUMN IF NOT EXISTS user_id TEXT;
ALTER TABLE device_grants ADD COLUMN IF NOT EXISTS approved_by TEXT;
ALTER TABLE app_devices ADD COLUMN IF NOT EXISTS user_id TEXT;
"#;

const MAX_USERS: i64 = 200;
const MAX_SCOPE_ENTRIES: usize = 1000;

/// Some or all clients (or sandboxes). Stored and sent as `"all"` or a list of ids.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    All,
    Only(Vec<String>),
}

impl Default for Scope {
    fn default() -> Self {
        Scope::Only(Vec::new())
    }
}

impl Scope {
    fn contains(&self, id: &str) -> bool {
        match self {
            Scope::All => true,
            Scope::Only(ids) => ids.iter().any(|i| i == id),
        }
    }
}

impl Serialize for Scope {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Scope::All => s.serialize_str("all"),
            Scope::Only(ids) => ids.serialize(s),
        }
    }
}

impl<'de> Deserialize<'de> for Scope {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Repr {
            Word(String),
            List(Vec<String>),
        }
        match Repr::deserialize(d)? {
            Repr::Word(word) if word == "all" => Ok(Scope::All),
            Repr::Word(_) => Err(serde::de::Error::custom(
                "expected \"all\" or a list of ids",
            )),
            Repr::List(mut ids) => {
                if ids.len() > MAX_SCOPE_ENTRIES
                    || ids.iter().any(|id| id.is_empty() || id.len() > 64)
                {
                    return Err(serde::de::Error::custom("invalid id list"));
                }
                ids.sort();
                ids.dedup();
                Ok(Scope::Only(ids))
            }
        }
    }
}

/// What an admin granted a member. Admins ignore it.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Permissions {
    pub clients: Scope,
    pub sandboxes: Scope,
    /// Create sandboxes (the creator then manages them).
    pub sandbox_create: bool,
    /// Make setup codes and allow computers on the sign-in page.
    pub connect: bool,
    /// Settings sync: shared config, skills, logins and pushes to reachable clients.
    pub settings: bool,
    /// Pair OpenCode apps; the apps see the member's clients only.
    pub apps: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Admin,
    Member,
}

impl Role {
    fn as_str(self) -> &'static str {
        match self {
            Role::Admin => "admin",
            Role::Member => "member",
        }
    }
    fn parse(value: &str) -> Role {
        if value == "admin" {
            Role::Admin
        } else {
            Role::Member
        }
    }
}

#[derive(Clone, Debug)]
pub struct User {
    pub id: String,
    pub email: String,
    pub role: Role,
    pub permissions: Permissions,
}

/// One user's reach, resolved against the current clients and sandboxes.
#[derive(Clone, Debug)]
pub struct Access {
    pub user: User,
    /// `None`: every client.
    clients: Option<HashSet<String>>,
    /// `None`: every sandbox.
    sandboxes: Option<HashSet<String>>,
}

pub fn forbidden() -> ApiError {
    ApiError::new(
        StatusCode::FORBIDDEN,
        "Your account does not have access to this",
    )
}

impl Access {
    /// Full access, for code paths and tests that act as the manager itself.
    pub fn full() -> Access {
        Access {
            user: User {
                id: String::new(),
                email: String::new(),
                role: Role::Admin,
                permissions: Permissions::default(),
            },
            clients: None,
            sandboxes: None,
        }
    }
    pub fn admin(&self) -> bool {
        self.user.role == Role::Admin
    }
    pub fn require_admin(&self) -> Result<()> {
        self.require(self.admin())
    }
    pub fn require(&self, allowed: bool) -> Result<()> {
        if allowed {
            Ok(())
        } else {
            Err(forbidden())
        }
    }
    /// The user id that owns what this user brings in; `None` for admins.
    pub fn owner(&self) -> Option<&str> {
        (!self.admin()).then_some(self.user.id.as_str())
    }
    pub fn settings(&self) -> bool {
        self.admin() || self.user.permissions.settings
    }
    pub fn require_settings(&self) -> Result<()> {
        self.require(self.settings())
    }
    pub fn connect(&self) -> bool {
        self.admin() || self.user.permissions.connect
    }
    pub fn apps(&self) -> bool {
        self.admin() || self.user.permissions.apps
    }
    pub fn sandbox_create(&self) -> bool {
        self.admin() || self.user.permissions.sandbox_create
    }
    pub fn all_clients(&self) -> bool {
        self.clients.is_none()
    }
    pub fn client(&self, id: &str) -> bool {
        self.clients.as_ref().is_none_or(|set| set.contains(id))
    }
    pub fn sandbox(&self, id: &str) -> bool {
        self.sandboxes.as_ref().is_none_or(|set| set.contains(id))
    }
    /// Clients this user may see; `None` for all.
    pub fn client_set(&self) -> Option<HashSet<String>> {
        self.clients.clone()
    }
    pub fn require_client(&self, id: &str) -> Result<()> {
        self.require(self.client(id))
    }
    pub fn require_sandbox(&self, id: &str) -> Result<()> {
        self.require(self.sandbox(id))
    }
    /// For the UI: which areas to show.
    pub fn summary(&self) -> Value {
        json!({
            "id": self.user.id,
            "email": self.user.email,
            "role": self.user.role,
            "can": {
                "users": self.admin(),
                "settings": self.settings(),
                "connect": self.connect(),
                "apps": self.apps(),
                "sandbox_create": self.sandbox_create(),
                "sandbox_admin": self.admin(),
                "webhooks": self.admin(),
                "all_clients": self.all_clients(),
            },
        })
    }
}

fn user_row(row: &duckdb::Row<'_>) -> duckdb::Result<User> {
    let permissions: String = row.get(3)?;
    Ok(User {
        id: row.get(0)?,
        email: row.get(1)?,
        role: Role::parse(&row.get::<_, String>(2)?),
        permissions: serde_json::from_str(&permissions).unwrap_or_default(),
    })
}

/// The enabled user behind a live session token.
pub fn user_for_session(conn: &Connection, token_hash: &str) -> Result<Option<User>> {
    Ok(conn
        .query_row(
            "SELECT u.id, u.email, u.role, u.permissions FROM admin_sessions s
             JOIN users u ON u.id = s.user_id
             WHERE s.token_hash = ?1 AND s.expires_at > ?2 AND NOT u.disabled",
            params![token_hash, auth::now()],
            user_row,
        )
        .optional()?)
}

/// An enabled user by id.
pub fn user_by_id(conn: &Connection, id: &str) -> Result<Option<User>> {
    Ok(conn
        .query_row(
            "SELECT id, email, role, permissions FROM users WHERE id = ?1 AND NOT disabled",
            [id],
            user_row,
        )
        .optional()?)
}

/// `id` when it is an enabled member (not an admin): who owns a computer
/// enrolled with that user's setup code or approval.
pub fn member_id(conn: &Connection, id: Option<&str>) -> Result<Option<String>> {
    let Some(id) = id else { return Ok(None) };
    Ok(user_by_id(conn, id)?
        .filter(|user| user.role == Role::Member)
        .map(|user| user.id))
}

pub fn resolve(conn: &Connection, user: User) -> Result<Access> {
    if user.role == Role::Admin {
        return Ok(Access {
            user,
            clients: None,
            sandboxes: None,
        });
    }
    let p = &user.permissions;
    let mut sandboxes = HashSet::new();
    let mut sandbox_clients = Vec::new();
    {
        let mut statement = conn.prepare("SELECT id, client_id, owner_id FROM sandboxes")?;
        let rows = statement.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, Option<String>>(1)?,
                r.get::<_, Option<String>>(2)?,
            ))
        })?;
        for row in rows {
            let (id, client, owner) = row?;
            if p.sandboxes.contains(&id) || owner.as_deref() == Some(user.id.as_str()) {
                sandboxes.insert(id);
                sandbox_clients.extend(client);
            }
        }
    }
    let clients = if p.clients == Scope::All {
        None
    } else {
        let mut set: HashSet<String> = match &p.clients {
            Scope::Only(ids) => ids.iter().cloned().collect(),
            Scope::All => HashSet::new(),
        };
        let mut statement = conn.prepare("SELECT id FROM clients WHERE owner_id = ?1")?;
        for id in statement.query_map([&user.id], |r| r.get::<_, String>(0))? {
            set.insert(id?);
        }
        set.extend(sandbox_clients);
        Some(set)
    };
    let sandboxes = (p.sandboxes != Scope::All).then_some(sandboxes);
    Ok(Access {
        user,
        clients,
        sandboxes,
    })
}

/// Access for a user id (app devices, VS Code cookies). `None` when the user
/// is gone or disabled.
pub fn access_for_user(conn: &Connection, id: &str) -> Result<Option<Access>> {
    match user_by_id(conn, id)? {
        Some(user) => Ok(Some(resolve(conn, user)?)),
        None => Ok(None),
    }
}

/* ---------- accounts ---------- */

pub fn count(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT count(*) FROM users", [], |r| r.get(0))?)
}

fn email_taken(conn: &Connection, email: &str, except: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM users WHERE lower(email) = lower(?1) AND id <> ?2)",
        params![email, except],
        |r| r.get(0),
    )?)
}

/// Adds a user with an already hashed password.
pub fn insert(
    conn: &Connection,
    email: &str,
    password_hash: &str,
    role: Role,
    permissions: &Permissions,
) -> Result<String> {
    if count(conn)? >= MAX_USERS {
        return Err(ApiError::bad_request(format!("At most {MAX_USERS} users")));
    }
    if email_taken(conn, email, "")? {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "A user with this email already exists",
        ));
    }
    let id = uuid::Uuid::new_v4().to_string();
    conn.execute(
        "INSERT INTO users (id, email, password_hash, role, permissions, disabled, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, FALSE, ?6)",
        params![
            id,
            email,
            password_hash,
            role.as_str(),
            serde_json::to_string(permissions).unwrap_or_else(|_| "{}".into()),
            auth::now()
        ],
    )?;
    Ok(id)
}

/// Before users existed there was one admin row; it becomes the first admin,
/// and sessions signed in then stay signed in as that admin.
pub fn migrate(conn: &Connection) -> Result<()> {
    if count(conn)? == 0 {
        let legacy: Option<(String, String)> = conn
            .query_row(
                "SELECT email, password_hash FROM admin WHERE id = 1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if let Some((email, hash)) = legacy {
            let id = insert(conn, &email, &hash, Role::Admin, &Permissions::default())?;
            conn.execute(
                "UPDATE admin_sessions SET user_id = ?1 WHERE user_id IS NULL",
                [&id],
            )?;
        }
    }
    conn.execute("DELETE FROM admin_sessions WHERE user_id IS NULL", [])?;
    Ok(())
}

/// User id and password hash for signing in, enabled users only.
pub fn credentials(conn: &Connection, email: &str) -> Result<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT id, password_hash FROM users WHERE lower(email) = lower(?1) AND NOT disabled",
            [email],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

fn enabled_admins(conn: &Connection, except: &str) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT count(*) FROM users WHERE role = 'admin' AND NOT disabled AND id <> ?1",
        [except],
        |r| r.get(0),
    )?)
}

fn end_sessions(conn: &Connection, id: &str) -> Result<()> {
    conn.execute("DELETE FROM admin_sessions WHERE user_id = ?1", [id])?;
    Ok(())
}

/* ---------- routes ---------- */

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/users", get(list).post(create))
        .route("/api/users/{id}", patch(update).delete(remove))
        .route("/api/me/password", put(change_own_password))
}

#[derive(Serialize)]
struct UserView {
    id: String,
    email: String,
    role: Role,
    permissions: Permissions,
    disabled: bool,
    created_at: i64,
}

fn view(conn: &Connection, id: &str) -> Result<UserView> {
    conn.query_row(
        "SELECT id, email, role, permissions, disabled, created_at FROM users WHERE id = ?1",
        [id],
        |r| {
            let permissions: String = r.get(3)?;
            Ok(UserView {
                id: r.get(0)?,
                email: r.get(1)?,
                role: Role::parse(&r.get::<_, String>(2)?),
                permissions: serde_json::from_str(&permissions).unwrap_or_default(),
                disabled: r.get(4)?,
                created_at: r.get(5)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "User not found"))
}

async fn list(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Vec<UserView>>> {
    state.authorize_admin(&headers)?;
    let conn = state.db.lock()?;
    let ids: Vec<String> = conn
        .prepare("SELECT id FROM users ORDER BY created_at, email")?
        .query_map([], |r| r.get(0))?
        .collect::<std::result::Result<_, _>>()?;
    Ok(Json(
        ids.iter()
            .map(|id| view(&conn, id))
            .collect::<Result<Vec<_>>>()?,
    ))
}

#[derive(Deserialize)]
struct Create {
    email: String,
    password: String,
    role: Role,
    #[serde(default)]
    permissions: Permissions,
}

async fn hash(email: &str, password: String) -> Result<String> {
    let email = email.to_owned();
    tokio::task::spawn_blocking(move || auth::hash_password(&email, &password))
        .await
        .map_err(|_| ApiError::internal("Password hashing failed"))?
}

async fn create(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<Create>,
) -> Result<(StatusCode, Json<UserView>)> {
    state.authorize_admin(&headers)?;
    let email = body.email.trim().to_owned();
    auth::validate_admin_credentials(&email, &body.password)?;
    let password_hash = hash(&email, body.password).await?;
    let conn = state.db.lock()?;
    let id = insert(&conn, &email, &password_hash, body.role, &body.permissions)?;
    Ok((StatusCode::CREATED, Json(view(&conn, &id)?)))
}

#[derive(Deserialize)]
struct Update {
    email: Option<String>,
    password: Option<String>,
    role: Option<Role>,
    permissions: Option<Permissions>,
    disabled: Option<bool>,
}

async fn update(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Update>,
) -> Result<Json<UserView>> {
    state.authorize_admin(&headers)?;
    let current = view(&*state.db.lock()?, &id)?;
    let email = match body.email.as_deref().map(str::trim) {
        Some(email) => {
            auth::validate_admin_credentials(email, &"x".repeat(12))?;
            email.to_owned()
        }
        None => current.email.clone(),
    };
    let password_hash = match body.password {
        Some(password) => {
            auth::validate_admin_credentials(&email, &password)?;
            Some(hash(&email, password).await?)
        }
        None => None,
    };
    let role = body.role.unwrap_or(current.role);
    let disabled = body.disabled.unwrap_or(current.disabled);
    let conn = state.db.lock()?;
    if (role != Role::Admin || disabled) && enabled_admins(&conn, &id)? == 0 {
        return Err(ApiError::bad_request("Keep at least one enabled admin"));
    }
    if email_taken(&conn, &email, &id)? {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "A user with this email already exists",
        ));
    }
    let permissions = body.permissions.unwrap_or(current.permissions);
    conn.execute(
        "UPDATE users SET email = ?2, role = ?3, permissions = ?4, disabled = ?5 WHERE id = ?1",
        params![
            id,
            email,
            role.as_str(),
            serde_json::to_string(&permissions).unwrap_or_else(|_| "{}".into()),
            disabled
        ],
    )?;
    if let Some(password_hash) = password_hash {
        conn.execute(
            "UPDATE users SET password_hash = ?2 WHERE id = ?1",
            params![id, password_hash],
        )?;
        end_sessions(&conn, &id)?;
    }
    if disabled {
        end_sessions(&conn, &id)?;
    }
    let out = view(&conn, &id)?;
    drop(conn);
    if disabled {
        crate::apps::revoke_user(&state, &id)?;
    }
    state.live.access_changed();
    Ok(Json(out))
}

async fn remove(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    {
        let conn = state.db.lock()?;
        view(&conn, &id)?;
        if enabled_admins(&conn, &id)? == 0 {
            return Err(ApiError::bad_request("Keep at least one enabled admin"));
        }
        end_sessions(&conn, &id)?;
        // What they brought in stays, for the admins.
        conn.execute(
            "UPDATE clients SET owner_id = NULL WHERE owner_id = ?1",
            [&id],
        )?;
        conn.execute(
            "UPDATE sandboxes SET owner_id = NULL WHERE owner_id = ?1",
            [&id],
        )?;
        conn.execute("DELETE FROM setup_codes WHERE user_id = ?1", [&id])?;
        conn.execute("DELETE FROM users WHERE id = ?1", [&id])?;
    }
    crate::apps::revoke_user(&state, &id)?;
    state.live.access_changed();
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct OwnPassword {
    current: String,
    password: String,
}

/// Any user changes their own password; their other sessions end.
async fn change_own_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(body): Json<OwnPassword>,
) -> Result<StatusCode> {
    let access = state.access(&headers)?;
    let stored: String = state.db.lock()?.query_row(
        "SELECT password_hash FROM users WHERE id = ?1",
        [&access.user.id],
        |r| r.get(0),
    )?;
    let current = body.current;
    let matches = tokio::task::spawn_blocking(move || auth::verify_password(&current, &stored))
        .await
        .map_err(|_| ApiError::internal("Password check failed"))?;
    if !matches {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "The current password is not right",
        ));
    }
    auth::validate_admin_credentials(&access.user.email, &body.password)?;
    let password_hash = hash(&access.user.email, body.password).await?;
    let token_hash = auth::token_hash(auth::bearer(&headers)?);
    let conn = state.db.lock()?;
    conn.execute(
        "UPDATE users SET password_hash = ?2 WHERE id = ?1",
        params![access.user.id, password_hash],
    )?;
    conn.execute(
        "DELETE FROM admin_sessions WHERE user_id = ?1 AND token_hash <> ?2",
        params![access.user.id, token_hash],
    )?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_reads_all_or_a_list() {
        let all: Scope = serde_json::from_str("\"all\"").unwrap();
        assert_eq!(all, Scope::All);
        let some: Scope = serde_json::from_str("[\"b\",\"a\",\"a\"]").unwrap();
        assert_eq!(some, Scope::Only(vec!["a".into(), "b".into()]));
        assert!(serde_json::from_str::<Scope>("\"some\"").is_err());
        assert_eq!(serde_json::to_string(&Scope::All).unwrap(), "\"all\"");
        let missing: Permissions = serde_json::from_str("{}").unwrap();
        assert_eq!(missing.clients, Scope::Only(vec![]));
        assert!(!missing.settings);
    }
}
