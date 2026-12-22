use crate::{ApiError, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

const MAX_ENTRIES: usize = 64;
const MAX_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManagedFile {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProviderCredential {
    pub provider: String,
    pub key: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Settings {
    pub revision: i64,
    pub files: Vec<ManagedFile>,
    pub credentials: Vec<ProviderCredential>,
}

impl Settings {
    pub fn validate(&self) -> Result<()> {
        if self.files.len() > MAX_ENTRIES || self.credentials.len() > MAX_ENTRIES {
            return Err(ApiError::bad_request("Too many managed settings"));
        }

        let mut paths = HashSet::new();
        let mut providers = HashSet::new();
        let mut total_bytes = 0;

        for file in &self.files {
            total_bytes += file.content.len();
            if !is_safe_config_path(&file.path) || !paths.insert(file.path.to_ascii_lowercase()) {
                return Err(ApiError::bad_request("Unsafe or duplicate config path"));
            }
            validate_json_object(&file.path, &file.content)?;
        }

        for credential in &self.credentials {
            total_bytes += credential.key.len();
            let valid_provider = !credential.provider.is_empty()
                && credential.provider.len() <= 128
                && credential
                    .provider
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte));
            let valid_key = !credential.key.is_empty() && credential.key.len() <= 16 * 1024;
            if !valid_provider || !valid_key || !providers.insert(credential.provider.clone()) {
                return Err(ApiError::bad_request(
                    "Invalid or duplicate provider credential",
                ));
            }
        }

        if total_bytes > MAX_BYTES {
            return Err(ApiError::bad_request("Settings exceed 512 KiB"));
        }

        Ok(())
    }

    pub fn websocket_frame(&self) -> Value {
        json!({
            "type": "settings",
            "revision": self.revision,
            "files": self.files,
            "credentials": self.credentials,
        })
    }
}

fn validate_json_object(path: &str, content: &str) -> Result<()> {
    let value: Value = if path.ends_with(".jsonc") {
        json5::from_str(content).map_err(|_| ApiError::bad_request("Invalid JSONC"))?
    } else {
        serde_json::from_str(content).map_err(|_| ApiError::bad_request("Invalid JSON"))?
    };

    if value.is_object() {
        Ok(())
    } else {
        Err(ApiError::bad_request("Configuration must be a JSON object"))
    }
}

pub fn is_safe_config_path(path: &str) -> bool {
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
        "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9", "auth",
        "service",
    ];

    if path.len() > 180 || !(path.ends_with(".json") || path.ends_with(".jsonc")) {
        return false;
    }

    path.split('/').all(|segment| {
        let Some(first) = segment.bytes().next() else {
            return false;
        };
        let stem = segment
            .split('.')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();

        first.is_ascii_alphanumeric()
            && !segment.ends_with('.')
            && !segment.to_ascii_lowercase().starts_with("osb")
            && !RESERVED.contains(&stem.as_str())
            && segment
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"-_.".contains(&byte))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_managed_json_paths() {
        for path in [
            "opencode.json",
            "plugins/custom.jsonc",
            "oh-my-opencode-slim.json",
        ] {
            assert!(is_safe_config_path(path), "{path}");
        }
    }

    #[test]
    fn rejects_reserved_and_escaping_paths() {
        for path in [
            "../auth.json",
            "C:/settings.json",
            "folder\\settings.json",
            "osb-token.json",
            "auth.json",
            "CON.json",
            ".hidden.json",
        ] {
            assert!(!is_safe_config_path(path), "{path}");
        }
    }
}
