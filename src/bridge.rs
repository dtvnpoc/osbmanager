use crate::{settings::Settings, ApiError, Result};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot, watch},
    time,
};

// A page load, plugin views and a session move together easily have a few
// dozen calls in flight; 16 refused the rest at once as "Client is busy".
const MAX_PENDING_TOTAL: usize = 2048;
/// Calls one client works on at once; more wait in line (see `call`).
pub const MAX_PENDING_PER_CLIENT: usize = 64;
/// How long a call waits for its turn and room in a client's send queue.
const QUEUE_WAIT: Duration = Duration::from_secs(30);
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const LONG_RPC_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone)]
pub struct PeerHandle {
    pub capabilities: Capabilities,
    pub generation: String,
    pub outbound: mpsc::Sender<Value>,
    pub settings: watch::Sender<Settings>,
    pub close: watch::Sender<bool>,
    /// Turns for RPCs in flight to this client (`MAX_PENDING_PER_CLIENT`).
    pub slots: Arc<tokio::sync::Semaphore>,
}

#[derive(Clone, Default)]
pub struct Capabilities {
    pub sync: bool,
    pub auth: bool,
    pub version: Option<String>,
    /// Negotiated socket compression, for example `zstd-stream`.
    pub compression: Option<&'static str>,
    /// The plugin applies per-computer MCP rules and installs limited skills
    /// outside a read-only shared config.
    pub access: bool,
    /// The plugin sends a status feed and opens an events socket on demand.
    pub events: bool,
    /// The plugin carries unified-API traffic over `/ws/client/tunnel`.
    pub tunnel: bool,
}

struct PendingRequest {
    client_id: String,
    generation: String,
    reply: oneshot::Sender<Result<Value>>,
}

#[derive(Clone, Default)]
pub struct ClientBridge {
    peers: Arc<Mutex<HashMap<String, PeerHandle>>>,
    pending: Arc<Mutex<HashMap<String, PendingRequest>>>,
}

impl ClientBridge {
    pub fn capabilities(&self, id: &str) -> Option<Capabilities> {
        self.peers
            .lock()
            .ok()?
            .get(id)
            .map(|p| p.capabilities.clone())
    }
    pub fn is_online(&self, client_id: &str) -> bool {
        self.peers
            .lock()
            .map(|peers| peers.contains_key(client_id))
            .unwrap_or(false)
    }

    pub fn register(&self, client_id: String, handle: PeerHandle) {
        let previous = self
            .peers
            .lock()
            .expect("peer registry lock poisoned")
            .insert(client_id, handle);

        if let Some(previous) = previous {
            let _ = previous.close.send(true);
            previous.slots.close();
            self.fail_generation(&previous.generation);
        }
    }

    pub fn unregister(&self, client_id: &str, generation: &str) {
        let mut peers = self.peers.lock().expect("peer registry lock poisoned");
        if peers
            .get(client_id)
            .is_some_and(|peer| peer.generation == generation)
        {
            if let Some(peer) = peers.remove(client_id) {
                peer.slots.close();
            }
        }
        drop(peers);
        self.fail_generation(generation);
    }

    pub fn disconnect(&self, client_id: &str) {
        let peer = self
            .peers
            .lock()
            .expect("peer registry lock poisoned")
            .remove(client_id);
        if let Some(peer) = peer {
            let _ = peer.close.send(true);
            peer.slots.close();
            self.fail_generation(&peer.generation);
        }
    }

    pub fn current_generation(&self, client_id: &str) -> Option<String> {
        self.peers
            .lock()
            .ok()?
            .get(client_id)
            .map(|peer| peer.generation.clone())
    }

    /// Queues a frame on a client's control socket without waiting for a reply.
    pub fn send_frame(&self, client_id: &str, generation: &str, frame: Value) -> Result<()> {
        let peers = self.peers.lock().expect("peer registry lock poisoned");
        let peer = peers
            .get(client_id)
            .filter(|p| p.generation == generation && p.capabilities.events)
            .ok_or_else(|| ApiError::unavailable("Client offline"))?;
        peer.outbound
            .try_send(frame)
            .map_err(|_| ApiError::unavailable("Client is busy"))
    }

    pub fn publish_settings(&self, settings: &Settings) {
        if let Ok(peers) = self.peers.lock() {
            for peer in peers.values().filter(|p| p.capabilities.sync) {
                peer.settings.send_replace(settings.clone());
            }
        }
    }

    pub fn sync_client(&self, client_id: &str, settings: Settings) -> Result<()> {
        let peers = self.peers.lock().expect("peer registry lock poisoned");
        let peer = peers
            .get(client_id)
            .ok_or_else(|| ApiError::unavailable("Client offline"))?;
        if !peer.capabilities.sync {
            return Err(ApiError::bad_request("Enable --sync on this machine first"));
        }
        peer.settings.send_replace(settings);
        Ok(())
    }

