use crate::{
    auth,
    db::Database,
    logins::{self, Credential, Logins},
    settings::*,
    skills,
    vault::Vault,
    ApiError, AppState, Result,
};
use axum::{
    body::Bytes,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use duckdb::{params, Connection, OptionalExt};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/sync", get(dashboard))
        .route("/api/sync/commit", post(commit))
        .route("/api/sync/blobs", post(upload))
        .route("/api/sync/blobs/{hash}", get(blob))
        .route("/api/sync/history", get(history))
        .route("/api/sync/history/{rev}", get(detail))
        .route("/api/sync/history/{rev}/restore", post(restore))
        .route("/api/sync/skills/resolve", post(resolve))
        .route("/api/sync/skills/check", post(check))
        .route("/api/sync/pull", post(pull))
        .route("/api/sync/clients/{id}/read", post(read_file))
        .route("/api/clients/{id}/sync", post(push))
}

struct Preview<T> {
    id: String,
    expires: i64,
    data: T,
}
struct Cache<T>(Mutex<VecDeque<Preview<T>>>);
impl<T> Cache<T> {
    fn new() -> Self {
        Self(Mutex::new(VecDeque::new()))
    }
    fn insert(&self, data: T, seconds: i64) -> String {
        let id = auth::random_token();
        let mut cache = self.0.lock().unwrap();
        cache.retain(|p| p.expires > auth::now());
        if cache.len() >= 32 {
            cache.pop_front();
        }
        cache.push_back(Preview {
            id: id.clone(),
            expires: auth::now() + seconds,
            data,
        });
        id
    }
    fn with<R>(&self, id: &str, read: impl FnOnce(&T) -> Result<R>) -> Result<R> {
        let cache = self.0.lock().unwrap();
        let p = cache
            .iter()
            .find(|p| p.id == id && p.expires > auth::now())
            .ok_or_else(|| ApiError::bad_request("Preview expired; try again"))?;
        read(&p.data)
    }
}

pub struct SyncStore {
    vault: Arc<Vault>,
    pulls: Cache<(String, Vec<u8>)>,
    resolved: Cache<Vec<Skill>>,
    download: tokio::sync::Semaphore,
}

fn decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T> {
    serde_json::from_slice(bytes).map_err(|_| ApiError::internal("Stored sync data is invalid"))
}
fn encode<T: Serialize>(data: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(data).map_err(|_| ApiError::internal("Invalid sync data"))
}
pub fn head_number(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(revision),0) FROM sync_revisions",
        [],
        |row| row.get(0),
    )?)
}
fn revision(conn: &Connection, n: i64) -> Result<Revision> {
    if n == 0 {
        return Ok(Revision::default());
    }
    let raw: String = conn
        .query_row(
            "SELECT detail FROM sync_revisions WHERE revision=?1",
            [n],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "Unknown revision"))?;
    decode(raw.as_bytes())
}
fn head(conn: &Connection) -> Result<Revision> {
    revision(conn, head_number(conn)?)
}

