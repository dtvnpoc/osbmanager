//! One VS Code profile (settings, keybindings, snippets, extensions; themes
//! are an extension plus `workbench.colorTheme`) shared by every sandbox's
//! VS Code (docs/vscode.md). The built-in OSB extension in each sandbox pulls
//! it and sends back what the user changed there. Each sandbox can opt out.

use crate::{auth, ApiError, AppState, Result};
use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::get,
    Json, Router,
};
use duckdb::{params, OptionalExt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

const MAX_BODY: usize = 512 * 1024;
const MAX_SETTINGS: usize = 256 * 1024;
const MAX_KEYBINDINGS: usize = 128 * 1024;
const MAX_EXTENSIONS: usize = 300;
const MAX_EXTENSION_ID: usize = 128;
const MAX_SNIPPETS: usize = 128 * 1024;
const MAX_SNIPPET_FILES: usize = 100;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/vscode/profile", get(admin_get).put(admin_put))
        .route(
            "/api/client/vscode/profile",
            get(client_get).put(client_put),
        )
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Profile {
    pub revision: i64,
    pub settings: Map<String, Value>,
    pub keybindings: Vec<Value>,
    /// User snippet files (`snippets/<name>`), file name to text.
    pub snippets: BTreeMap<String, String>,
    pub extensions: Vec<String>,
    pub updated_at: Option<i64>,
    pub updated_by: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Update {
    base_revision: i64,
    settings: Value,
    keybindings: Value,
    /// Absent from older sandbox extensions: the stored snippets stay.
    #[serde(default)]
    snippets: Option<BTreeMap<String, String>>,
    extensions: Vec<String>,
}

/// What is stored and compared; revision and authorship live in columns.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Content {
    settings: Map<String, Value>,
    keybindings: Vec<Value>,
    #[serde(default)]
    snippets: BTreeMap<String, String>,
    extensions: Vec<String>,
}

/// `name.json` or `name.code-snippets`, a plain file name.
fn snippet_name_ok(name: &str) -> bool {
    name.len() <= 128
        && (name.ends_with(".json") || name.ends_with(".code-snippets"))
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ' '))
}

fn extension_id_ok(id: &str) -> bool {
    let Some((publisher, name)) = id.split_once('.') else {
        return false;
    };
    let starts_alnum = |s: &str| s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric());
    id.len() <= MAX_EXTENSION_ID
        && starts_alnum(publisher)
        && starts_alnum(name)
        && publisher
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn validate_snippets(snippets: &BTreeMap<String, String>) -> Result<()> {
    if snippets.len() > MAX_SNIPPET_FILES {
        return Err(ApiError::bad_request("At most 100 snippet files"));
    }
    if let Some(bad) = snippets.keys().find(|name| !snippet_name_ok(name)) {
        return Err(ApiError::bad_request(format!(
            "Invalid snippet file name: {}",
            bad.chars().take(128).collect::<String>()
        )));
    }
    if snippets
        .iter()
        .map(|(k, v)| k.len() + v.len())
        .sum::<usize>()
        > MAX_SNIPPETS
    {
        return Err(ApiError::bad_request("snippets exceed 128 KiB"));
    }
    Ok(())
}

/// The update's content; `None` snippets (an older extension) are filled in
/// from the stored profile by `save`.
fn validate(update: Update) -> Result<(i64, Content, bool)> {
    let Value::Object(settings) = update.settings else {
        return Err(ApiError::bad_request("settings must be a JSON object"));
    };
    let Value::Array(keybindings) = update.keybindings else {
        return Err(ApiError::bad_request("keybindings must be a JSON array"));
    };
    if serde_json::to_vec(&settings).map_or(usize::MAX, |b| b.len()) > MAX_SETTINGS {
        return Err(ApiError::bad_request("settings exceed 256 KiB"));
    }
    if serde_json::to_vec(&keybindings).map_or(usize::MAX, |b| b.len()) > MAX_KEYBINDINGS {
        return Err(ApiError::bad_request("keybindings exceed 128 KiB"));
    }
    if update.extensions.len() > MAX_EXTENSIONS {
        return Err(ApiError::bad_request("At most 300 extensions"));
    }
    let mut extensions: Vec<String> = Vec::new();
    for id in update.extensions {
        if !extension_id_ok(&id) {
            return Err(ApiError::bad_request(format!(
                "Invalid extension id: {}",
                id.chars().take(MAX_EXTENSION_ID).collect::<String>()
            )));
        }
        if !extensions.iter().any(|seen| seen.eq_ignore_ascii_case(&id)) {
            extensions.push(id);
        }
    }
    let has_snippets = update.snippets.is_some();
    let snippets = update.snippets.unwrap_or_default();
    validate_snippets(&snippets)?;
    Ok((
        update.base_revision,
        Content {
            settings,
            keybindings,
            snippets,
            extensions,
        },
        has_snippets,
    ))
}