    pub async fn call(&self, client_id: &str, method: String, params: Value) -> Result<Value> {
        let timeout = rpc_timeout(&method);
        let request_id = uuid::Uuid::new_v4().to_string();
        let (reply, response) = oneshot::channel();

        // Calls beyond what one client works on at once wait their turn
        // (bounded by QUEUE_WAIT) instead of failing with "Client is busy".
        let slots = {
            let peers = self.peers.lock().expect("peer registry lock poisoned");
            let peer = peers
                .get(client_id)
                .ok_or_else(|| ApiError::unavailable("Client offline"))?;
            peer.slots.clone()
        };
        let _slot = time::timeout(QUEUE_WAIT, slots.acquire_owned())
            .await
            .map_err(|_| ApiError::unavailable("Client is busy"))?
            .map_err(|_| ApiError::unavailable("Client disconnected"))?;

        let (outbound, frame) = {
            let peers = self.peers.lock().expect("peer registry lock poisoned");
            let peer = peers
                .get(client_id)
                .ok_or_else(|| ApiError::unavailable("Client offline"))?;
            let mut pending = self.pending.lock().expect("pending request lock poisoned");
            if method.starts_with("sync.")
                && (!peer.capabilities.sync
                    || method == "sync.credentials" && !peer.capabilities.auth)
            {
                return Err(ApiError::bad_request("Sync is not enabled on this machine"));
            }
            if pending.len() >= MAX_PENDING_TOTAL {
                return Err(ApiError::unavailable("Manager is busy"));
            }

            pending.insert(
                request_id.clone(),
                PendingRequest {
                    client_id: client_id.into(),
                    generation: peer.generation.clone(),
                    reply,
                },
            );

            let frame = json!({
                "type": "request",
                "id": request_id,
                "method": method,
                "params": params,
            });
            (peer.outbound.clone(), frame)
        };

        let _cleanup = PendingCleanup {
            pending: self.pending.clone(),
            request_id,
        };
        // A full queue (a burst of calls, a slow link) waits for room instead
        // of failing at once; the socket drains it within milliseconds.
        match time::timeout(QUEUE_WAIT, outbound.send(frame)).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => return Err(ApiError::unavailable("Client disconnected")),
            Err(_) => return Err(ApiError::unavailable("Client is busy")),
        }

        time::timeout(timeout, response)
            .await
            .map_err(|_| {
                ApiError::new(
                    axum::http::StatusCode::GATEWAY_TIMEOUT,
                    "Client response timed out; the action may still have been delivered",
                )
            })?
            .map_err(|_| ApiError::unavailable("Client disconnected"))?
    }

    pub fn resolve(&self, client_id: &str, generation: &str, frame: &Value) {
        let Some(request_id) = frame.get("id").and_then(Value::as_str) else {
            return;
        };

        let request = {
            let mut pending = self.pending.lock().expect("pending request lock poisoned");
            let matches = pending.get(request_id).is_some_and(|request| {
                request.client_id == client_id && request.generation == generation
            });
            if matches {
                pending.remove(request_id)
            } else {
                None
            }
        };

        if let Some(request) = request {
            let result = if frame.get("error").is_some_and(|error| !error.is_null()) {
                Err(ApiError::new(
                    axum::http::StatusCode::BAD_GATEWAY,
                    client_error(frame),
                ))
            } else {
                frame
                    .get("result")
                    .cloned()
                    .ok_or_else(|| ApiError::bad_request("Client returned an invalid response"))
            };
            let _ = request.reply.send(result);
        }
    }

    fn fail_generation(&self, generation: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.retain(|_, request| request.generation != generation);
        }
    }
}

/// The plugin's error code, as a message the UI can show. "Client operation
/// failed" alone said nothing about what to do.
fn client_error(frame: &Value) -> String {
    let code = frame
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match code {
        "response_too_large" => "The answer is too large to send through the manager".into(),
        "sync_disabled" => "Sync is not enabled on this machine".into(),
        "credentials_unavailable" => "The client could not read its saved logins".into(),
        "request_failed" | "" => match frame.get("message").and_then(Value::as_str) {
            Some(message) if !message.trim().is_empty() => {
                let short: String = message
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(300)
                    .collect();
                format!("The client could not complete the request: {short}")
            }
            _ => "The client could not complete the request".into(),
        },
        other => {
            let short: String = other
                .chars()
                .filter(|c| !c.is_control())
                .take(200)
                .collect();
            format!("Client operation failed: {short}")
        }
    }
}

struct PendingCleanup {
    pending: Arc<Mutex<HashMap<String, PendingRequest>>>,
    request_id: String,
}

impl Drop for PendingCleanup {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&self.request_id);
        }
    }
}