impl SyncStore {
    pub fn open(
        db: &Database,
        dir: &std::path::Path,
    ) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let store = Self {
            vault: Arc::new(Vault::open(dir)?),
            pulls: Cache::new(),
            resolved: Cache::new(),
            download: tokio::sync::Semaphore::new(1),
        };
        store.initialize(db).map_err(|e| e.message().to_owned())?;
        Ok(store)
    }

    fn initialize(&self, db: &Database) -> Result<()> {
        let mut conn = db.lock()?;
        let mut logins = self.logins(&conn)?;
        let legacy: Option<String> = conn
            .query_row("SELECT snapshot FROM settings WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()?;
        if let Some(snapshot) = legacy {
            #[derive(Deserialize)]
            struct LegacyFile {
                path: String,
                content: String,
            }
            #[derive(Deserialize)]
            struct Legacy {
                revision: i64,
                files: Vec<LegacyFile>,
                credentials: Vec<logins::Key>,
            }
            let old: Legacy = decode(snapshot.as_bytes())?;
            let mut manifest = Manifest::default();
            let matcher = manifest.profile.matcher()?;
            for f in old.files {
                if !matcher.is_match(&f.path) {
                    manifest.profile.custom.push(f.path.clone());
                }
                let mut file = self.vault.store(f.content.as_bytes())?;
                file.path = f.path;
                manifest.files.push(file);
            }
            let changes = logins::Changes {
                keys: old.credentials,
                ..Default::default()
            }
            .apply(&mut logins, "migration", &[])?;
            if !manifest.files.is_empty() || !changes.is_empty() || old.revision > 0 {
                let next = Revision {
                    revision: 1,
                    manifest,
                    message: format!("Imported from settings revision {}", old.revision),
                    source: "migration".into(),
                    created_at: Some(auth::now()),
                    logins: changes,
                    ..Default::default()
                };
                self.persist(&mut conn, &Manifest::default(), next, &logins)?;
            } else {
                conn.execute("DELETE FROM settings", [])?;
            }
        }
        let mut keep = HashSet::new();
        let mut stmt = conn.prepare("SELECT detail FROM sync_revisions")?;
        for raw in stmt.query_map([], |r| r.get::<_, String>(0))? {
            let rev: Revision = decode(raw?.as_bytes())?;
            keep.extend(rev.manifest.hashes().map(str::to_owned));
        }
        if self.vault.prune(&keep).is_err() {
            eprintln!("Could not clean up unused sync files");
        }
        Ok(())
    }

    fn logins(&self, conn: &Connection) -> Result<Logins> {
        let sealed: Option<Vec<u8>> = conn
            .query_row("SELECT sealed FROM sync_logins WHERE id=1", [], |row| {
                row.get(0)
            })
            .optional()?;
        match sealed {
            Some(bytes) => decode(&self.vault.unseal("logins", &bytes)?),
            None => Ok(Logins::new()),
        }
    }

    fn persist(
        &self,
        conn: &mut Connection,
        old: &Manifest,
        mut next: Revision,
        logins: &Logins,
    ) -> Result<(Value, Settings)> {
        next.manifest.validate()?;
        let summary = next.diff(old);
        let settings = frame(&next, logins, vec![])?;
        let sealed = self.vault.seal("logins", &encode(logins)?)?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO sync_revisions VALUES (?1,?2,?3)",
            params![next.revision, json!(next).to_string(), summary.to_string()],
        )?;
        tx.execute("INSERT OR REPLACE INTO sync_logins VALUES (1,?1)", [sealed])?;
        tx.execute(
            "DELETE FROM sync_revisions WHERE revision<=?1",
            [next.revision - 200],
        )?;
        tx.execute("DELETE FROM settings", [])?;
        tx.commit()?;
        Ok((next.dashboard(logins::list(logins)), settings))
    }
}

fn frame(rev: &Revision, logins: &Logins, force: Vec<FileStamp>) -> Result<Settings> {
    let files: Vec<_> = rev
        .manifest
        .entries()
        .map(|(path, f, skill)| {
            let mut item = json!({"path":path,"sha256":f.sha256,"size":f.size});
            if let Some(id) = skill {
                item["skill"] = json!(id);
            }
            item
        })
        .collect();
    let credentials: Vec<_> = logins.values().map(|l| &l.credential).collect();
    let settings = Settings {
        revision: rev.revision,
        frame: json!({
            "type": "settings", "revision": rev.revision,
            "files": files, "credentials": credentials,
            "patterns": rev.manifest.profile.patterns()?,
        }),
        force,
        access: rev.manifest.access.clone(),
        sources: rev
            .manifest
            .skills
            .iter()
            .map(|s| (s.id.clone(), s.repo.clone()))
            .collect(),
    };
    if encode(&settings.frame)?.len() > 2 * MIB {
        return Err(ApiError::bad_request("Settings frame exceeds 2 MiB"));
    }
    Ok(settings)
}

