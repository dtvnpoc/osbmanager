use crate::{
    auth,
    docker::{Attach, CodeTarget, Engine, RuntimeState, SandboxSpec, StorageAction},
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
use std::collections::HashMap;

const CONTAINER_HOME: &str = "/root";

/// Reattach after the manager is replaced. Worker containers and their
/// individual bridges outlive the Compose service.
pub async fn reconnect(state: &AppState) -> Result<()> {
    let rows = stored_sandboxes(state)?;
    let engine = engine().await?;
    for row in rows.iter().filter(|r| r.host_root.is_some()) {
        row.check_root(state)?;
        let client = row.client()?;
        // Workers made before the internal link join it here, so they keep
        // reaching the manager once it leaves their egress bridge.
        let worker = engine
            .managed_id(&row.container_name, &row.id, client)
            .await
            .unwrap_or(None);
        if let Err(e) = attach(state, &engine, &row.id, client, worker.as_deref()).await {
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

/// After its client is revoked, a sandbox's container is stopped: its OpenCode
/// and VS Code would otherwise keep running with a dead token. The workspace
/// stays; Update gives the sandbox a new client.
pub(crate) async fn stop_revoked(state: &AppState, client: &str) -> Result<()> {
    let row = {
        let conn = state.db.lock()?;
        conn.query_row(
            "SELECT id, name, client_id, container_name, host_root, coalesce(vscode_sync, TRUE), coalesce(docker, FALSE)
             FROM sandboxes WHERE client_id = ?1",
            [client],
            stored_row,
        )
        .optional()?
    };
    let Some(row) = row else { return Ok(()) };
    crate::code::forget(&row.id);
    let engine = engine().await?;
    let _guard = state.sandbox_lock.lock().await;
    if let Some(container) = engine
        .managed_id(&row.container_name, &row.id, client)
        .await?
    {
        engine.stop(&container).await?;
    }
    Ok(())
}

/// Whether a client belongs to a sandbox.
pub(crate) fn owns_client(state: &AppState, id: &str) -> Result<bool> {
    let conn = state.db.lock()?;
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sandboxes WHERE client_id=?1)",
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
    /// Why creating or updating failed, for `status: "failed"`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The container has VS Code (see `code.rs`).
    pub code: bool,
    /// Its VS Code takes part in the shared settings sync.
    pub vscode_sync: bool,
    /// Docker-in-Docker: privileged, with its own Docker (docs/protocol.md).
    pub docker: bool,
}

/// A sandbox being created or recreated in the background, or one whose
/// creation or update failed. Either can take minutes (pulling the worker
/// image), far longer than a browser request should wait, so the API answers
/// at once and the list reports progress.
#[derive(Clone)]
pub(crate) struct Pending {
    id: String,
    name: String,
    error: Option<String>,
    /// The member creating it, so they see it before its row exists.
    owner: Option<String>,
}

fn pending_list(state: &AppState) -> Result<std::sync::MutexGuard<'_, Vec<Pending>>> {
    state
        .sandbox_pending
        .lock()
        .map_err(|_| ApiError::internal("Sandbox state lock poisoned"))
}

/// Pending entries not yet stored as sandboxes, as `creating` or `failed`.
#[cfg(test)]
fn pending_summaries(state: &AppState, stored: &[StoredSandbox]) -> Result<Vec<SandboxSummary>> {
    pending_summaries_for(state, stored, &crate::users::Access::full())
}

fn pending_summaries_for(
    state: &AppState,
    stored: &[StoredSandbox],
    access: &crate::users::Access,
) -> Result<Vec<SandboxSummary>> {
    Ok(pending_list(state)?
        .iter()
        .filter(|p| !stored.iter().any(|row| row.id == p.id))
        .filter(|p| access.sandbox(&p.id) || p.owner.as_deref() == Some(access.user.id.as_str()))
        .map(|p| SandboxSummary {
            path: format!("{}/{}", state.config.sandbox_root, p.id),
            id: p.id.clone(),
            name: p.name.clone(),
            client_id: None,
            status: if p.error.is_some() {
                "failed"
            } else {
                "creating"
            }
            .into(),
            error: p.error.clone(),
            code: false,
            vscode_sync: true,
            docker: false,
        })
        .collect())
}

fn finish_pending(state: &AppState, id: &str, error: Option<ApiError>) {
    let Ok(mut pending) = pending_list(state) else {
        return;
    };
    match error {
        None => pending.retain(|p| p.id != id),
        Some(error) => {
            eprintln!(
                "Sandbox {id} could not be created or updated: {}",
                error.message()
            );
            if let Some(entry) = pending.iter_mut().find(|p| p.id == id) {
                entry.error = Some(error.message().to_owned());
            }
        }
    }
}

/// Removes a failed creation from the list. One still in progress stays.
fn dismiss_pending(state: &AppState, id: &str) -> Result<bool> {
    let mut pending = pending_list(state)?;
    let Some(index) = pending.iter().position(|p| p.id == id) else {
        return Ok(false);
    };
    if pending[index].error.is_none() {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "Sandbox is still being created",
        ));
    }
    pending.remove(index);
    Ok(true)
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
        .route("/api/sandboxes/{id}/recreate", post(recreate_sandbox))
        .route(
            "/api/sandboxes/{id}/vscode-sync",
            axum::routing::put(set_vscode_sync),
        )
        .route("/api/sandboxes/{id}/docker", axum::routing::put(set_docker))
}