fn parse(body: &Bytes) -> Result<Update> {
    if body.len() > MAX_BODY {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Profile exceeds 512 KiB",
        ));
    }
    serde_json::from_slice(body).map_err(|_| {
        ApiError::bad_request(
            "Expected { base_revision, settings: object, keybindings: array, extensions: [id] }",
        )
    })
}

pub(crate) fn load(state: &AppState) -> Result<Profile> {
    let conn = state.db.lock()?;
    read(&conn)
}

fn read(conn: &duckdb::Connection) -> Result<Profile> {
    let row: Option<(i64, String, i64, String)> = conn
        .query_row(
            "SELECT revision, body, updated_at, updated_by FROM vscode_profile WHERE id = 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()?;
    let Some((revision, body, updated_at, updated_by)) = row else {
        return Ok(Profile {
            revision: 0,
            settings: Map::new(),
            keybindings: Vec::new(),
            snippets: BTreeMap::new(),
            extensions: Vec::new(),
            updated_at: None,
            updated_by: None,
        });
    };
    let content: Content = serde_json::from_str(&body)
        .map_err(|_| ApiError::internal("Stored VS Code profile is unreadable"))?;
    Ok(Profile {
        revision,
        settings: content.settings,
        keybindings: content.keybindings,
        snippets: content.snippets,
        extensions: content.extensions,
        updated_at: Some(updated_at),
        updated_by: Some(updated_by),
    })
}

/// Compare-and-set under one database lock, so two writers on the same base
/// cannot both win.
pub(crate) fn save(state: &AppState, body: &Bytes, author: &str) -> Result<Profile> {
    let (base, mut content, has_snippets) = validate(parse(body)?)?;
    let saved = {
        let conn = state.db.lock()?;
        let current = read(&conn)?;
        if base != current.revision {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "The VS Code profile changed; fetch the latest revision",
            ));
        }
        if !has_snippets {
            content.snippets = current.snippets.clone();
        }
        let unchanged = current.settings == content.settings
            && current.keybindings == content.keybindings
            && current.snippets == content.snippets
            && current.extensions == content.extensions;
        if unchanged {
            return Ok(current);
        }
        let revision = current.revision + 1;
        let now = auth::now();
        let text = serde_json::to_string(&content)
            .map_err(|_| ApiError::internal("Could not store the VS Code profile"))?;
        conn.execute(
            "INSERT INTO vscode_profile (id, revision, body, updated_at, updated_by)
             VALUES (1, ?1, ?2, ?3, ?4)
             ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, body = excluded.body,
                 updated_at = excluded.updated_at, updated_by = excluded.updated_by",
            params![revision, text, now, author],
        )?;
        Profile {
            revision,
            settings: content.settings,
            keybindings: content.keybindings,
            snippets: content.snippets,
            extensions: content.extensions,
            updated_at: Some(now),
            updated_by: Some(author.to_owned()),
        }
    };
    state.live.vscode_profile_changed(saved.revision);
    Ok(saved)
}

/// A client may use the profile only when it is a sandbox's own client and
/// sync is on for that sandbox (423 while it is off, so its VS Code waits).
fn sandbox_client(state: &AppState, headers: &HeaderMap) -> Result<String> {
    let (client_id, _) = state.client_for(headers)?;
    let enabled: Option<bool> = {
        let conn = state.db.lock()?;
        conn.query_row(
            "SELECT coalesce(vscode_sync, TRUE) FROM sandboxes WHERE client_id = ?1",
            [&client_id],
            |r| r.get(0),
        )
        .optional()?
    };
    match enabled {
        None => Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "Only sandbox clients use the shared VS Code profile",
        )),
        Some(false) => Err(ApiError::new(
            StatusCode::LOCKED,
            "VS Code settings sync is off for this sandbox",
        )),
        Some(true) => state.client_name(&client_id),
    }
}

