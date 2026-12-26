//! Git identity and HTTPS credentials shared by every sandbox (docs/git.md).
//! The admin sets `user.name`, `user.email` and tokens per host; each
//! sandbox's git credential helper asks for them when git needs them, so a
//! token is entered once instead of in every sandbox. Tokens are sealed at
//! rest, never sent back to the browser, and only given to sandbox clients.

use crate::{auth, ApiError, AppState, Result};
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::get,
    Json, Router,
};
use duckdb::{params, OptionalExt};
use serde::{Deserialize, Serialize};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS git_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision BIGINT NOT NULL,
    sealed BLOB NOT NULL,
    updated_at BIGINT NOT NULL
);
"#;

const SEAL_LABEL: &str = "git";
const MAX_CREDENTIALS: usize = 50;
const MAX_TEXT: usize = 256;
const MAX_TOKEN: usize = 4096;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sandboxes/git", get(admin_get).put(admin_put))
        .route("/api/client/git", get(client_get))
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
struct Stored {
    name: String,
    email: String,
    credentials: Vec<Credential>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Credential {
    host: String,
    #[serde(default)]
    username: String,
    token: String,
}

/// What the admin sees: tokens are replaced by whether one is saved.
#[derive(Debug, Serialize)]
struct AdminView {
    revision: i64,
    name: String,
    email: String,
    credentials: Vec<AdminCredential>,
    updated_at: Option<i64>,
}

#[derive(Debug, Serialize)]
struct AdminCredential {
    host: String,
    username: String,
    has_token: bool,
}

#[derive(Debug, Deserialize)]
struct Update {
    name: String,
    email: String,
    credentials: Vec<CredentialUpdate>,
}

/// A missing `token` keeps the saved one for the same host and username.
#[derive(Debug, Deserialize)]
struct CredentialUpdate {
    host: String,
    #[serde(default)]
    username: String,
    #[serde(default)]
    token: Option<String>,
}

/// What a sandbox's credential helper and identity sync receive.
#[derive(Debug, Serialize)]
struct ClientView {
    revision: i64,
    name: String,
    email: String,
    credentials: Vec<Credential>,
}

/// Values go into git's line-based credential protocol and config files:
/// no control characters at all.
fn plain(value: &str) -> bool {
    !value.chars().any(char::is_control)
}

/// A host name with an optional port, as git's credential protocol names it.
fn host_ok(host: &str) -> bool {
    let (name, port) = match host.rsplit_once(':') {
        Some((name, port)) => (name, Some(port)),
        None => (host, None),
    };
    !name.is_empty()
        && host.len() <= MAX_TEXT
        && !name.starts_with(['.', '-'])
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-'))
        && port
            .is_none_or(|p| !p.is_empty() && p.len() <= 5 && p.chars().all(|c| c.is_ascii_digit()))
}

fn validate(update: Update, current: &Stored) -> Result<Stored> {
    let name = update.name.trim().to_owned();
    let email = update.email.trim().to_owned();
    if name.len() > MAX_TEXT || email.len() > MAX_TEXT || !plain(&name) || !plain(&email) {
        return Err(ApiError::bad_request(
            "Name and email must be one line of at most 256 characters",
        ));
    }
    if !email.is_empty() && !email.contains('@') {
        return Err(ApiError::bad_request("Email must contain @"));
    }
    if update.credentials.len() > MAX_CREDENTIALS {
        return Err(ApiError::bad_request("At most 50 credentials"));
    }
    let mut credentials: Vec<Credential> = Vec::new();
    for entry in update.credentials {
        let host = entry.host.trim().to_ascii_lowercase();
        let username = entry.username.trim().to_owned();
        if !host_ok(&host) {
            return Err(ApiError::bad_request(format!(
                "Invalid host: {}",
                host.chars().take(64).collect::<String>()
            )));
        }
        if username.len() > MAX_TEXT || !plain(&username) {
            return Err(ApiError::bad_request(
                "Usernames must be one line of at most 256 characters",
            ));
        }
        if credentials
            .iter()
            .any(|c| c.host == host && c.username == username)
        {
            return Err(ApiError::bad_request(format!(
                "{host} is listed twice with the same username"
            )));
        }
        let token = match entry.token.map(|t| t.trim().to_owned()) {
            Some(token) if !token.is_empty() => token,
            _ => current
                .credentials
                .iter()
                .find(|c| c.host == host && c.username == username)
                .map(|c| c.token.clone())
                .ok_or_else(|| ApiError::bad_request(format!("Enter a token for {host}")))?,
        };
        if token.len() > MAX_TOKEN || !plain(&token) {
            return Err(ApiError::bad_request(
                "Tokens must be one line of at most 4096 characters",
            ));
        }
        credentials.push(Credential {
            host,
            username,
            token,
        });
    }
    Ok(Stored {
        name,
        email,
        credentials,
    })
}

fn read(state: &AppState, conn: &duckdb::Connection) -> Result<(i64, Stored, Option<i64>)> {
    let row: Option<(i64, Vec<u8>, i64)> = conn
        .query_row(
            "SELECT revision, sealed, updated_at FROM git_profile WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((revision, sealed, updated_at)) = row else {
        return Ok((0, Stored::default(), None));
    };
    let bytes = state.sync.vault.unseal(SEAL_LABEL, &sealed)?;
    let stored = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError::internal("Stored git settings are unreadable"))?;
    Ok((revision, stored, Some(updated_at)))
}

