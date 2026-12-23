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

const MAX_PENDING_TOTAL: usize = 256;
const MAX_PENDING_PER_CLIENT: usize = 16;
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
const LONG_RPC_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Clone)]
pub struct PeerHandle {
    pub capabilities: Capabilities,
    pub generation: String,
    pub outbound: mpsc::Sender<Value>,
    pub settings: watch::Sender<Settings>,
    pub close: watch::Sender<bool>,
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
            self.fail_generation(&previous.generation);
        }
    }

    pub fn unregister(&self, client_id: &str, generation: &str) {
        let mut peers = self.peers.lock().expect("peer registry lock poisoned");
        if peers
            .get(client_id)
            .is_some_and(|peer| peer.generation == generation)
        {
            peers.remove(client_id);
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

        {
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
            let client_pending = pending
                .values()
                .filter(|request| request.client_id == client_id)
                .count();

            if pending.len() >= MAX_PENDING_TOTAL || client_pending >= MAX_PENDING_PER_CLIENT {
                return Err(ApiError::unavailable("Client is busy"));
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
            if peer.outbound.try_send(frame).is_err() {
                pending.remove(&request_id);
                return Err(ApiError::unavailable("Client is busy"));
            }
        }

        let _cleanup = PendingCleanup {
            pending: self.pending.clone(),
            request_id,
        };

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
                    "Client operation failed",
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
        "sessions.btw" | "sessions.rename" | "sync.scan" | "sync.read" | "sync.credentials"
        | "config.reload" => LONG_RPC_TIMEOUT,
        _ => RPC_TIMEOUT,
    }
}

const ID: usize = 256;
const NAME: usize = 128;
const PROMPT: usize = 64 * 1024;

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
        "sessions.get" | "sessions.messages" | "sessions.abort" | "sessions.compact"
        | "sessions.export" | "sessions.delete" | "permissions.list" | "forms.list" => {
            rules.only(&["sessionID"]) && rules.session()
        }
        "sessions.prompt" => {
            rules.only(&["sessionID", "text", "delivery"])
                && rules.session()
                && rules.text("text", PROMPT)
                && rules.optional_choice("delivery", &["steer", "queue"])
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
        "plugins.list" => rules.only(&[]),
        "plugins.gui" => rules.only(&["id"]) && rules.plugin_id("id"),
        "plugins.rpc" => {
            rules.only(&["rpcID", "method", "input"])
                && rules.plugin_id("rpcID")
                && rules.text("method", NAME)
                && rules.json_size("input", PROMPT)
        }
        _ => false,
    };

    if valid {
        Ok(())
    } else {
        Err(ApiError::bad_request("Invalid or unsupported RPC"))
    }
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
        assert!(validate_rpc("sessions.list", &json!({"directory": "/"})).is_err());
        assert!(validate_rpc(
            "permissions.reply",
            &json!({"sessionID": "s", "requestID": "r", "decision": "allow"})
        )
        .is_err());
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
