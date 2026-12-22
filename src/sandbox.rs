use crate::{
    auth,
    docker::{Engine, SandboxSpec},
    state::AppState,
    ApiError, Result,
};
use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use duckdb::{params, OptionalExt};
use serde::{Deserialize, Serialize};
use std::path::{Path as FsPath, PathBuf};

const MARKER_FILE: &str = ".osb-sandbox";
const CONTAINER_HOME: &str = "/home/node";

#[derive(Debug, Serialize)]
pub struct SandboxSummary {
    pub id: String,
    pub name: String,
    pub status: String,
    pub client_id: Option<String>,
    pub path: String,
}

#[derive(Deserialize)]
struct CreateSandbox {
    name: String,
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sandboxes", get(list_sandboxes).post(create_sandbox))
        .route("/api/sandboxes/{id}", axum::routing::delete(delete_sandbox))
        .route("/api/sandboxes/{id}/start", post(start_sandbox))
        .route("/api/sandboxes/{id}/stop", post(stop_sandbox))
}

async fn list_sandboxes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<SandboxSummary>>> {
    state.authorize_admin(&headers)?;
    let runtime = match engine(&state).await {
        Ok(engine) => engine.sandbox_states().await.ok(),
        Err(_) => None,
    };

    let rows = stored_sandboxes(&state)?;
    let sandboxes = rows
        .into_iter()
        .map(|row| {
            let status = match &runtime {
                None => "unavailable".to_owned(),
                Some(states) => states
                    .get(&row.id)
                    .cloned()
                    .unwrap_or_else(|| "missing".to_owned()),
            };
            SandboxSummary {
                path: sandbox_dir(&state, &row.id).display().to_string(),
                id: row.id,
                name: row.name,
                client_id: row.client_id,
                status,
            }
        })
        .collect();
    Ok(Json(sandboxes))
}

async fn create_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<CreateSandbox>,
) -> Result<Json<SandboxSummary>> {
    state.authorize_admin(&headers)?;
    let engine = engine(&state).await?;
    let name = validate_name(&request.name)?;
    let _guard = state.sandbox_lock.lock().await;

    let id = uuid::Uuid::new_v4().to_string();
    let dir = sandbox_dir(&state, &id);
    create_sandbox_dirs(&dir, &id).await?;

    let (client_id, token) = match state.provision_client(&format!("sandbox: {name}"), "/workspace")
    {
        Ok(client) => client,
        Err(error) => {
            let _ = remove_sandbox_dir(&state, &id).await;
            return Err(error);
        }
    };

    let container = container_name(&id);
    let spec = sandbox_spec(&state, &id, &container, &client_id, &token, &dir);

    if let Err(error) = engine.create_sandbox(&spec).await {
        let _ = engine.remove(&container).await;
        let _ = state.revoke_client(&client_id);
        let _ = remove_sandbox_dir(&state, &id).await;
        return Err(error);
    }

    {
        let conn = state.db.lock()?;
        conn.execute(
            "INSERT INTO sandboxes (id, name, client_id, container_name, state, created_at)
             VALUES (?1, ?2, ?3, ?4, 'active', ?5)",
            params![id, name, client_id, container, auth::now()],
        )?;
    }

    Ok(Json(SandboxSummary {
        path: dir.display().to_string(),
        id,
        name,
        client_id: Some(client_id),
        status: "running".into(),
    }))
}

async fn start_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SandboxSummary>> {
    change_state(state, headers, id, Action::Start).await
}

async fn stop_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<SandboxSummary>> {
    change_state(state, headers, id, Action::Stop).await
}

enum Action {
    Start,
    Stop,
}

async fn change_state(
    state: AppState,
    headers: HeaderMap,
    id: String,
    action: Action,
) -> Result<Json<SandboxSummary>> {
    state.authorize_admin(&headers)?;
    let engine = engine(&state).await?;
    let row = find_sandbox(&state, &id)?;
    let _guard = state.sandbox_lock.lock().await;
    match action {
        Action::Start => engine.start(&row.container_name).await?,
        Action::Stop => engine.stop(&row.container_name).await?,
    }
    let status = engine
        .sandbox_states()
        .await?
        .get(&row.id)
        .cloned()
        .unwrap_or_else(|| "missing".into());
    Ok(Json(SandboxSummary {
        path: sandbox_dir(&state, &row.id).display().to_string(),
        id: row.id,
        name: row.name,
        client_id: row.client_id,
        status,
    }))
}

async fn delete_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    state.authorize_admin(&headers)?;
    let engine = engine(&state).await?;
    let row = find_sandbox(&state, &id)?;
    let _guard = state.sandbox_lock.lock().await;

    engine.remove(&row.container_name).await?;
    if let Some(client_id) = &row.client_id {
        state.revoke_client(client_id)?;
    }
    remove_sandbox_dir(&state, &row.id).await?;

    let conn = state.db.lock()?;
    conn.execute("DELETE FROM sandboxes WHERE id = ?1", [&row.id])?;
    Ok(StatusCode::NO_CONTENT)
}

struct StoredSandbox {
    id: String,
    name: String,
    client_id: Option<String>,
    container_name: String,
}