impl AppState {
    /// Stage only file data, never the credential list. Archive names are
    /// generated here; user paths are passed as data instead of tar paths.
    pub(crate) fn sandbox_archive(&self) -> Result<(i64, Vec<u8>)> {
        let current = {
            let conn = self.db.lock()?;
            head(&conn)?
        };
        current.manifest.validate()?;
        // Skills limited to some computers are sent to those workers
        // separately; the shared tree only has what every worker may use.
        let mut manifest = current.manifest;
        let access = manifest.access.clone();
        manifest
            .skills
            .retain(|s| access.skill_everywhere(&s.id, &s.repo));
        let mut archive = tar::Builder::new(Vec::new());
        let mut paths = vec![];
        let mut append = |name: &str, bytes: &[u8]| {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(0o600);
            header.set_cksum();
            archive
                .append_data(&mut header, name, bytes)
                .map_err(|_| ApiError::internal("Could not stage sandbox settings"))
        };
        for (path, file, _) in manifest.entries() {
            append(
                &format!("blob-{}", paths.len()),
                &self.sync.vault.read(&file.sha256)?,
            )?;
            paths.push(path);
        }
        append("paths.json", &encode(&paths)?)?;
        let bytes = archive
            .into_inner()
            .map_err(|_| ApiError::internal("Could not finish sandbox settings"))?;
        Ok((current.revision, bytes))
    }

    pub fn push_sync(&self, id: &str, force: Vec<FileStamp>, base: Option<i64>) -> Result<()> {
        let conn = self.db.lock()?;
        let current = head(&conn)?;
        if !force.is_empty() && base != Some(current.revision) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Settings changed; review the latest revision",
            ));
        }
        let settings = frame(&current, &self.sync.logins(&conn)?, force)?;
        self.bridge.sync_client(id, settings)
    }

    fn save_revision(
        &self,
        base: i64,
        edit: impl FnOnce(&Revision, &mut Logins) -> Result<Revision>,
    ) -> Result<Json<Value>> {
        let mut conn = self.db.lock()?;
        let prev = head(&conn)?;
        if base != prev.revision {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Settings changed; refresh before saving",
            ));
        }
        let mut logins = self.sync.logins(&conn)?;
        let mut next = edit(&prev, &mut logins)?;
        next.revision = base + 1;
        next.created_at = Some(auth::now());
        if next.manifest == prev.manifest
            && next.logins.is_empty()
            && !next.source.starts_with("restore:")
        {
            return Err(ApiError::bad_request("Nothing to commit"));
        }
        let (dashboard, settings) = self
            .sync
            .persist(&mut conn, &prev.manifest, next, &logins)?;
        self.bridge.publish_settings(&settings);
        drop(conn);
        let state = self.clone();
        tokio::spawn(async move {
            if let Err(e) = crate::sandbox::publish_if_needed(&state).await {
                eprintln!("Shared sandbox settings update failed: {}", e.message());
            }
        });
        Ok(Json(dashboard))
    }
}