/// How long to wait for a client to answer an RPC. Calls that run a model
/// request on the client (`/btw`, generated titles) get more time.
pub fn rpc_timeout(method: &str) -> Duration {
    match method {
        // Installs packages: OpenCode answers once every update has finished.
        "plugins.update" => Duration::from_secs(180),
        "plugins.check" => LONG_RPC_TIMEOUT,
        "sessions.btw" | "sessions.rename" | "sync.scan" | "sync.read" | "sync.credentials"
        | "config.reload" | "mcp.connect" | "sessions.shell" | "sessions.fork" | "fs.read"
        | "sessions.diff" | "vcs.diff" | "api.request" | "api.spec" | "transfer.export"
        | "transfer.import" => LONG_RPC_TIMEOUT,
        _ => RPC_TIMEOUT,
    }
}

const ID: usize = 256;
const NAME: usize = 128;
const PROMPT: usize = 64 * 1024;
/// Base64 attachment data (about 1.4 MiB of files), leaving room in one
/// 2 MiB socket message for the prompt text and JSON.
const MAX_ATTACHMENT_DATA: usize = 1900 * 1024;
const _: () =
    assert!(crate::compression::MAX_MESSAGE_BYTES > MAX_ATTACHMENT_DATA + PROMPT + 64 * 1024);

/// One base64 piece of a session transfer (768 KiB of data).
const TRANSFER_PIECE: usize = 1024 * 1024 + 4;
const _: () = assert!(crate::compression::MAX_MESSAGE_BYTES > TRANSFER_PIECE + 64 * 1024);