fn stored_sandboxes(state: &AppState) -> Result<Vec<StoredSandbox>> {
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT id, name, client_id, container_name FROM sandboxes ORDER BY created_at DESC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(StoredSandbox {
            id: row.get(0)?,
            name: row.get(1)?,
            client_id: row.get(2)?,
            container_name: row.get(3)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

fn find_sandbox(state: &AppState, id: &str) -> Result<StoredSandbox> {
    let id = validate_id(id)?;
    let conn = state.db.lock()?;
    conn.query_row(
        "SELECT id, name, client_id, container_name FROM sandboxes WHERE id = ?1",
        [id],
        |row| {
            Ok(StoredSandbox {
                id: row.get(0)?,
                name: row.get(1)?,
                client_id: row.get(2)?,
                container_name: row.get(3)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"))
}

async fn engine(state: &AppState) -> Result<Engine> {
    if !state.config.docker_enabled {
        return Err(ApiError::unavailable(
            "Docker sandboxes are disabled; set OSB_DOCKER_ENABLED=1",
        ));
    }
    Engine::connect().await
}

fn validate_name(name: &str) -> Result<String> {
    let name = name.trim();
    let valid = !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b" -_.".contains(&byte));
    if valid {
        Ok(name.to_owned())
    } else {
        Err(ApiError::bad_request(
            "Name must be 1-64 letters, digits, spaces, dots, dashes or underscores",
        ))
    }
}

fn validate_id(id: &str) -> Result<&str> {
    uuid::Uuid::parse_str(id)
        .ok()
        .filter(|uuid| uuid.hyphenated().to_string() == id)
        .map(|_| id)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"))
}

fn container_name(id: &str) -> String {
    format!("osb-sandbox-{id}")
}

fn sandbox_dir(state: &AppState, id: &str) -> PathBuf {
    state.config.sandbox_root.join(id)
}

fn sandbox_spec(
    state: &AppState,
    id: &str,
    container: &str,
    client_id: &str,
    token: &str,
    dir: &FsPath,
) -> SandboxSpec {
    let manager_url = &state.config.sandbox_manager_url;
    let mut env = vec![
        format!("OSB_MANAGER_URL={manager_url}"),
        format!("OSB_CLIENT_TOKEN={token}"),
        "OSB_WORKSPACE=/workspace".to_owned(),
        "OSB_SYNC_CONFIG=1".to_owned(),
        "OSB_SYNC_AUTH=1".to_owned(),
    ];
    if manager_url.starts_with("http://") {
        env.push("OSB_TRUST_INTERNAL_HTTP=1".to_owned());
    }

    SandboxSpec {
        id: id.to_owned(),
        container: container.to_owned(),
        client_id: client_id.to_owned(),
        image: state.config.sandbox_image.clone(),
        directory: dir.to_path_buf(),
        home: CONTAINER_HOME.to_owned(),
        env,
        extra_hosts: state.config.sandbox_add_host.clone().into_iter().collect(),
        network: state.config.sandbox_network.clone(),
    }
}

async fn create_sandbox_dirs(dir: &FsPath, id: &str) -> Result<()> {
    let io = |_| ApiError::internal("Could not create sandbox directories");
    let parent = dir
        .parent()
        .ok_or_else(|| ApiError::internal("Invalid sandbox root"))?;
    tokio::fs::create_dir_all(parent).await.map_err(io)?;
    tokio::fs::create_dir(dir).await.map_err(io)?;
    for child in ["workspace", "config", "data"] {
        tokio::fs::create_dir(dir.join(child)).await.map_err(io)?;
    }
    tokio::fs::write(dir.join(MARKER_FILE), id)
        .await
        .map_err(io)?;

    #[cfg(unix)]
    for child in ["workspace", "config", "data"] {
        std::os::unix::fs::chown(dir.join(child), Some(1000), Some(1000)).map_err(io)?;
    }
    Ok(())
}

/// Deletes only `<root>/<uuid>` directories that carry this manager's marker.
async fn remove_sandbox_dir(state: &AppState, id: &str) -> Result<()> {
    let id = validate_id(id)?;
    let root = tokio::fs::canonicalize(&state.config.sandbox_root)
        .await
        .map_err(|_| ApiError::internal("Sandbox root is unavailable"))?;
    let dir = root.join(id);

    let metadata = match tokio::fs::symlink_metadata(&dir).await {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(ApiError::internal("Could not inspect sandbox directory")),
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(ApiError::internal(
            "Refusing to delete an unexpected sandbox path",
        ));
    }

    let canonical = tokio::fs::canonicalize(&dir)
        .await
        .map_err(|_| ApiError::internal("Could not inspect sandbox directory"))?;
    let marker = tokio::fs::read_to_string(canonical.join(MARKER_FILE))
        .await
        .unwrap_or_default();
    if canonical.parent() != Some(root.as_path()) || marker != id {
        return Err(ApiError::internal(
            "Refusing to delete an unmanaged directory",
        ));
    }

    tokio::fs::remove_dir_all(&canonical)
        .await
        .map_err(|_| ApiError::internal("Could not delete sandbox directory"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_canonical_uuid_ids_are_accepted() {
        assert!(validate_id("2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10").is_ok());
        for id in [
            "..",
            "../etc",
            "2F1D1E0A-7C9B-4A43-A7F4-0E8B8C6D5A10",
            "abc",
        ] {
            assert!(validate_id(id).is_err(), "{id}");
        }
    }

    #[test]
    fn sandbox_names_are_restricted() {
        assert_eq!(validate_name(" api worker ").unwrap(), "api worker");
        assert!(validate_name("../x").is_err());
        assert!(validate_name("").is_err());
    }
}