async fn dashboard(State(state): State<AppState>, h: HeaderMap) -> Result<Json<Value>> {
    state.authorize_admin(&h)?;
    let conn = state.db.lock()?;
    Ok(Json(
        head(&conn)?.dashboard(logins::list(&state.sync.logins(&conn)?)),
    ))
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct SkillEdits {
    upsert: Vec<Install>,
    remove: Vec<String>,
}
#[derive(Deserialize)]
struct Install {
    resolve_id: String,
    id: String,
}
#[derive(Deserialize)]
struct Commit {
    base_revision: i64,
    message: String,
    profile: Profile,
    files: Vec<FileStamp>,
    pull_id: Option<String>,
    #[serde(default)]
    logins: logins::Changes,
    #[serde(default)]
    skills: SkillEdits,
    /// Replaces the access rules; omitted keeps the current ones.
    access: Option<Access>,
}

async fn commit(
    State(state): State<AppState>,
    h: HeaderMap,
    Json(edit): Json<Commit>,
) -> Result<Json<Value>> {
    state.authorize_admin(&h)?;
    let message = edit.message.trim().to_owned();
    if message.is_empty()
        || message.chars().count() > 500
        || edit.files.len() > MAX_FILES
        || edit.skills.upsert.len() > 100
    {
        return Err(ApiError::bad_request(
            "Enter a message (1–500 characters) and stay within sync limits",
        ));
    }
    let matcher = edit.profile.matcher()?;
    let mut files = vec![];
    let mut size = 0;
    for f in edit.files {
        if !is_safe_config_path(&f.path) {
            return Err(ApiError::bad_request("Unsafe file path"));
        }
        if !matcher.is_match(&f.path) {
            continue;
        }
        let bytes = state.sync.vault.read(&f.sha256)?;
        size += bytes.len();
        if size > MAX_TOTAL {
            return Err(ApiError::bad_request("Files exceed 20 MiB"));
        }
        if matches!(
            f.path.to_ascii_lowercase().as_str(),
            "opencode.json" | "opencode.jsonc" | "cli.json"
        ) {
            let config = std::str::from_utf8(&bytes)
                .ok()
                .and_then(|s| json5::from_str::<Value>(s).ok());
            if !config.is_some_and(|v| v.is_object()) {
                return Err(ApiError::bad_request("Invalid OpenCode configuration"));
            }
        }
        files.push(FileEntry {
            path: f.path,
            sha256: f.sha256,
            size: bytes.len(),
            binary: bytes.iter().take(8192).any(|v| *v == 0)
                || std::str::from_utf8(&bytes).is_err(),
        });
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    state.save_revision(edit.base_revision, |prev, logins| {
        let (source, preview): (String, Vec<Credential>) = if let Some(id) = edit.pull_id {
            state.sync.pulls.with(&id, |(source, bytes)| {
                Ok((
                    source.clone(),
                    decode(&state.sync.vault.unseal("pull", bytes)?)?,
                ))
            })?
        } else {
            ("dashboard".into(), vec![])
        };
        let mut skills = prev.manifest.skills.clone();
        skills.retain(|s| !edit.skills.remove.contains(&s.id));
        for install in edit.skills.upsert {
            let mut skill = state.sync.resolved.with(&install.resolve_id, |list| {
                list.iter()
                    .find(|s| s.id == install.id)
                    .cloned()
                    .ok_or_else(|| ApiError::bad_request("Unknown skill"))
            })?;
            if let Some(old) = skills.iter().find(|s| s.id.eq_ignore_ascii_case(&skill.id)) {
                if !old.repo.eq_ignore_ascii_case(&skill.repo) {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        format!("Skill {} is already installed from {}", skill.id, old.repo),
                    ));
                }
                if old.commit == skill.commit
                    && old.reference == skill.reference
                    && old.path == skill.path
                {
                    continue;
                }
            }
            skills.retain(|s| !s.id.eq_ignore_ascii_case(&skill.id));
            skill.updated_at = auth::now();
            skills.push(skill);
        }
        skills.sort_by(|a, b| a.id.cmp(&b.id));
        let mut access = edit.access.unwrap_or_else(|| prev.manifest.access.clone());
        access.retain_installed(&skills);
        let changes = edit.logins.apply(logins, &source, &preview)?;
        Ok(Revision {
            source,
            message,
            manifest: Manifest {
                profile: edit.profile,
                files,
                skills,
                access,
            },
            logins: changes,
            ..Default::default()
        })
    })
}