fn admin_view(revision: i64, stored: Stored, updated_at: Option<i64>) -> AdminView {
    AdminView {
        revision,
        name: stored.name,
        email: stored.email,
        credentials: stored
            .credentials
            .into_iter()
            .map(|c| AdminCredential {
                host: c.host,
                username: c.username,
                has_token: !c.token.is_empty(),
            })
            .collect(),
        updated_at,
    }
}

fn save(state: &AppState, update: Update) -> Result<AdminView> {
    let conn = state.db.lock()?;
    let (revision, current, updated_at) = read(state, &conn)?;
    let next = validate(update, &current)?;
    if next == current && revision > 0 {
        return Ok(admin_view(revision, current, updated_at));
    }
    let bytes = serde_json::to_vec(&next)
        .map_err(|_| ApiError::internal("Could not store the git settings"))?;
    let sealed = state.sync.vault.seal(SEAL_LABEL, &bytes)?;
    let now = auth::now();
    conn.execute(
        "INSERT INTO git_profile (id, revision, sealed, updated_at) VALUES (1, ?1, ?2, ?3)
         ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, sealed = excluded.sealed,
             updated_at = excluded.updated_at",
        params![revision + 1, sealed, now],
    )?;
    Ok(admin_view(revision + 1, next, Some(now)))
}

/// Only a sandbox's own client gets the tokens; computers enrolled through
/// the device flow keep their own git setup.
fn sandbox_client(state: &AppState, headers: &HeaderMap) -> Result<()> {
    let (client_id, _) = state.client_for(headers)?;
    if crate::sandbox::owns_client(state, &client_id)? {
        Ok(())
    } else {
        Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "Only sandbox clients use the shared git settings",
        ))
    }
}

async fn admin_get(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<AdminView>> {
    state.authorize_admin(&headers)?;
    let conn = state.db.lock()?;
    let (revision, stored, updated_at) = read(&state, &conn)?;
    Ok(Json(admin_view(revision, stored, updated_at)))
}

async fn admin_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(update): Json<Update>,
) -> Result<Json<AdminView>> {
    state.authorize_admin(&headers)?;
    Ok(Json(save(&state, update)?))
}