/// Checks an RPC against the fixed allowlist. Every method declares exactly
/// which keys it accepts; unknown keys or methods are rejected before
/// anything is sent to the client.
pub fn validate_rpc(method: &str, params: &Value) -> Result<()> {
    let params = params
        .as_object()
        .ok_or_else(|| ApiError::bad_request("RPC params must be an object"))?;
    let rules = RpcParams { params };

    let valid = match method {
        "projects.list" | "sessions.list" | "catalog.get" | "config.reload" => rules.only(&[]),
        "projects.add" => {
            rules.only(&["directory", "create"])
                && rules.text("directory", 4096)
                && rules.params.get("create").is_none_or(Value::is_boolean)
        }
        // Folder browser for "Open project" (plugin 0.2.110+).
        "fs.dirs" => rules.only(&["path"]) && rules.optional_text("path", 4096),
        "fs.mkdir" => rules.only(&["path"]) && rules.text("path", 4096),
        "sessions.search" => {
            rules.only(&["query", "directory", "cursor"])
                && rules.optional_text("query", 512)
                && rules.optional_text("directory", 4096)
                && rules.optional_text("cursor", 4096)
        }
        "sessions.create" => {
            rules.only(&["title", "directory"])
                && rules.optional_text("title", ID)
                && rules.optional_text("directory", 4096)
        }
        "sessions.abort" => {
            rules.only(&["sessionID", "resume"])
                && rules.session()
                && rules.params.get("resume").is_none_or(Value::is_boolean)
        }
        "sessions.get" | "sessions.messages" | "sessions.compact" | "sessions.export"
        | "sessions.delete" | "permissions.list" | "forms.list" => {
            rules.only(&["sessionID"]) && rules.session()
        }
        "sessions.prompt" => {
            rules.only(&[
                "sessionID",
                "text",
                "delivery",
                "files",
                "agents",
                "skills",
                "attachments",
            ]) && rules.session()
                && rules.text("text", PROMPT)
                && rules.optional_choice("delivery", &["steer", "queue"])
                && rules.mentions("files", "path", 4096)
                && rules.mentions("agents", "name", NAME)
                && rules.mentions("skills", "id", ID)
                && rules.attachments("attachments")
        }
        "api.spec" => rules.only(&[]),
        "api.request" => {
            rules.only(&["method", "path", "query", "body", "directory"])
                && rules.choice("method", &["GET", "POST", "PUT", "PATCH", "DELETE"])
                && rules.text("path", 2048)
                && rules.api_path("path")
                && rules.optional_text("directory", 4096)
                && rules.json_size("query", 16 * 1024)
                && rules.json_size("body", MAX_ATTACHMENT_DATA + PROMPT)
        }
        "sessions.diff" => {
            rules.only(&["sessionID", "from", "to"])
                && rules.session()
                && rules.optional_text("from", ID)
                && rules.optional_text("to", ID)
        }
        "goal.get" => rules.only(&["sessionID"]) && rules.session(),
        // OpenCode's own /goal: set an objective, or pause, resume or clear it.
        "goal.set" => {
            rules.only(&["sessionID", "action", "objective"])
                && rules.session()
                && rules.choice("action", &["set", "pause", "resume", "clear"])
                && if rules.params.get("action").and_then(Value::as_str) == Some("set") {
                    rules.text("objective", 4000)
                } else {
                    !rules.params.contains_key("objective")
                }
        }
        // One image a user attached, for thumbnails.
        "sessions.attachment" => {
            rules.only(&["sessionID", "messageID", "index"])
                && rules.session()
                && rules.text("messageID", ID)
                && rules
                    .params
                    .get("index")
                    .and_then(Value::as_u64)
                    .is_some_and(|index| index < 20)
        }
        "jobs.list" | "sessions.children" | "sessions.background" => {
            rules.only(&["sessionID"]) && rules.session()
        }
        "jobs.cancel" => {
            rules.only(&["sessionID", "jobID"]) && rules.session() && rules.text("jobID", ID)
        }
        "shell.output" => {
            rules.only(&["sessionID", "shellID"]) && rules.session() && rules.text("shellID", ID)
        }
        "vcs.status" | "sessions.revert.commit" | "sessions.revert.clear" => {
            rules.only(&["sessionID"]) && rules.session()
        }
        "vcs.diff" => {
            rules.only(&["sessionID", "mode"])
                && rules.session()
                && rules.optional_choice("mode", &["working", "branch"])
        }
        "fs.list" => {
            rules.only(&["sessionID", "path"])
                && rules.session()
                && rules.optional_string("path", 4096)
        }
        "fs.read" => {
            rules.only(&["sessionID", "path"]) && rules.session() && rules.text("path", 4096)
        }
        "sessions.revert.stage" => {
            rules.only(&["sessionID", "messageID"])
                && rules.session()
                && rules.text("messageID", ID)
        }
        "sessions.fork" => {
            rules.only(&["sessionID", "messageID"])
                && rules.session()
                && rules.optional_text("messageID", ID)
        }
        "sessions.shell" => {
            rules.only(&["sessionID", "command"])
                && rules.session()
                && rules.text("command", 8 * 1024)
        }
        "sessions.inbox" | "mcp.list" => rules.only(&["sessionID"]) && rules.session(),
        "sessions.inbox.update" => {
            rules.only(&["sessionID", "inboxID", "delivery"])
                && rules.session()
                && rules.text("inboxID", ID)
                && rules.choice("delivery", &["steer", "queue"])
        }
        "sessions.inbox.cancel" => {
            rules.only(&["sessionID", "inboxID"]) && rules.session() && rules.text("inboxID", ID)
        }
        "files.find" => {
            rules.only(&["sessionID", "query"])
                && rules.session()
                && rules.optional_string("query", 256)
        }
        "mcp.connect" | "mcp.disconnect" => {
            rules.only(&["sessionID", "name"]) && rules.session() && rules.text("name", NAME)
        }
        "sessions.command" => {
            rules.only(&["sessionID", "name", "text"])
                && rules.session()
                && rules.text("name", NAME)
                && rules.optional_string("text", PROMPT)
        }
        "sessions.btw" => {
            rules.only(&["sessionID", "text"]) && rules.session() && rules.text("text", PROMPT)
        }
        "sessions.rename" => {
            rules.only(&["sessionID", "title"])
                && rules.session()
                && rules.optional_text("title", ID)
        }
        "sessions.agent" => {
            rules.only(&["sessionID", "agent"]) && rules.session() && rules.text("agent", NAME)
        }
        "sessions.model" => {
            rules.only(&["sessionID", "providerID", "modelID", "variant"])
                && rules.session()
                && rules.text("providerID", NAME)
                && rules.text("modelID", ID)
                && rules.optional_text("variant", NAME)
        }
        "sessions.move" => {
            rules.only(&["sessionID", "directory"])
                && rules.session()
                && rules.text("directory", 4096)
        }
        // Whole session exports in pieces (plugin 0.2.120+): any size can be
        // downloaded, uploaded or moved between computers.
        "transfer.export" => rules.only(&["sessionID"]) && rules.session(),
        "transfer.read" => {
            rules.only(&["transferID", "offset"])
                && rules.text("transferID", 64)
                && rules.params.get("offset").is_some_and(Value::is_u64)
        }
        "transfer.write" => {
            rules.only(&["transferID", "offset", "data"])
                && rules.optional_text("transferID", 64)
                && rules.params.get("offset").is_some_and(Value::is_u64)
                && rules.text("data", TRANSFER_PIECE)
        }
        "transfer.import" => {
            rules.only(&["transferID", "directory"])
                && rules.text("transferID", 64)
                && rules.text("directory", 4096)
        }
        "sessions.autoApprove" => {
            rules.only(&["sessionID", "on"])
                && rules.session()
                && rules.params.get("on").is_some_and(Value::is_boolean)
        }
        "permissions.reply" => {
            rules.only(&["sessionID", "requestID", "decision"])
                && rules.session()
                && rules.text("requestID", ID)
                && rules.choice("decision", &["once", "always", "reject"])
        }
        "forms.reply" => {
            rules.only(&["sessionID", "formID", "answer"])
                && rules.session()
                && rules.text("formID", ID)
                && rules.form_answer("answer")
        }
        "forms.cancel" => {
            rules.only(&["sessionID", "formID"]) && rules.session() && rules.text("formID", ID)
        }
        "plugins.list" | "plugins.check" => rules.only(&[]),
        // Auto-update (plugin 0.2.124+): targets come from plugins.check.
        "plugins.update" => {
            rules.only(&["targets", "tag"])
                && rules.params.get("targets").is_none_or(|targets| {
                    targets.as_array().is_some_and(|list| {
                        list.len() <= 50
                            && list.iter().all(|t| {
                                t.as_str().is_some_and(|t| !t.is_empty() && t.len() <= 512)
                            })
                    })
                })
                && rules.params.get("tag").is_none_or(|tag| {
                    tag.as_str().is_some_and(|tag| {
                        let mut parts = tag.strip_prefix('v').unwrap_or("").split('.');
                        tag.len() <= 32
                            && (0..3).all(|_| {
                                parts.next().is_some_and(|p| {
                                    !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())
                                })
                            })
                            && parts.next().is_none()
                    })
                })
        }
        "plugins.gui" => rules.only(&["id"]) && rules.plugin_id("id"),
        "plugins.rpc" => {
            rules.only(&["rpcID", "method", "input", "directory"])
                && rules.optional_text("directory", 4096)
                && rules.plugin_id("rpcID")
                && rules.text("method", NAME)
                && rules.json_size("input", PROMPT)
        }
        _ => false,
    };

    if valid {
        Ok(())
    } else if method == "sessions.prompt" {
        Err(ApiError::bad_request(prompt_problem(&rules)))
    } else {
        Err(ApiError::bad_request("Invalid or unsupported RPC"))
    }
}