#[derive(Deserialize)]
struct DockerMode {
    enabled: bool,
}

/// `PUT /api/sandboxes/{id}/docker` `{ enabled }`: Docker-in-Docker for one
/// sandbox. The container is recreated (like Update) as privileged with its
/// own `/var/lib/docker` volume, or back to the default. Answers like
/// `recreate`. The host's Docker socket is never mounted either way; turning
/// it off keeps the volume until the sandbox is deleted.
async fn set_docker(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(request): Json<DockerMode>,
) -> Result<(StatusCode, Json<SandboxSummary>)> {
    state.authorize_admin(&headers)?;
    let id = validate_id(&id)?.to_owned();
    {
        let busy = pending_list(&state)?
            .iter()
            .any(|p| p.id == id && p.error.is_none());
        if busy {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Sandbox is already being updated",
            ));
        }
    }
    let changed = state.db.lock()?.execute(
        "UPDATE sandboxes SET docker = ?2 WHERE id = ?1",
        params![id, request.enabled],
    )?;
    if changed == 0 {
        return Err(ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"));
    }
    recreate_sandbox(State(state), headers, Path(id)).await
}

#[derive(Deserialize)]
struct VscodeSync {
    enabled: bool,
}

/// `PUT /api/sandboxes/{id}/vscode-sync` `{ enabled }`: whether this
/// sandbox's VS Code follows the shared profile. Its extension notices
/// within 30 s; turning it back on applies the current profile.
async fn set_vscode_sync(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(request): Json<VscodeSync>,
) -> Result<StatusCode> {
    let id = validate_id(&id)?;
    state.access(&headers)?.require_sandbox(id)?;
    crate::vscode_profile::set_sandbox_sync(&state, id, request.enabled)?;
    state
        .live
        .vscode_profile_changed(crate::vscode_profile::load(&state)?.revision);
    Ok(StatusCode::NO_CONTENT)
}