#[derive(Deserialize)]
struct Pagination {
    before: Option<i64>,
    limit: Option<i64>,
}
async fn history(
    State(state): State<AppState>,
    h: HeaderMap,
    Query(q): Query<Pagination>,
) -> Result<Json<Vec<Value>>> {
    state.authorize_admin(&h)?;
    let conn = state.db.lock()?;
    let mut stmt = conn.prepare(
        "SELECT summary FROM sync_revisions WHERE revision < ?1 ORDER BY revision DESC LIMIT ?2",
    )?;
    let mut entries = vec![];
    for row in stmt.query_map(
        params![
            q.before.unwrap_or(i64::MAX),
            q.limit.unwrap_or(50).clamp(1, 200)
        ],
        |row| row.get::<_, String>(0),
    )? {
        entries.push(decode(row?.as_bytes())?);
    }
    Ok(Json(entries))
}
async fn detail(
    State(state): State<AppState>,
    h: HeaderMap,
    Path(n): Path<i64>,
) -> Result<Json<Revision>> {
    state.authorize_admin(&h)?;
    let conn = state.db.lock()?;
    Ok(Json(revision(&conn, n)?))
}
#[derive(Deserialize)]
struct Restore {
    base_revision: i64,
}
async fn restore(
    State(state): State<AppState>,
    h: HeaderMap,
    Path(n): Path<i64>,
    Json(req): Json<Restore>,
) -> Result<Json<Value>> {
    state.authorize_admin(&h)?;
    let manifest = {
        let conn = state.db.lock()?;
        revision(&conn, n)?.manifest
    };
    state.save_revision(req.base_revision, |_, _| {
        Ok(Revision {
            manifest,
            source: format!("restore:{n}"),
            message: format!("Restore revision {n}"),
            ..Default::default()
        })
    })
}
async fn upload(
    State(state): State<AppState>,
    h: HeaderMap,
    bytes: Bytes,
) -> Result<Json<FileEntry>> {
    state.authorize_admin(&h)?;
    Ok(Json(state.sync.vault.store(&bytes)?))
}
async fn blob(
    State(state): State<AppState>,
    h: HeaderMap,
    Path(hash): Path<String>,
) -> Result<Bytes> {
    if state.authorize_admin(&h).is_err() {
        let (id, _) = state.client_for(&h)?;
        let computer = state.client_name(&id)?;
        let conn = state.db.lock()?;
        if !state.bridge.capabilities(&id).is_some_and(|c| c.sync)
            || !head(&conn)?
                .manifest
                .hashes_for(&computer)
                .any(|s| s == hash)
        {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "Unknown file"));
        }
    }
    Ok(Bytes::from(state.sync.vault.read(&hash)?))
}

#[derive(Deserialize)]
struct Resolve {
    source: String,
    #[serde(rename = "ref")]
    reference: Option<String>,
}
async fn resolve(
    State(state): State<AppState>,
    h: HeaderMap,
    Json(req): Json<Resolve>,
) -> Result<Json<Value>> {
    state.authorize_admin(&h)?;
    let _permit = state
        .sync
        .download
        .try_acquire()
        .map_err(|_| ApiError::unavailable("A skill download is in progress"))?;
    let vault = state.sync.vault.clone();
    let result = skills::resolve(&req.source, req.reference.as_deref(), move |b| {
        vault.store(b)
    })
    .await?;
    let conn = state.db.lock()?;
    let installed = head(&conn)?.manifest.skills;
    let mut list = result.errors;
    for skill in &result.skills {
        let previous = installed
            .iter()
            .find(|s| s.id == skill.id && s.repo.eq_ignore_ascii_case(&result.repo));
        list.push(json!({
            "id": skill.id, "name": skill.name, "description": skill.description,
            "path": skill.path, "files": skill.files.len(), "size": skill.size,
            "error": null, "installed": previous.is_some(),
            "update": previous.is_some_and(|s| s.commit != result.commit),
        }));
    }
    let resolve_id = state.sync.resolved.insert(result.skills, 1800);
    Ok(Json(
        json!({"resolve_id":resolve_id,"repo":result.repo,"commit":result.commit,"ref":result.reference,"skills":list}),
    ))
}