/// Turns VS Code settings sync on or off for one sandbox.
pub(crate) fn set_sandbox_sync(state: &AppState, sandbox: &str, enabled: bool) -> Result<()> {
    let changed = state.db.lock()?.execute(
        "UPDATE sandboxes SET vscode_sync = ?2 WHERE id = ?1",
        params![sandbox, enabled],
    )?;
    if changed == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"));
    }
    Ok(())
}

async fn admin_get(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Profile>> {
    state.authorize_admin(&headers)?;
    Ok(Json(load(&state)?))
}

async fn admin_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Profile>> {
    state.authorize_admin(&headers)?;
    Ok(Json(save(&state, &body, "admin")?))
}

async fn client_get(State(state): State<AppState>, headers: HeaderMap) -> Result<Json<Profile>> {
    sandbox_client(&state, &headers)?;
    Ok(Json(load(&state)?))
}

async fn client_put(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<Profile>> {
    let name = sandbox_client(&state, &headers)?;
    Ok(Json(save(&state, &body, &name)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::header;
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

    fn body(value: Value) -> Bytes {
        Bytes::from(serde_json::to_vec(&value).unwrap())
    }

    fn bearer(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        headers
    }

    #[test]
    fn starts_empty_and_bumps_the_revision_on_change() {
        let (_dir, state) = state();
        let empty = load(&state).unwrap();
        assert_eq!(empty.revision, 0);
        assert!(empty.settings.is_empty() && empty.keybindings.is_empty());
        assert_eq!(empty.updated_by, None);

        let saved = save(
            &state,
            &body(json!({
                "base_revision": 0,
                "settings": {"editor.fontSize": 15},
                "keybindings": [{"key": "ctrl+k", "command": "x"}],
                "extensions": ["ms-python.python", "MS-Python.Python", "esbenp.prettier-vscode"],
            })),
            "admin",
        )
        .unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(
            saved.extensions,
            vec!["ms-python.python", "esbenp.prettier-vscode"],
            "deduped case-insensitively, first spelling kept"
        );
        assert_eq!(saved.updated_by.as_deref(), Some("admin"));
        assert_eq!(load(&state).unwrap(), saved);

        // Same content: no new revision.
        let again = save(
            &state,
            &body(json!({
                "base_revision": 1,
                "settings": {"editor.fontSize": 15},
                "keybindings": [{"key": "ctrl+k", "command": "x"}],
                "extensions": ["ms-python.python", "esbenp.prettier-vscode"],
            })),
            "someone",
        )
        .unwrap();
        assert_eq!(again.revision, 1);
        assert_eq!(again.updated_by.as_deref(), Some("admin"));
    }

    #[test]
    fn stale_base_is_a_conflict() {
        let (_dir, state) = state();
        let update = |base: i64, size: i64| {
            body(
                json!({"base_revision": base, "settings": {"editor.fontSize": size}, "keybindings": [], "extensions": []}),
            )
        };
        save(&state, &update(0, 12), "admin").unwrap();
        let err = save(&state, &update(0, 13), "admin").unwrap_err();
        assert_eq!(err.status(), StatusCode::CONFLICT);
        assert_eq!(load(&state).unwrap().settings["editor.fontSize"], 12);
        assert_eq!(save(&state, &update(1, 13), "admin").unwrap().revision, 2);
    }

    #[test]
    fn rejects_bad_shapes_and_sizes() {
        let (_dir, state) = state();
        let bad = |value: Value| save(&state, &body(value), "admin").unwrap_err().status();
        let ok = json!({"base_revision": 0, "settings": {}, "keybindings": [], "extensions": []});
        let with = |key: &str, value: Value| {
            let mut v = ok.clone();
            v[key] = value;
            v
        };
        assert_eq!(bad(with("settings", json!([]))), StatusCode::BAD_REQUEST);
        assert_eq!(bad(with("keybindings", json!({}))), StatusCode::BAD_REQUEST);
        assert_eq!(
            bad(with("extensions", json!(["no-dot"]))),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            bad(with("extensions", json!(["pub.name; rm -rf"]))),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            bad(with("extensions", json!([".name"]))),
            StatusCode::BAD_REQUEST
        );
        let many: Vec<String> = (0..301).map(|i| format!("p.e{i}")).collect();
        assert_eq!(
            bad(with("extensions", json!(many))),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            bad(with("settings", json!({"a": "x".repeat(MAX_SETTINGS)}))),
            StatusCode::BAD_REQUEST
        );
        let huge = Bytes::from(vec![b' '; MAX_BODY + 1]);
        assert_eq!(
            save(&state, &huge, "admin").unwrap_err().status(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        assert_eq!(bad(json!({"settings": {}})), StatusCode::BAD_REQUEST);
        assert_eq!(load(&state).unwrap().revision, 0);
        assert!(extension_id_ok("ms-vscode.cpptools"));
        assert!(extension_id_ok("redhat.vscode-yaml"));
        assert!(extension_id_ok("a.b_c.d-e"));
        assert!(!extension_id_ok("a_b.c"));
    }

    #[test]
    fn only_sandbox_clients_may_use_it() {
        let (_dir, state) = state();
        assert_eq!(
            sandbox_client(&state, &HeaderMap::new())
                .unwrap_err()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            sandbox_client(&state, &bearer("nope"))
                .unwrap_err()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        let (laptop, laptop_token) = state.provision_client("laptop", "/home").unwrap();
        assert_eq!(
            sandbox_client(&state, &bearer(&laptop_token))
                .unwrap_err()
                .status(),
            StatusCode::FORBIDDEN
        );
        let (worker, worker_token) = state.provision_client("sandbox: one", "/root").unwrap();
        state
            .db
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO sandboxes (id, name, client_id, container_name, state, created_at)
                 VALUES ('s1', 'one', ?1, 'osb-sandbox-s1', 'running', 0)",
                [&worker],
            )
            .unwrap();
        assert_eq!(
            sandbox_client(&state, &bearer(&worker_token)).unwrap(),
            "sandbox: one"
        );
        assert_ne!(laptop, worker);

        // Sync off for this sandbox: locked until it is turned back on.
        set_sandbox_sync(&state, "s1", false).unwrap();
        assert_eq!(
            sandbox_client(&state, &bearer(&worker_token))
                .unwrap_err()
                .status(),
            StatusCode::LOCKED
        );
        set_sandbox_sync(&state, "s1", true).unwrap();
        assert!(sandbox_client(&state, &bearer(&worker_token)).is_ok());
        assert_eq!(
            set_sandbox_sync(&state, "nope", true).unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    fn snippets_are_validated_and_kept_when_omitted() {
        let (_dir, state) = state();
        let saved = save(
            &state,
            &body(json!({
                "base_revision": 0,
                "settings": {},
                "keybindings": [],
                "snippets": {"rust.json": "{}", "global.code-snippets": "{\"a\":{}}"},
                "extensions": [],
            })),
            "admin",
        )
        .unwrap();
        assert_eq!(saved.snippets.len(), 2);
        // An older extension sends no snippets: they stay.
        let kept = save(
            &state,
            &body(json!({"base_revision": 1, "settings": {"x": 1}, "keybindings": [], "extensions": []})),
            "old",
        )
        .unwrap();
        assert_eq!(kept.revision, 2);
        assert_eq!(kept.snippets, saved.snippets);
        // An empty map clears them.
        let cleared = save(
            &state,
            &body(json!({"base_revision": 2, "settings": {"x": 1}, "keybindings": [], "snippets": {}, "extensions": []})),
            "admin",
        )
        .unwrap();
        assert!(cleared.snippets.is_empty());
        for name in ["../x.json", "a/b.json", ".hidden.json", "x.txt", ""] {
            let err = save(
                &state,
                &body(json!({"base_revision": 3, "settings": {}, "keybindings": [], "snippets": {name: "{}"}, "extensions": []})),
                "admin",
            )
            .unwrap_err();
            assert_eq!(err.status(), StatusCode::BAD_REQUEST, "{name}");
        }
        let big = save(
            &state,
            &body(json!({"base_revision": 3, "settings": {}, "keybindings": [], "snippets": {"a.json": "x".repeat(MAX_SNIPPETS)}, "extensions": []})),
            "admin",
        )
        .unwrap_err();
        assert_eq!(big.status(), StatusCode::BAD_REQUEST);
    }
}