async fn list_sandboxes(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<Vec<SandboxSummary>>> {
    let access = state.access(&headers)?;
    let runtime = runtime_states().await;

    let mut rows = stored_sandboxes(&state)?;
    rows.retain(|row| access.sandbox(&row.id));
    let mut sandboxes = pending_summaries_for(&state, &rows, &access)?;
    // The row is stored just before its container exists; until creation
    // finishes, report it as creating rather than missing. A failed update
    // keeps its row and reports the error.
    let pending = pending_list(&state)?.clone();
    sandboxes.extend(rows.into_iter().map(|row| {
        let job = pending.iter().find(|p| p.id == row.id);
        let current = runtime.as_ref().and_then(|states| states.get(&row.id));
        let status = match (job, &runtime) {
            (Some(Pending { error: None, .. }), _) => "creating".to_owned(),
            (Some(Pending { error: Some(_), .. }), _) => "failed".to_owned(),
            (None, None) => "unavailable".to_owned(),
            (None, Some(_)) => current
                .map(|s| s.state.clone())
                .unwrap_or_else(|| "missing".to_owned()),
        };
        SandboxSummary {
            path: row.path(),
            id: row.id,
            name: row.name,
            client_id: row.client_id,
            status,
            error: job.and_then(|p| p.error.clone()),
            code: current.is_some_and(|s| s.code),
            vscode_sync: row.vscode_sync,
            docker: row.docker,
        }
    }));
    Ok(Json(sandboxes))
}

/// How long the list waits for the engine before answering with what it saw last.
const STATES_WAIT: std::time::Duration = std::time::Duration::from_secs(3);

/// Container states for the list. An engine busy creating or removing a
/// sandbox (pulling an image, deleting a large layer) can take a minute to
/// list containers; the UI polls every few seconds, so waiting each time
/// piled up requests until the page stopped answering. After `STATES_WAIT`
/// the last answer is used, and the slow call finishes in the background to
/// refresh it.
async fn runtime_states() -> Option<HashMap<String, RuntimeState>> {
    type Last = std::sync::Mutex<Option<HashMap<String, RuntimeState>>>;
    static LAST: std::sync::OnceLock<Last> = std::sync::OnceLock::new();
    static RUNNING: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    let last = LAST.get_or_init(Default::default);
    let cached = || last.lock().ok().and_then(|l| l.clone());

    // One engine call at a time; later polls get the last answer meanwhile.
    let Ok(guard) = RUNNING.get_or_init(Default::default).try_lock() else {
        return cached();
    };
    let call = tokio::spawn(async move {
        let _guard = guard;
        let states = engine().await.ok()?.sandbox_states().await.ok();
        if let Ok(mut l) = last.lock() {
            l.clone_from(&states);
        }
        states
    });
    match tokio::time::timeout(STATES_WAIT, call).await {
        Ok(Ok(states)) => states,
        _ => cached(),
    }
}

/// Answers `202 Accepted` with `status: "creating"` and creates the worker in
/// the background. `GET /api/sandboxes` shows it as `running` once done, or
/// as `failed` with an `error` that `DELETE` dismisses.
async fn create_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(request): Json<CreateSandbox>,
) -> Result<(StatusCode, Json<SandboxSummary>)> {
    let access = state.access(&headers)?;
    access.require(access.sandbox_create())?;
    let owner = access.owner().map(str::to_owned);
    let engine = engine().await?;
    let name = validate_name(&request.name)?;
    let id = uuid::Uuid::new_v4().to_string();
    pending_list(&state)?.push(Pending {
        id: id.clone(),
        name: name.clone(),
        error: None,
        owner: owner.clone(),
    });

    let task = (state.clone(), id.clone(), name.clone());
    tokio::spawn(async move {
        let (state, id, name) = task;
        let work = tokio::spawn({
            let (state, id) = (state.clone(), id.clone());
            async move { provision(&state, &engine, &id, &name, owner.as_deref()).await }
        });
        let error = match work.await {
            Ok(Ok(())) => None,
            Ok(Err(error)) => Some(error),
            Err(_) => Some(ApiError::internal("Sandbox creation stopped unexpectedly")),
        };
        finish_pending(&state, &id, error);
    });

    Ok((
        StatusCode::ACCEPTED,
        Json(SandboxSummary {
            path: format!("{}/{id}", state.config.sandbox_root),
            id,
            name,
            client_id: None,
            status: "creating".into(),
            error: None,
            code: false,
            vscode_sync: true,
            docker: false,
        }),
    ))
}