/// Why a prompt was refused, in words the person sending it can act on.
fn prompt_problem(rules: &RpcParams) -> String {
    let text = rules
        .params
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("");
    if text.len() > PROMPT {
        return format!(
            "The message is {} KB; the limit is {} KB. Send the text as a file attachment.",
            text.len().div_ceil(1024),
            PROMPT / 1024
        );
    }
    for field in ["files", "agents", "skills"] {
        if rules
            .params
            .get(field)
            .and_then(Value::as_array)
            .is_some_and(|items| items.len() > 20)
        {
            return format!("At most 20 {field} can be mentioned in one message");
        }
    }
    if !rules.attachments("attachments") {
        return "The attachments are too big or not supported".into();
    }
    "Invalid message (mentions or options)".into()
}

struct RpcParams<'a> {
    params: &'a serde_json::Map<String, Value>,
}

impl RpcParams<'_> {
    fn only(&self, allowed: &[&str]) -> bool {
        self.params
            .keys()
            .all(|key| allowed.contains(&key.as_str()))
    }

    fn text(&self, key: &str, max: usize) -> bool {
        self.params
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty() && value.len() <= max)
    }

    fn optional_text(&self, key: &str, max: usize) -> bool {
        !self.params.contains_key(key) || self.text(key, max)
    }

    fn optional_string(&self, key: &str, max: usize) -> bool {
        match self.params.get(key) {
            None => true,
            Some(value) => value.as_str().is_some_and(|value| value.len() <= max),
        }
    }

    fn session(&self) -> bool {
        self.text("sessionID", ID)
    }

    fn choice(&self, key: &str, choices: &[&str]) -> bool {
        self.params
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| choices.contains(&value))
    }

    fn optional_choice(&self, key: &str, choices: &[&str]) -> bool {
        !self.params.contains_key(key) || self.choice(key, choices)
    }

    /// Plugin and RPC ids: lowercase, digits, dots, dashes and underscores.
    /// The bridge plugin itself is never reachable through `plugins.*`.
    fn plugin_id(&self, key: &str) -> bool {
        self.params
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|value| {
                let mut bytes = value.bytes();
                value.len() <= 64
                    && value != "osbplugin"
                    && bytes
                        .next()
                        .is_some_and(|first| first.is_ascii_lowercase() || first.is_ascii_digit())
                    && bytes.all(|byte| {
                        byte.is_ascii_lowercase()
                            || byte.is_ascii_digit()
                            || matches!(byte, b'.' | b'_' | b'-')
                    })
            })
    }

    /// Optional free-form JSON, bounded by its serialized size.
    fn json_size(&self, key: &str, max: usize) -> bool {
        self.params
            .get(key)
            .is_none_or(|value| value.to_string().len() <= max)
    }

    /// Prompt attachments: up to 10 `{name, mime, data}` with base64 data,
    /// together small enough to fit in one socket message.
    fn attachments(&self, key: &str) -> bool {
        let Some(value) = self.params.get(key) else {
            return true;
        };
        let Some(items) = value.as_array() else {
            return false;
        };
        let mut total = 0;
        items.len() <= 10
            && items.iter().all(|item| {
                let text = |k: &str, max: usize| {
                    item.get(k)
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty() && t.len() <= max)
                };
                let (Some(_), Some(_), Some(data)) = (
                    text("name", 256),
                    text("mime", 128),
                    text("data", MAX_ATTACHMENT_DATA),
                ) else {
                    return false;
                };
                total += data.len();
                let Some(object) = item.as_object() else {
                    return false;
                };
                // Optional inline `@name` token offsets, both or neither.
                let offsets = ["start", "end"]
                    .iter()
                    .filter(|k| object.contains_key(**k))
                    .count();
                (offsets == 0
                    || (offsets == 2
                        && ["start", "end"]
                            .iter()
                            .all(|k| object.get(*k).is_some_and(Value::is_u64))))
                    && object.len() == 3 + offsets
                    && total <= MAX_ATTACHMENT_DATA
            })
    }

    /// OpenCode API paths only; pairing, auth links and debug stay local.
    fn api_path(&self, key: &str) -> bool {
        self.params
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|path| {
                path.starts_with("/api/")
                    && !path.starts_with("/api/pair")
                    && !path.starts_with("/api/debug/")
                    && path != "/api/experimental/voice/session"
                    && path != "/api/rpc/osbplugin"
                    && !path.starts_with("/api/rpc/osbplugin/")
                    && !path.contains(['?', '#', '\\'])
                    && !path.chars().any(|c| c.is_control() || c == ' ')
                    && !path.split('/').any(|part| part == ".." || part == ".")
            })
    }

    /// `@` mentions: up to 20 `{<key>, start, end}` objects with a short text key.
    fn mentions(&self, field: &str, key: &str, max: usize) -> bool {
        let Some(value) = self.params.get(field) else {
            return true;
        };
        value.as_array().is_some_and(|items| {
            items.len() <= 20
                && items.iter().all(|item| {
                    item.as_object().is_some_and(|item| {
                        item.len() == 3
                            && item
                                .get(key)
                                .and_then(Value::as_str)
                                .is_some_and(|text| !text.is_empty() && text.len() <= max)
                            && ["start", "end"]
                                .iter()
                                .all(|k| item.get(*k).is_some_and(Value::is_u64))
                    })
                })
        })
    }

    /// Form answers map field keys to strings, numbers, booleans, or string lists.
    fn form_answer(&self, key: &str) -> bool {
        let Some(answer) = self.params.get(key).and_then(Value::as_object) else {
            return false;
        };
        answer.len() <= 64
            && answer.iter().all(|(field, value)| {
                field.len() <= NAME
                    && match value {
                        Value::String(text) => text.len() <= PROMPT,
                        Value::Number(_) | Value::Bool(_) => true,
                        Value::Array(items) => {
                            items.len() <= 64
                                && items
                                    .iter()
                                    .all(|item| item.as_str().is_some_and(|text| text.len() <= ID))
                        }
                        _ => false,
                    }
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rpc_allowlist_rejects_unexpected_methods_and_fields() {
        assert!(validate_rpc("sessions.list", &json!({})).is_ok());
        assert!(validate_rpc("sessions.prompt", &json!({"sessionID": "s", "text": "hi"})).is_ok());
        assert!(validate_rpc("shell.exec", &json!({})).is_err());
        let long = validate_rpc(
            "sessions.prompt",
            &json!({"sessionID": "s", "text": "x".repeat(PROMPT + 1)}),
        );
        assert!(long.unwrap_err().message().contains("the limit is 64 KB"));
        assert!(validate_rpc("sessions.list", &json!({"directory": "/"})).is_err());
        let ok = |m: &str, p: Value| validate_rpc(m, &p).is_ok();
        assert!(ok("transfer.export", json!({"sessionID": "s"})));
        assert!(ok("transfer.read", json!({"transferID": "t", "offset": 0})));
        assert!(!ok(
            "transfer.read",
            json!({"transferID": "t", "offset": -1})
        ));
        assert!(ok("transfer.write", json!({"offset": 0, "data": "AAAA"})));
        assert!(!ok(
            "transfer.write",
            json!({"offset": 0, "data": "A".repeat(TRANSFER_PIECE + 1)})
        ));
        assert!(ok(
            "transfer.import",
            json!({"transferID": "t", "directory": "/w"})
        ));
        assert!(!ok(
            "transfer.import",
            json!({"transferID": "t", "directory": "/w", "x": 1})
        ));
        assert!(validate_rpc(
            "sessions.autoApprove",
            &json!({"sessionID": "s", "on": true})
        )
        .is_ok());
        assert!(validate_rpc(
            "sessions.autoApprove",
            &json!({"sessionID": "s", "on": "yes"})
        )
        .is_err());
        assert!(validate_rpc("sessions.autoApprove", &json!({"sessionID": "s"})).is_err());
        assert!(validate_rpc(
            "permissions.reply",
            &json!({"sessionID": "s", "requestID": "r", "decision": "allow"})
        )
        .is_err());
    }

    #[test]
    fn api_passthrough_blocks_pairing_debug_and_the_bridge() {
        let ok = |p: Value| validate_rpc("api.request", &p).is_ok();
        assert!(ok(json!({"method":"GET","path":"/api/worktree"})));
        assert!(ok(
            json!({"method":"POST","path":"/api/pty","body":{"command":"bash"},"directory":"/p"})
        ));
        assert!(ok(
            json!({"method":"GET","path":"/api/session","query":{"limit":"5"}})
        ));
        for path in [
            "/api/pair",
            "/auth/connect/x",
            "/api/debug/heap-dump",
            "/api/rpc/osbplugin/authorize",
            "/api/experimental/voice/session",
            "/api/../x",
            "/api/x?y=1",
            "/x",
            "/api/a b",
        ] {
            assert!(!ok(json!({"method":"GET","path":path})), "{path}");
        }
        assert!(!ok(json!({"method":"TRACE","path":"/api/info"})));
        assert!(!ok(json!({"method":"GET","path":"/api/info","extra":1})));
        assert!(validate_rpc("api.spec", &json!({})).is_ok());
    }

    #[test]
    fn parity_rpcs_are_allowlisted_with_bounds() {
        let ok = |m: &str, p: Value| validate_rpc(m, &p).is_ok();
        assert!(ok("sessions.diff", json!({"sessionID":"s"})));
        assert!(ok("vcs.diff", json!({"sessionID":"s","mode":"branch"})));
        assert!(!ok("vcs.diff", json!({"sessionID":"s","mode":"committed"})));
        assert!(ok("fs.list", json!({"sessionID":"s"})));
        assert!(ok("fs.read", json!({"sessionID":"s","path":"src/a.rs"})));
        assert!(!ok("fs.read", json!({"sessionID":"s"})));
        assert!(ok(
            "sessions.revert.stage",
            json!({"sessionID":"s","messageID":"m"})
        ));
        assert!(ok("sessions.revert.commit", json!({"sessionID":"s"})));
        assert!(ok("sessions.fork", json!({"sessionID":"s"})));
        assert!(ok(
            "sessions.shell",
            json!({"sessionID":"s","command":"ls"})
        ));
        assert!(!ok(
            "sessions.shell",
            json!({"sessionID":"s","command":"x".repeat(9000)})
        ));
        let image = json!({"name":"a.png","mime":"image/png","data":"aGk="});
        assert!(ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"x","attachments":[image]})
        ));
        assert!(!ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"x","attachments":[{"name":"a","mime":"image/png","data":"x","extra":1}]})
        ));
        assert!(ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"@a.png x","attachments":[{"name":"a.png","mime":"image/png","data":"aGk=","start":0,"end":6}]})
        ));
        assert!(!ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"x","attachments":[{"name":"a","mime":"image/png","data":"aGk=","start":0}]})
        ));
        let big = json!({"name":"a","mime":"image/png","data":"A".repeat(1024 * 1024)});
        assert!(!ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"x","attachments":[big.clone(), big]})
        ));
    }

    #[test]
    fn session_inbox_mcp_and_mentions_are_allowlisted() {
        let ok = |m: &str, p: Value| validate_rpc(m, &p).is_ok();
        assert!(ok("sessions.inbox", json!({"sessionID":"s"})));
        assert!(ok(
            "sessions.inbox.update",
            json!({"sessionID":"s","inboxID":"i","delivery":"queue"})
        ));
        assert!(!ok(
            "sessions.inbox.update",
            json!({"sessionID":"s","inboxID":"i","delivery":"now"})
        ));
        assert!(ok(
            "sessions.inbox.cancel",
            json!({"sessionID":"s","inboxID":"i"})
        ));
        assert!(ok("files.find", json!({"sessionID":"s","query":"read"})));
        assert!(ok("mcp.connect", json!({"sessionID":"s","name":"browse"})));
        assert!(!ok(
            "mcp.connect",
            json!({"sessionID":"s","name":"browse","url":"x"})
        ));
        assert!(ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"@a.md hi","files":[{"path":"a.md","start":0,"end":5}]})
        ));
        assert!(!ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"x","files":[{"path":"a.md","start":-1,"end":5}]})
        ));
        assert!(!ok(
            "sessions.prompt",
            json!({"sessionID":"s","text":"x","agents":[{"name":"a","start":0,"end":1,"extra":1}]})
        ));
    }

    #[test]
    fn projects_can_open_or_create_a_directory() {
        assert!(validate_rpc("projects.add", &json!({"directory":"/work/new"})).is_ok());
        assert!(validate_rpc(
            "projects.add",
            &json!({"directory":"/work/new", "create":true})
        )
        .is_ok());
        assert!(validate_rpc(
            "projects.add",
            &json!({"directory":"/work/new", "create":"true"})
        )
        .is_err());
        assert!(validate_rpc(
            "projects.add",
            &json!({"directory":"/work/new", "command":"mkdir"})
        )
        .is_err());
    }

    #[test]
    fn folder_browser_takes_only_a_path() {
        let ok = |method: &str, params: Value| validate_rpc(method, &params).is_ok();
        assert!(ok("fs.dirs", json!({})));
        assert!(ok("fs.dirs", json!({"path":"/home/me"})));
        assert!(!ok("fs.dirs", json!({"path":""})));
        assert!(!ok("fs.dirs", json!({"path":1})));
        assert!(!ok("fs.dirs", json!({"path":"/","sessionID":"s"})));
        assert!(ok("fs.mkdir", json!({"path":"/home/me/new"})));
        assert!(!ok("fs.mkdir", json!({})));
        assert!(!ok("fs.mkdir", json!({"path":""})));
        assert!(!ok("fs.mkdir", json!({"path":"/x","create":true})));
        assert!(!ok("fs.dirs", json!({"path":"x".repeat(4097)})));
    }

    #[test]
    fn rpc_allowlist_covers_composer_commands() {
        let ok = |method: &str, params: Value| validate_rpc(method, &params).is_ok();

        assert!(ok(
            "sessions.prompt",
            json!({"sessionID": "s", "text": "hi", "delivery": "steer"})
        ));
        assert!(!ok(
            "sessions.prompt",
            json!({"sessionID": "s", "text": "hi", "delivery": "now"})
        ));
        assert!(ok(
            "sessions.command",
            json!({"sessionID": "s", "name": "review", "text": ""})
        ));
        assert!(ok(
            "sessions.btw",
            json!({"sessionID": "s", "text": "why?"})
        ));
        assert!(ok("sessions.rename", json!({"sessionID": "s"})));
        assert!(!ok(
            "sessions.rename",
            json!({"sessionID": "s", "title": ""})
        ));
        assert!(ok(
            "sessions.model",
            json!({"sessionID": "s", "providerID": "opencode", "modelID": "big-pickle"})
        ));
        assert!(ok(
            "forms.reply",
            json!({"sessionID": "s", "formID": "f", "answer": {"ok": true, "tags": ["a"]}})
        ));
        assert!(!ok(
            "forms.reply",
            json!({"sessionID": "s", "formID": "f", "answer": {"nested": {"a": 1}}})
        ));
        assert!(ok("catalog.get", json!({})));
        assert!(!ok("catalog.get", json!({"all": true})));
        assert!(!ok("sessions.delete", json!({})));

        // OpenCode's native /goal.
        assert!(ok("goal.get", json!({"sessionID": "s"})));
        assert!(ok(
            "goal.set",
            json!({"sessionID": "s", "action": "set", "objective": "Ship it"})
        ));
        assert!(ok("goal.set", json!({"sessionID": "s", "action": "pause"})));
        assert!(ok("goal.set", json!({"sessionID": "s", "action": "clear"})));
        assert!(!ok("goal.set", json!({"sessionID": "s", "action": "set"})));
        assert!(!ok(
            "goal.set",
            json!({"sessionID": "s", "action": "pause", "objective": "x"})
        ));
        assert!(!ok(
            "goal.set",
            json!({"sessionID": "s", "text": "old shape"})
        ));

        assert!(ok(
            "sessions.attachment",
            json!({"sessionID": "s", "messageID": "m", "index": 0})
        ));
        assert!(!ok(
            "sessions.attachment",
            json!({"sessionID": "s", "messageID": "m", "index": 20})
        ));
        assert!(!ok(
            "sessions.attachment",
            json!({"sessionID": "s", "messageID": "m", "index": -1})
        ));
        assert!(!ok(
            "sessions.attachment",
            json!({"sessionID": "s", "messageID": "m", "index": 1.5})
        ));
    }

    #[test]
    fn plugin_calls_are_scoped_to_other_plugins() {
        let ok = |method: &str, params: Value| validate_rpc(method, &params).is_ok();

        assert!(ok("plugins.list", json!({})));
        assert!(ok("plugins.gui", json!({"id": "wakacode"})));
        assert!(ok(
            "plugins.rpc",
            json!({"rpcID": "wakacode", "method": "status", "input": {}})
        ));
        assert!(!ok("plugins.gui", json!({"id": "../etc"})));
        assert!(!ok("plugins.gui", json!({"id": "WakaCode"})));
        assert!(!ok(
            "plugins.rpc",
            json!({"rpcID": "osbplugin", "method": "authorize"})
        ));
        assert!(!ok(
            "plugins.rpc",
            json!({"rpcID": "wakacode", "method": "status", "extra": 1})
        ));
    }

    #[test]
    fn model_backed_calls_get_a_longer_timeout() {
        assert_eq!(rpc_timeout("sessions.btw"), LONG_RPC_TIMEOUT);
        assert_eq!(rpc_timeout("sessions.list"), RPC_TIMEOUT);
    }
}
