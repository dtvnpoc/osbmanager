use crate::{
    auth,
    docker::{Engine, SandboxSpec, StorageAction},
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

const CONTAINER_HOME: &str = "/root";

/// Reattach after the manager is replaced. Worker containers and their
/// individual bridges outlive the Compose service.
pub async fn reconnect(state: &AppState) -> Result<()> {
    let rows = stored_sandboxes(state)?;
    let engine = engine().await?;
    for row in rows.iter().filter(|r| r.host_root.is_some()) {
        row.check_root(state)?;
        if let Err(e) = attach(state, &engine, &row.id, row.client()?).await {
            eprintln!("Could not reattach sandbox {}: {}", row.id, e.message());
        }
    }
    publish_if_needed(state).await
}

pub(crate) fn shared_client(state: &AppState, id: &str) -> Result<bool> {
    let conn = state.db.lock()?;
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sandboxes WHERE client_id=?1 AND host_root IS NOT NULL)",
        [id],
        |r| r.get(0),
    )?)
}

pub(crate) async fn publish_if_needed(state: &AppState) -> Result<()> {
    if stored_sandboxes(state)?
        .iter()
        .any(|s| s.host_root.is_some())
    {
        publish(state).await?;
    }
    Ok(())
}

/// All workers share a single, read-only mount. Serialize changes and check
/// the head under the lock so late notifications cannot roll it back.
pub(crate) async fn publish(state: &AppState) -> Result<i64> {
    let mut published = state.sandbox_revision.lock().await;
    let current = {
        let conn = state.db.lock()?;
        crate::sync::head_number(&conn)?
    };
    if *published == Some(current) {
        return Ok(current);
    }
    for row in stored_sandboxes(state)?
        .iter()
        .filter(|r| r.host_root.is_some())
    {
        row.check_root(state)?;
    }
    let source = state.clone();
    let (revision, archive) = tokio::task::spawn_blocking(move || source.sandbox_archive())
        .await
        .map_err(|_| ApiError::internal("Could not stage settings"))??;
    engine()
        .await?
        .storage(
            &state.config.sandbox_image,
            &state.config.sandbox_root,
            StorageAction::Publish(archive),
        )
        .await?;
    *published = Some(revision);
    Ok(revision)
}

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
    let runtime = match engine().await {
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
                path: row.path(),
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
    let engine = engine().await?;
    let name = validate_name(&request.name)?;
    let _guard = state.sandbox_lock.lock().await;

    let id = uuid::Uuid::new_v4().to_string();
    if !engine.image_exists(&state.config.sandbox_image).await? {
        engine.pull_image(&state.config.sandbox_image).await?;
    }
    publish(&state).await?;
    let root = &state.config.sandbox_root;
    let image = &state.config.sandbox_image;
    let (client_id, token) = state.provision_client(&format!("sandbox: {name}"), CONTAINER_HOME)?;
    let container = container_name(&id);
    let spec = sandbox_spec(&state, &id, &container, &client_id, &token);
    // Persist the sandbox identity before the worker can open its socket.
    let mut created = false;
    let result: Result<()> = async {
        engine
            .storage(image, root, StorageAction::Create(&id))
            .await?;
        created = true;
        attach(&state, &engine, &id, &client_id).await?;
        {
            let conn = state.db.lock()?;
            conn.execute(
                "INSERT INTO sandboxes
                 (id, name, client_id, container_name, state, created_at, host_root)
                 VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6)",
                params![id, name, client_id, container, auth::now(), root],
            )?;
        }
        engine.create_sandbox(&spec).await?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        let _ = state.revoke_client(&client_id);
        if created {
            let _ = engine
                .detach(&network_name(&state, &id), &id, &client_id)
                .await;
            let _ = engine
                .storage(image, root, StorageAction::Remove(&id))
                .await;
            state
                .db
                .lock()?
                .execute("DELETE FROM sandboxes WHERE id=?1", [&id])?;
        }
        return Err(error);
    }

    Ok(Json(SandboxSummary {
        path: format!("{root}/{id}"),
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
    let engine = engine().await?;
    let _guard = state.sandbox_lock.lock().await;
    let row = find_sandbox(&state, &id)?;
    let client = row.client()?;
    let container = engine
        .managed_id(&row.container_name, &id, client)
        .await?
        .ok_or_else(|| ApiError::unavailable("Sandbox container missing"))?;
    match action {
        Action::Start => {
            row.check_root(&state)?;
            publish(&state).await?;
            attach(&state, &engine, &id, client).await?;
            engine.start(&container).await?
        }
        Action::Stop => engine.stop(&container).await?,
    }
    let status = engine
        .sandbox_states()
        .await?
        .get(&row.id)
        .cloned()
        .unwrap_or_else(|| "missing".into());
    Ok(Json(SandboxSummary {
        path: row.path(),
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
    let engine = engine().await?;
    let _guard = state.sandbox_lock.lock().await;
    let row = find_sandbox(&state, &id)?;
    row.check_root(&state)?;
    let client = row.client()?;
    if let Some(container) = engine.managed_id(&row.container_name, &id, client).await? {
        engine.remove(&container).await?;
    }
    state.revoke_client(client)?;
    engine
        .detach(&network_name(&state, &id), &id, client)
        .await?;
    engine
        .storage(
            &state.config.sandbox_image,
            &state.config.sandbox_root,
            StorageAction::Remove(&id),
        )
        .await?;

    state
        .db
        .lock()?
        .execute("DELETE FROM sandboxes WHERE id = ?1", [&row.id])?;

    if stored_sandboxes(&state)?.is_empty() {
        clear_shared_config(&state, &engine).await;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// With the last sandbox gone, only the shared config is left in the host
/// directory. Remove it so the directory is empty again; the next sandbox
/// publishes it again. A failure leaves stale files that the next publish
/// replaces, so it does not fail the delete.
async fn clear_shared_config(state: &AppState, engine: &Engine) {
    let mut published = state.sandbox_revision.lock().await;
    let cleared = engine
        .storage(
            &state.config.sandbox_image,
            &state.config.sandbox_root,
            StorageAction::Clear,
        )
        .await;
    match cleared {
        Ok(()) => *published = None,
        Err(error) => eprintln!(
            "Could not remove the shared sandbox config: {}",
            error.message()
        ),
    }
}

struct StoredSandbox {
    id: String,
    name: String,
    client_id: Option<String>,
    container_name: String,
    host_root: Option<String>,
}

impl StoredSandbox {
    fn path(&self) -> String {
        format!(
            "{}/{}",
            self.host_root.as_deref().unwrap_or("/sandbox"),
            self.id
        )
    }
    fn client(&self) -> Result<&str> {
        self.client_id
            .as_deref()
            .ok_or_else(|| ApiError::unavailable("Sandbox has no associated client"))
    }
    fn check_root(&self, state: &AppState) -> Result<()> {
        if self.host_root.as_ref() != Some(&state.config.sandbox_root) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Sandbox belongs to another storage layout. Restore its original host directory or migrate it first",
            ));
        }
        Ok(())
    }
}

fn stored_sandboxes(state: &AppState) -> Result<Vec<StoredSandbox>> {
    let conn = state.db.lock()?;
    let mut statement = conn.prepare(
        "SELECT id, name, client_id, container_name,host_root FROM sandboxes ORDER BY created_at DESC",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(StoredSandbox {
            id: row.get(0)?,
            name: row.get(1)?,
            client_id: row.get(2)?,
            container_name: row.get(3)?,
            host_root: row.get(4)?,
        })
    })?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

fn find_sandbox(state: &AppState, id: &str) -> Result<StoredSandbox> {
    let id = validate_id(id)?;
    let conn = state.db.lock()?;
    conn.query_row(
        "SELECT id, name, client_id, container_name,host_root FROM sandboxes WHERE id = ?1",
        [id],
        |row| {
            Ok(StoredSandbox {
                id: row.get(0)?,
                name: row.get(1)?,
                client_id: row.get(2)?,
                container_name: row.get(3)?,
                host_root: row.get(4)?,
            })
        },
    )
    .optional()?
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"))
}

/// Sandboxes are available whenever the Docker socket is reachable.
async fn engine() -> Result<Engine> {
    Engine::connect().await.map_err(|_| {
        ApiError::unavailable(
            "Docker is not reachable. Mount /var/run/docker.sock to use sandboxes",
        )
    })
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

pub(crate) fn validate_id(id: &str) -> Result<&str> {
    uuid::Uuid::parse_str(id)
        .ok()
        .filter(|uuid| uuid.hyphenated().to_string() == id)
        .map(|_| id)
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"))
}

fn container_name(id: &str) -> String {
    format!("osb-sandbox-{id}")
}

fn network_name(state: &AppState, id: &str) -> String {
    format!("{}-{id}", state.config.sandbox_network)
}

/// Joins the manager to the sandbox's own bridge. A manager running on the
/// host has no bridge to join; its workers use the default network.
async fn attach(state: &AppState, engine: &Engine, id: &str, client: &str) -> Result<()> {
    match &state.config.manager_container {
        Some(manager) => {
            let network = network_name(state, id);
            engine.attach(manager, &network, id, client).await
        }
        None => Ok(()),
    }
}

fn sandbox_spec(
    state: &AppState,
    id: &str,
    container: &str,
    client_id: &str,
    token: &str,
) -> SandboxSpec {
    let manager_url = &state.config.sandbox_manager_url;
    let mut env = vec![
        format!("OSB_MANAGER_URL={manager_url}"),
        format!("OSB_CLIENT_TOKEN={token}"),
        format!("OSB_WORKSPACE={CONTAINER_HOME}"),
        "OSB_SYNC_CONFIG=1".to_owned(),
        // The global config is the manager's read-only mount. Skills limited
        // to some computers go to ~/.agents/skills instead.
        "OSB_SHARED_CONFIG=1".to_owned(),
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
        root: state.config.sandbox_root.clone(),
        home: CONTAINER_HOME.to_owned(),
        env,
        extra_hosts: state.config.sandbox_add_host.clone().into_iter().collect(),
        network: state
            .config
            .manager_container
            .as_ref()
            .map(|_| network_name(state, id)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workers_use_distinct_bridges_and_the_internal_origin() {
        let dir = tempfile::tempdir().unwrap();
        let config = crate::state::AppConfig {
            public_url: "https://public.example.org".into(),
            sandbox_root: "/srv/osb".into(),
            sandbox_manager_url: "http://osb-manager:8080".into(),
            sandbox_image: "test-worker".into(),
            sandbox_add_host: None,
            sandbox_network: "osb-sandboxes".into(),
            manager_container: Some("a".repeat(64)),
        };
        let state = AppState::open(&dir.path().join("test.duckdb"), None, None, config).unwrap();
        let a = sandbox_spec(&state, "a", "worker-a", "client-a", "token-a");
        let b = sandbox_spec(&state, "b", "worker-b", "client-b", "token-b");
        assert_ne!(a.network, b.network);
        assert_eq!(a.root, b.root);
        assert_eq!(a.root, "/srv/osb");
        assert!(a
            .env
            .iter()
            .any(|s| s == "OSB_MANAGER_URL=http://osb-manager:8080"));
        assert!(a.env.iter().any(|s| s == "OSB_TRUST_INTERNAL_HTTP=1"));
        assert!(!a
            .env
            .iter()
            .any(|s| s.contains("public.example.org") || s.contains("token-b")));
        assert!(a.extra_hosts.is_empty());
    }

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