/// Answers `202 Accepted` and replaces the container in the background with
/// one from the newest worker image. The workspace, OpenCode data and client
/// stay; only the container and its client token are new. Older sandboxes get
/// VS Code and newer plugins this way.
async fn recreate_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<SandboxSummary>)> {
    let access = state.access(&headers)?;
    access.require_sandbox(&id)?;
    let engine = engine().await?;
    let row = find_sandbox(&state, &id)?;
    row.check_root(&state)?;
    row.client()?;
    {
        let mut pending = pending_list(&state)?;
        if pending.iter().any(|p| p.id == row.id && p.error.is_none()) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Sandbox is already being updated",
            ));
        }
        pending.retain(|p| p.id != row.id);
        pending.push(Pending {
            id: row.id.clone(),
            name: row.name.clone(),
            error: None,
            owner: None,
        });
    }
    let summary = SandboxSummary {
        path: row.path(),
        id: row.id.clone(),
        name: row.name.clone(),
        client_id: row.client_id.clone(),
        status: "creating".into(),
        error: None,
        code: false,
        vscode_sync: row.vscode_sync,
        docker: row.docker,
    };
    tokio::spawn({
        let state = state.clone();
        async move {
            let id = row.id.clone();
            let work = tokio::spawn({
                let state = state.clone();
                async move { replace_container(&state, &engine, &row).await }
            });
            let error = match work.await {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(error),
                Err(_) => Some(ApiError::internal("Sandbox update stopped unexpectedly")),
            };
            crate::code::forget(&id);
            finish_pending(&state, &id, error);
        }
    });
    Ok((StatusCode::ACCEPTED, Json(summary)))
}

async fn replace_container(state: &AppState, engine: &Engine, row: &StoredSandbox) -> Result<()> {
    let _guard = state.sandbox_lock.lock().await;
    let image = &state.config.sandbox_image;
    // A locally built image or an unreachable registry keeps the local copy.
    if let Err(error) = engine.pull_image(image).await {
        if !engine.image_exists(image).await? {
            return Err(error);
        }
        eprintln!(
            "Could not update sandbox image {image}: {}; using the local copy",
            error.message()
        );
    }
    row.check_root(state)?;
    publish(state).await?;
    // Sandboxes made before the per-sandbox service.json get one now; the
    // new container mounts it.
    engine
        .storage(
            image,
            &state.config.sandbox_root,
            StorageAction::Service(&row.id),
        )
        .await?;
    let client = row.client()?;
    // The new container joins the link itself (SandboxSpec::link).
    attach(state, engine, &row.id, client, None).await?;
    if let Some(old) = engine
        .managed_id(&row.container_name, &row.id, client)
        .await?
    {
        // Let OpenCode stop cleanly; removal kills it otherwise.
        let _ = engine.stop(&old).await;
        engine.remove(&old).await?;
    }
    // The old container's token goes with it; a revoked client comes back.
    let token = state.reissue_client(client, &format!("sandbox: {}", row.name), CONTAINER_HOME)?;
    let mut spec = sandbox_spec(state, &row.id, &row.container_name, client, &token);
    spec.docker = row.docker;
    engine.create_sandbox(&spec).await
}

/// Where VS Code listens in a sandbox, for the proxy in `code.rs`.
pub(crate) async fn code_target(state: &AppState, engine: &Engine, id: &str) -> Result<CodeTarget> {
    let row = find_sandbox(state, id)?;
    let client = row.client()?;
    let container = engine
        .managed_id(&row.container_name, &row.id, client)
        .await?
        .ok_or_else(|| ApiError::new(StatusCode::CONFLICT, "Sandbox container missing"))?;
    let network = state
        .config
        .manager_container
        .as_ref()
        .map(|_| link_name(state, &row.id));
    engine.code_target(&container, network.as_deref()).await
}