async fn check(State(state): State<AppState>, h: HeaderMap) -> Result<Json<Vec<Value>>> {
    state.authorize_admin(&h)?;
    let installed = {
        let conn = state.db.lock()?;
        head(&conn)?.manifest.skills
    };
    let mut cache = BTreeMap::new();
    let mut updates = vec![];
    for skill in installed {
        let pair = (skill.repo.clone(), skill.reference.clone());
        let result = match cache.entry(pair) {
            std::collections::btree_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::btree_map::Entry::Vacant(e) => {
                e.insert(skills::latest(&skill.repo, &skill.reference).await)
            }
        };
        let latest = result.as_ref().ok();
        updates.push(json!({
            "id": skill.id, "repo": skill.repo, "ref": skill.reference,
            "commit": skill.commit, "latest": latest,
            "update": latest.is_some_and(|s| s != &skill.commit),
            "error": result.as_ref().err().map(ApiError::message),
        }));
    }
    Ok(Json(updates))
}

#[derive(Deserialize, Default)]
struct Push {
    base_revision: Option<i64>,
    #[serde(default)]
    force: Vec<FileStamp>,
}
async fn push(
    State(state): State<AppState>,
    h: HeaderMap,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<StatusCode> {
    state.authorize_admin(&h)?;
    let Push {
        force,
        base_revision,
    } = if body.is_empty() {
        Push::default()
    } else {
        serde_json::from_slice::<Push>(&body)
            .map_err(|_| ApiError::bad_request("Expected reviewed paths and digests"))?
    };
    if !force.is_empty() {
        let machine = state
            .list_clients()?
            .into_iter()
            .find(|c| c.id == id)
            .ok_or_else(ApiError::unauthorized)?;
        if force.len() > 100
            || force.iter().any(|f| {
                !machine
                    .conflicts
                    .iter()
                    .any(|c| f.path == c.path && f.sha256 == c.sha256)
            })
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Conflict changed; review the latest copy",
            ));
        }
    }
    state.push_sync(&id, force, base_revision)?;
    Ok(StatusCode::NO_CONTENT)
}

fn invalid_client() -> ApiError {
    ApiError::bad_request("Invalid or changed client data; pull again")
}

async fn read_batch(state: &AppState, id: &str, paths: &[&str]) -> Result<Vec<FileEntry>> {
    #[derive(Deserialize)]
    struct Read {
        path: String,
        sha256: String,
        size: usize,
        base64: String,
    }
    let result = state
        .bridge
        .call(id, "sync.read".into(), json!({"paths":paths}))
        .await?;
    let data: Vec<Read> =
        serde_json::from_value(result["files"].clone()).map_err(|_| invalid_client())?;
    if data.len() > paths.len() {
        return Err(invalid_client());
    }
    let mut files = vec![];
    for item in data {
        if !paths.contains(&item.path.as_str()) || item.size > MIB {
            return Err(invalid_client());
        }
        let bytes = STANDARD.decode(item.base64).map_err(|_| invalid_client())?;
        if bytes.len() != item.size {
            return Err(invalid_client());
        }
        let mut file = state.sync.vault.store(&bytes)?;
        if file.sha256 != item.sha256 {
            return Err(invalid_client());
        }
        file.path = item.path;
        files.push(file);
    }
    Ok(files)
}

#[derive(Deserialize)]
struct ReadFile {
    path: String,
}
async fn read_file(
    State(state): State<AppState>,
    h: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ReadFile>,
) -> Result<Json<FileEntry>> {
    state.authorize_admin(&h)?;
    if !is_safe_config_path(&req.path) {
        return Err(ApiError::bad_request("Unsafe path"));
    }
    let file = read_batch(&state, &id, &[&req.path])
        .await?
        .pop()
        .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "File not found on the machine"))?;
    Ok(Json(file))
}

#[derive(Deserialize)]
struct Pull {
    client_id: String,
    profile: Option<Profile>,
    #[serde(default)]
    include_logins: bool,
    #[serde(default)]
    logins_only: bool,
}
#[derive(Deserialize, Serialize)]
struct Skipped {
    path: String,
    reason: String,
}
#[derive(Default, Deserialize)]
struct Scan {
    files: Vec<FileStamp>,
    skipped: Vec<Skipped>,
}