async fn client_get(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<ClientView>> {
    sandbox_client(&state, &headers)?;
    let conn = state.db.lock()?;
    let (revision, stored, _) = read(&state, &conn)?;
    Ok(Json(ClientView {
        revision,
        name: stored.name,
        email: stored.email,
        credentials: stored.credentials,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn state() -> (tempfile::TempDir, AppState) {
        let dir = tempfile::tempdir().unwrap();
        let config = crate::state::AppConfig {
            public_url: "https://public.example.org".into(),
            sandbox_root: "/srv/osb".into(),
            sandbox_manager_url: "http://osb-manager:8080".into(),
            sandbox_image: "test-worker".into(),
            sandbox_add_host: None,
            sandbox_network: "osb-sandboxes".into(),
            manager_container: None,
        };
        let state = AppState::open(&dir.path().join("test.duckdb"), None, None, config).unwrap();
        (dir, state)
    }

    fn update(value: serde_json::Value) -> Update {
        serde_json::from_value(value).unwrap()
    }

    fn bearer(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        headers
    }

    #[test]
    fn hosts_are_plain_names_with_an_optional_port() {
        for ok in ["github.com", "gitlab.example.org:8443", "localhost"] {
            assert!(host_ok(ok), "{ok}");
        }
        for bad in [
            "",
            "https://github.com",
            "git hub.com",
            "a/b",
            ".x",
            "x:",
            "x:123456",
            "x\ny",
        ] {
            assert!(!host_ok(bad), "{bad:?}");
        }
    }

    #[test]
    fn tokens_are_sealed_kept_and_only_given_to_sandboxes() {
        let (_dir, state) = state();
        let saved = save(
            &state,
            update(json!({
                "name": " The DT ", "email": "me@example.com",
                "credentials": [{ "host": "GitHub.com", "username": "", "token": "ghp_secret" }]
            })),
        )
        .unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(saved.name, "The DT");
        assert_eq!(saved.credentials[0].host, "github.com");
        assert!(saved.credentials[0].has_token);
        // The admin view never carries the token, and it is not stored in clear.
        assert!(!serde_json::to_string(&saved)
            .unwrap()
            .contains("ghp_secret"));
        let sealed: Vec<u8> = state
            .db
            .lock()
            .unwrap()
            .query_row("SELECT sealed FROM git_profile", [], |r| r.get(0))
            .unwrap();
        assert!(!String::from_utf8_lossy(&sealed).contains("ghp_secret"));

        // Saving without a token keeps it; an unchanged save keeps the revision.
        let again = save(
            &state,
            update(json!({
                "name": "The DT", "email": "me@example.com",
                "credentials": [{ "host": "github.com" }]
            })),
        )
        .unwrap();
        assert_eq!(again.revision, 1);
        // A new host without a token is refused.
        assert!(save(
            &state,
            update(json!({ "name": "", "email": "", "credentials": [{ "host": "gitlab.com" }] })),
        )
        .is_err());
        // Line breaks could inject credential protocol lines.
        for bad in [
            json!({ "name": "a\nb", "email": "", "credentials": [] }),
            json!({ "name": "", "email": "", "credentials": [{ "host": "x.com", "token": "a\nusername=evil" }] }),
            json!({ "name": "", "email": "", "credentials": [{ "host": "x.com", "username": "u\rx", "token": "t" }] }),
            json!({ "name": "", "email": "nope", "credentials": [] }),
        ] {
            assert!(save(&state, update(bad.clone())).is_err(), "{bad}");
        }

        // A device-flow computer gets nothing; a sandbox's client gets the token.
        let (computer, computer_token) = state.provision_client("laptop", "/home/me").unwrap();
        assert_eq!(
            sandbox_client(&state, &bearer(&computer_token))
                .unwrap_err()
                .status(),
            StatusCode::FORBIDDEN
        );
        let (client, token) = state.provision_client("sandbox: one", "/root").unwrap();
        assert_ne!(client, computer);
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sandboxes (id, name, client_id, container_name, state, created_at)
                 VALUES ('s1', 'one', ?1, 'osb-sandbox-s1', 'running', 0)",
                [&client],
            )
            .unwrap();
        assert!(sandbox_client(&state, &bearer(&token)).is_ok());
        assert!(sandbox_client(&state, &bearer("wrong")).is_err());
        let conn = state.db.lock().unwrap();
        let (_, stored, _) = read(&state, &conn).unwrap();
        assert_eq!(stored.credentials[0].token, "ghp_secret");
    }
}