async fn provision(
    state: &AppState,
    engine: &Engine,
    id: &str,
    name: &str,
    owner: Option<&str>,
) -> Result<()> {
    let _guard = state.sandbox_lock.lock().await;
    if !engine.image_exists(&state.config.sandbox_image).await? {
        engine.pull_image(&state.config.sandbox_image).await?;
    }
    publish(state).await?;
    let root = &state.config.sandbox_root;
    let image = &state.config.sandbox_image;
    let (client_id, token) = state.provision_client(&format!("sandbox: {name}"), CONTAINER_HOME)?;
    let container = container_name(id);
    let spec = sandbox_spec(state, id, &container, &client_id, &token);
    // Persist the sandbox identity before the worker can open its socket.
    let mut created = false;
    let result: Result<()> = async {
        engine
            .storage(image, root, StorageAction::Create(id))
            .await?;
        created = true;
        attach(state, engine, id, &client_id, None).await?;
        {
            let conn = state.db.lock()?;
            conn.execute(
                "INSERT INTO sandboxes
                 (id, name, client_id, container_name, state, created_at, host_root, owner_id)
                 VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, ?7)",
                params![id, name, client_id, container, auth::now(), root, owner],
            )?;
        }
        engine.create_sandbox(&spec).await?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        let _ = state.revoke_client(&client_id);
        if created {
            let _ = detach(state, engine, id, &client_id).await;
            let _ = engine.storage(image, root, StorageAction::Remove(id)).await;
            state
                .db
                .lock()?
                .execute("DELETE FROM sandboxes WHERE id=?1", [id])?;
        }
        return Err(error);
    }
    Ok(())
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
    state.access(&headers)?.require_sandbox(&id)?;
    set_running(&state, id, matches!(action, Action::Start))
        .await
        .map(Json)
}

/// Starts or stops a sandbox (also used by automations, which have no request).
pub(crate) async fn set_running(
    state: &AppState,
    id: String,
    start: bool,
) -> Result<SandboxSummary> {
    let state = state.clone();
    let action = if start { Action::Start } else { Action::Stop };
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
            if !state.client_exists(client)? {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "This sandbox's client was revoked. Update gives it a new one and starts it",
                ));
            }
            row.check_root(&state)?;
            publish(&state).await?;
            attach(&state, &engine, &id, client, Some(&container)).await?;
            engine.start(&container).await?
        }
        Action::Stop => engine.stop(&container).await?,
    }
    let RuntimeState {
        state: status,
        code,
    } = engine
        .sandbox_states()
        .await?
        .remove(&row.id)
        .unwrap_or_else(|| RuntimeState {
            state: "missing".into(),
            code: false,
        });
    Ok(SandboxSummary {
        path: row.path(),
        id: row.id,
        name: row.name,
        client_id: row.client_id,
        status,
        error: None,
        code,
        vscode_sync: row.vscode_sync,
        docker: row.docker,
    })
}

async fn delete_sandbox(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let access = state.access(&headers)?;
    let own_pending = pending_list(&state)?
        .iter()
        .any(|p| p.id == id && p.owner.as_deref() == Some(access.user.id.as_str()));
    access.require(own_pending || access.sandbox(&id))?;
    // A failed creation left nothing behind but its list entry.
    if dismiss_pending(&state, validate_id(&id)?)? {
        return Ok(StatusCode::NO_CONTENT);
    }
    let engine = engine().await?;
    let _guard = state.sandbox_lock.lock().await;
    let row = find_sandbox(&state, &id)?;
    row.check_root(&state)?;
    let client = row.client()?;
    if let Some(container) = engine.managed_id(&row.container_name, &id, client).await? {
        engine.remove(&container).await?;
    }
    // Its own Docker's images and containers (Docker-in-Docker), if it ever had them.
    engine.remove_docker_volume(&row.id).await?;
    state.revoke_client(client)?;
    detach(&state, &engine, &id, client).await?;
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
    vscode_sync: bool,
    docker: bool,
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
        "SELECT id, name, client_id, container_name, host_root, coalesce(vscode_sync, TRUE), coalesce(docker, FALSE)
         FROM sandboxes ORDER BY created_at DESC",
    )?;
    let rows = statement.query_map([], stored_row)?;
    Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
}