async fn pull(
    State(state): State<AppState>,
    h: HeaderMap,
    Json(req): Json<Pull>,
) -> Result<Json<Value>> {
    state.authorize_admin(&h)?;
    let id = &req.client_id;
    let client = state
        .list_clients()?
        .into_iter()
        .find(|c| &c.id == id && c.sync == Some(true))
        .ok_or_else(|| ApiError::unavailable("Select a connected machine with sync enabled"))?;
    let (manifest, logins) = {
        let conn = state.db.lock()?;
        (head(&conn)?.manifest, state.sync.logins(&conn)?)
    };
    let profile = req.profile.as_ref().unwrap_or(&manifest.profile);
    let matcher = profile.matcher()?;
    let mut scan = if req.logins_only {
        Scan::default()
    } else {
        let result = state
            .bridge
            .call(
                id,
                "sync.scan".into(),
                json!({"patterns":profile.patterns()?}),
            )
            .await?;
        serde_json::from_value(result).map_err(|_| invalid_client())?
    };
    scan.files.retain(|f| !manifest.owns_skill_path(&f.path));
    if scan.files.len() > MAX_FILES
        || scan.skipped.len() > 200
        || scan.files.iter().any(|f| {
            f.size > MIB
                || !digest_valid(&f.sha256)
                || !is_safe_config_path(&f.path)
                || !matcher.is_match(&f.path)
        })
        || scan.files.iter().map(|f| f.size).sum::<usize>() > MAX_TOTAL
    {
        return Err(invalid_client());
    }
    let mut files = vec![];
    // Only transfer changed data. The client can see the current manifest,
    // never whether a particular digest occurs in another revision.
    let mut missing = vec![];
    for f in &scan.files {
        if let Some(old) = manifest
            .files
            .iter()
            .find(|old| old.path == f.path && old.sha256 == f.sha256 && old.size == f.size)
        {
            let mut row = json!(old);
            row["status"] = json!("unchanged");
            files.push(row);
        } else {
            missing.push(f);
        }
    }
    let mut remaining = missing.as_slice();
    while !remaining.is_empty() {
        let mut size = 0;
        let mut paths = vec![];
        for f in remaining.iter().take(64) {
            if size + f.size > MIB {
                break;
            }
            paths.push(f.path.as_str());
            size += f.size;
        }
        let batch = read_batch(&state, id, &paths).await?;
        if batch.len() != paths.len() {
            return Err(invalid_client());
        }
        for f in &remaining[..paths.len()] {
            let actual = batch
                .iter()
                .find(|v| v.path == f.path && v.sha256 == f.sha256 && v.size == f.size)
                .ok_or_else(invalid_client)?;
            let prev = manifest.files.iter().find(|v| v.path == f.path);
            let mut row = json!(actual);
            row["status"] = json!(match prev {
                None => "added",
                Some(old) if old.sha256 == f.sha256 => "unchanged",
                _ => "modified",
            });
            files.push(row);
        }
        remaining = &remaining[paths.len()..];
    }
    if !req.logins_only {
        for old in &manifest.files {
            if matcher.is_match(&old.path)
                && !scan.files.iter().any(|f| f.path == old.path)
                && !scan.skipped.iter().any(|f| f.path == old.path)
            {
                let mut row = json!(old);
                row["status"] = json!("removed");
                files.push(row);
            }
        }
    }
    let mut credentials = Vec::<Credential>::new();
    let mut error = None;
    if req.include_logins || req.logins_only {
        match state
            .bridge
            .call(id, "sync.credentials".into(), json!({}))
            .await
        {
            Ok(mut result) => {
                credentials = serde_json::from_value(result["credentials"].take())
                    .map_err(|_| invalid_client())?;
                if credentials.len() > 128 {
                    return Err(invalid_client());
                }
                for c in &credentials {
                    c.validate()?;
                }
            }
            Err(_) => {
                error =
                    Some("Login sync unavailable. Enable --sync --sync-auth on the source machine.")
            }
        }
    }
    let preview: Vec<_> = credentials
        .iter()
        .map(|c| {
            let mut item = c.metadata();
            item["status"] = json!(match logins.get(&c.id) {
                None => "new",
                Some(l) if l.credential == *c => "unchanged",
                _ => "changed",
            });
            item
        })
        .collect();
    let sealed = state.sync.vault.seal("pull", &encode(&credentials)?)?;
    let pull_id = state
        .sync
        .pulls
        .insert((format!("pull:{}", client.name), sealed), 900);
    Ok(Json(json!({
        "pull_id": pull_id, "client_id": id, "client_name": client.name,
        "files": files, "skipped": scan.skipped,
        "logins": preview, "logins_error": error,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_keeps_secrets_out_of_history_and_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("manager.duckdb");
        let db = Database::open(&path).unwrap();
        let legacy = json!({
            "revision": 42,
            "files": [{"path":"oh-my-opencode-slim.jsonc", "content":"{}"}],
            "credentials": [{"provider":"example", "key":"fixture-secret"}]
        });
        db.lock()
            .unwrap()
            .execute("INSERT INTO settings VALUES (1, ?1)", [legacy.to_string()])
            .unwrap();
        let store = SyncStore::open(&db, dir.path()).unwrap();
        let conn = db.lock().unwrap();
        let rev = head(&conn).unwrap();
        assert_eq!(rev.revision, 1);
        assert_eq!(rev.source, "migration");
        assert_eq!(rev.manifest.profile.custom, ["oh-my-opencode-slim.jsonc"]);
        assert!(!json!(rev).to_string().contains("fixture-secret"));
        let count: i64 = conn
            .query_row("SELECT count(*) FROM settings", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 0);
        let bytes: Vec<u8> = conn
            .query_row("SELECT sealed FROM sync_logins", [], |r| r.get(0))
            .unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("fixture-secret"));
        assert!(store.vault.unseal("pull", &bytes).is_err());
        assert_eq!(
            store.vault.read(&rev.manifest.files[0].sha256).unwrap(),
            b"{}"
        );
        drop(conn);
        drop(store);
        drop(db);
        let db = Database::open(&path).unwrap();
        let store = SyncStore::open(&db, dir.path()).unwrap();
        let conn = db.lock().unwrap();
        let logins = store.logins(&conn).unwrap();
        assert_eq!(
            logins["cred_osb_example"].credential.value["key"],
            "fixture-secret"
        );
        assert_eq!(head_number(&conn).unwrap(), 1);
    }

    #[test]
    fn oauth_metadata_only_in_browser_and_no_auth_for_file_only_peers() {
        let credential:Credential=serde_json::from_value(json!({
            "id":"cred_fixture", "integrationID":"mcp_1234567890abcdef", "integrationName":"example",
            "label":"Example", "active":true, "value":{
                "type":"oauth","methodID":"oauth","refresh":"private-refresh","access":"private-access",
                "expires":1900000000000_i64,"metadata":{"client":"private-registration"}
            }
        })).unwrap();
        let mut logins = Logins::new();
        let changes = logins::Changes {
            import: vec![credential.id.clone()],
            ..Default::default()
        }
        .apply(&mut logins, "pull:fixture", &[credential])
        .unwrap();
        let rev = Revision {
            logins: changes,
            ..Default::default()
        };
        let dashboard = rev.dashboard(logins::list(&logins));
        assert_eq!(dashboard["logins"][0]["integration_name"], "example");
        let push = frame(&rev, &logins, vec![]).unwrap();
        let peer = |auth| Peer {
            computer: "laptop",
            auth,
            shared: false,
            access: true,
        };
        for view in [dashboard, json!(rev), push.websocket_frame(&peer(false))] {
            assert!(!view.to_string().contains("private-"));
        }
        assert_eq!(
            push.websocket_frame(&peer(true))["credentials"][0]["value"]["refresh"],
            "private-refresh"
        );
    }
}
