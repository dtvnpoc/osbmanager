use crate::{auth, settings::MIB, ApiError, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub type Logins = BTreeMap<String, Login>;

#[derive(Clone, Deserialize, Serialize, PartialEq)]
pub struct Credential {
    pub id: String,
    #[serde(rename = "integrationID")]
    pub integration_id: String,
    #[serde(rename = "integrationName", default)]
    pub integration_name: Option<String>,
    pub label: String,
    pub active: bool,
    pub value: Value,
}

impl Credential {
    pub fn validate(&self) -> Result<()> {
        let id_ok = |s: &str| {
            !s.is_empty()
                && s.len() <= 160
                && !matches!(s, "." | "..")
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.:@/".contains(&b))
        };
        let value = &self.value;
        let field = |s: &str| value[s].as_str().is_some_and(|v| !v.is_empty());
        let valid = match value["type"].as_str() {
            Some("key") => field("key"),
            Some("oauth") => {
                field("methodID")
                    && value["refresh"].is_string()
                    && value["access"].is_string()
                    && value["expires"].is_i64()
            }
            Some("external") => field("methodID"),
            _ => false,
        };
        if !id_ok(&self.id)
            || !self.id.starts_with("cred_")
            || self.id.contains([':', '@', '/'])
            || !id_ok(&self.integration_id)
            || self.label.len() > 512
            || self
                .integration_name
                .as_ref()
                .is_some_and(|v| v.len() > 512)
            || !valid
            || value.to_string().len() > 64 * 1024
        {
            return Err(ApiError::bad_request(
                "Invalid login or unsupported credential type",
            ));
        }
        Ok(())
    }

    pub fn metadata(&self) -> Value {
        json!({
            "id": self.id, "integration_id": self.integration_id,
            "integration_name": self.integration_name, "label": self.label,
            "kind": self.value["type"], "active": self.active,
        })
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Login {
    pub credential: Credential,
    source: String,
    updated_at: i64,
}

pub fn list(logins: &Logins) -> Vec<Value> {
    let mut entries: Vec<_> = logins.values().collect();
    entries.sort_by_key(|l| (&l.credential.integration_id, &l.credential.label));
    entries
        .into_iter()
        .map(|entry| {
            let mut metadata = entry.credential.metadata();
            metadata["source"] = json!(entry.source);
            metadata["updated_at"] = json!(entry.updated_at);
            metadata
        })
        .collect()
}

#[derive(Deserialize)]
pub struct Key {
    #[serde(alias = "provider")]
    integration_id: String,
    key: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct Changes {
    pub keys: Vec<Key>,
    pub remove: Vec<String>,
    pub import: Vec<String>,
}

impl Changes {
    pub fn apply(
        self,
        logins: &mut Logins,
        source: &str,
        preview: &[Credential],
    ) -> Result<Vec<Value>> {
        let old = logins.clone();
        for id in self.remove {
            logins.remove(&id);
        }
        let mut updates = vec![];
        for id in self.import {
            let credential = preview
                .iter()
                .find(|c| c.id == id)
                .ok_or_else(|| ApiError::bad_request("Unknown login in pull"))?;
            updates.push(credential.clone());
        }
        for key in self.keys {
            updates.push(Credential {
                id: format!("cred_osb_{}", key.integration_id),
                integration_id: key.integration_id,
                integration_name: None,
                active: true,
                label: "OSB Manager".into(),
                value: json!({"type":"key","key":key.key}),
            });
        }
        for credential in updates {
            credential.validate()?;
            if let Some(prev) = old.get(&credential.id) {
                if prev.credential.integration_id != credential.integration_id {
                    return Err(ApiError::bad_request(
                        "Login ID belongs to another integration",
                    ));
                }
            }
            if credential.active {
                for entry in logins.values_mut().filter(|l| {
                    l.credential.integration_id == credential.integration_id
                        && l.credential.id != credential.id
                        && l.credential.active
                }) {
                    entry.credential.active = false;
                    entry.updated_at = auth::now();
                }
            }
            if logins
                .get(&credential.id)
                .is_some_and(|l| l.credential == credential)
            {
                continue;
            }
            logins.insert(
                credential.id.clone(),
                Login {
                    credential,
                    source: source.into(),
                    updated_at: auth::now(),
                },
            );
        }
        if logins.len() > 128
            || logins
                .values()
                .map(|l| l.credential.value.to_string().len())
                .sum::<usize>()
                > MIB / 2
        {
            return Err(ApiError::bad_request("Login limit exceeded"));
        }
        let mut changes = vec![];
        for id in old
            .keys()
            .chain(logins.keys())
            .collect::<std::collections::BTreeSet<_>>()
        {
            let a = old.get(id).map(|l| &l.credential);
            let b = logins.get(id).map(|l| &l.credential);
            if a != b {
                let mut item = b.or(a).unwrap().metadata();
                item["status"] = json!(if a.is_none() {
                    "added"
                } else if b.is_none() {
                    "removed"
                } else {
                    "changed"
                });
                changes.push(item);
            }
        }
        Ok(changes)
    }
}