fn find_sandbox(state: &AppState, id: &str) -> Result<StoredSandbox> {
    let id = validate_id(id)?;
    let conn = state.db.lock()?;
    conn.query_row(
        "SELECT id, name, client_id, container_name, host_root, coalesce(vscode_sync, TRUE), coalesce(docker, FALSE)
         FROM sandboxes WHERE id = ?1",
        [id],
        stored_row,
    )
    .optional()?
    .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Sandbox not found"))
}

fn stored_row(row: &duckdb::Row<'_>) -> duckdb::Result<StoredSandbox> {
    Ok(StoredSandbox {
        id: row.get(0)?,
        name: row.get(1)?,
        client_id: row.get(2)?,
        container_name: row.get(3)?,
        host_root: row.get(4)?,
        vscode_sync: row.get(5)?,
        docker: row.get(6)?,
    })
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

/// The worker's own bridge, with a gateway to the internet.
fn network_name(state: &AppState, id: &str) -> String {
    format!("{}-{id}", state.config.sandbox_network)
}

/// The internal bridge only the manager and this worker share.
fn link_name(state: &AppState, id: &str) -> String {
    format!("{}-{id}-link", state.config.sandbox_network)
}

/// Joins the manager (and the worker, when it exists) to the sandbox's
/// internal link. A manager running on the host has no bridge to join; its
/// workers use the default network.
async fn attach(
    state: &AppState,
    engine: &Engine,
    id: &str,
    client: &str,
    worker: Option<&str>,
) -> Result<()> {
    match &state.config.manager_container {
        Some(manager) => {
            engine
                .attach(Attach {
                    manager,
                    egress: &network_name(state, id),
                    link: &link_name(state, id),
                    worker,
                    sandbox: id,
                    client,
                })
                .await
        }
        None => Ok(()),
    }
}

/// Removes both of a sandbox's bridges; its worker is gone.
async fn detach(state: &AppState, engine: &Engine, id: &str, client: &str) -> Result<()> {
    engine.detach(&link_name(state, id), id, client).await?;
    engine.detach(&network_name(state, id), id, client).await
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
    // VS Code listens on the sandbox's bridge; only the manager knows the token.
    env.extend([
        format!("{}={}", crate::docker::CODE_TOKEN_ENV, auth::random_token()),
        format!("OSB_CODE_PORT={}", crate::docker::CODE_PORT),
        format!("OSB_CODE_BASE={}", crate::code::base_path(id)),
    ]);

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
        link: state
            .config
            .manager_container
            .as_ref()
            .map(|_| link_name(state, id)),
        docker: false,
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
        // The manager joins only the internal link, never the worker's egress bridge.
        assert_eq!(a.network.as_deref(), Some("osb-sandboxes-a"));
        assert_eq!(a.link.as_deref(), Some("osb-sandboxes-a-link"));
        assert_ne!(a.link, b.link);
        assert_eq!(a.root, b.root);
        assert_eq!(a.root, "/srv/osb");
        assert!(a
            .env
            .iter()
            .any(|s| s == "OSB_MANAGER_URL=http://osb-manager:8080"));
        assert!(a.env.iter().any(|s| s == "OSB_TRUST_INTERNAL_HTTP=1"));
        assert!(a.env.iter().any(|s| s == "OSB_CODE_BASE=/sandbox/a/code"));
        let token = |spec: &SandboxSpec| {
            spec.env
                .iter()
                .find_map(|s| s.strip_prefix("OSB_CODE_TOKEN="))
                .unwrap()
                .to_owned()
        };
        assert_eq!(token(&a).len(), 64);
        assert_ne!(token(&a), token(&b));
        assert!(!a
            .env
            .iter()
            .any(|s| s.contains("public.example.org") || s.contains("token-b")));
        assert!(a.extra_hosts.is_empty());
    }

    #[test]
    fn a_revoked_sandbox_client_stays_revoked_until_update() {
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
        let (client, old) = state
            .provision_client("sandbox: one", CONTAINER_HOME)
            .unwrap();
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
        let bearer = |token: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(
                axum::http::header::AUTHORIZATION,
                format!("Bearer {token}").parse().unwrap(),
            );
            headers
        };

        state.revoke_client(&client).unwrap();
        assert!(!state.client_exists(&client).unwrap());
        assert!(
            state.client_for(&bearer(&old)).is_err(),
            "old token is dead"
        );
        assert!(
            state.list_clients().unwrap().is_empty(),
            "gone from the list"
        );
        // The sandbox row keeps the id its Docker labels name.
        assert!(owns_client(&state, &client).unwrap());

        // Update: same id, new token; the revoked token stays dead.
        let fresh = state
            .reissue_client(&client, "sandbox: one", CONTAINER_HOME)
            .unwrap();
        assert!(state.client_exists(&client).unwrap());
        assert_eq!(state.client_for(&bearer(&fresh)).unwrap().0, client);
        assert!(state.client_for(&bearer(&old)).is_err());
        // An existing client just gets a new token.
        let again = state
            .reissue_client(&client, "sandbox: one", CONTAINER_HOME)
            .unwrap();
        assert!(state.client_for(&bearer(&fresh)).is_err());
        assert_eq!(state.client_for(&bearer(&again)).unwrap().0, client);
        assert_eq!(state.list_clients().unwrap().len(), 1);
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
    fn background_creation_is_listed_until_done_and_failures_can_be_dismissed() {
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
        let ok = "2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10";
        let bad = "3f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10";
        for (id, name) in [(ok, "ok"), (bad, "bad")] {
            pending_list(&state).unwrap().push(Pending {
                id: id.into(),
                name: name.into(),
                error: None,
                owner: None,
            });
        }
        let listed = pending_summaries(&state, &[]).unwrap();
        assert_eq!(listed.len(), 2);
        assert!(listed
            .iter()
            .all(|s| s.status == "creating" && s.error.is_none()));
        assert_eq!(listed[0].path, format!("/srv/osb/{ok}"));
        // Still creating: cannot be dismissed.
        assert_eq!(
            dismiss_pending(&state, bad).unwrap_err().status(),
            StatusCode::CONFLICT
        );

        finish_pending(&state, ok, None);
        finish_pending(
            &state,
            bad,
            Some(ApiError::unavailable("Image pull failed")),
        );
        let listed = pending_summaries(&state, &[]).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, bad);
        assert_eq!(listed[0].status, "failed");
        assert_eq!(listed[0].error.as_deref(), Some("Image pull failed"));
        let json = serde_json::to_value(&listed[0]).unwrap();
        assert_eq!(json["error"], "Image pull failed");

        // A stored row with the same id hides the pending entry.
        let stored = StoredSandbox {
            id: bad.into(),
            name: "bad".into(),
            client_id: None,
            container_name: container_name(bad),
            host_root: Some("/srv/osb".into()),
            vscode_sync: true,
            docker: false,
        };
        assert!(pending_summaries(&state, &[stored]).unwrap().is_empty());

        assert!(dismiss_pending(&state, bad).unwrap());
        assert!(!dismiss_pending(&state, bad).unwrap());
        assert!(pending_summaries(&state, &[]).unwrap().is_empty());
    }

    #[test]
    fn sandbox_names_are_restricted() {
        assert_eq!(validate_name(" api worker ").unwrap(), "api worker");
        assert!(validate_name("../x").is_err());
        assert!(validate_name("").is_err());
    }
}
