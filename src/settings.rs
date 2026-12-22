//! Sync manifests are metadata only. File bytes live in the blob store, and
//! login values never enter revision history or a dashboard response.
use crate::{ApiError, Result};
use globset::{GlobBuilder, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashSet};

pub const MIB: usize = 1024 * 1024;
pub const MAX_FILES: usize = 1000;
pub const MAX_TOTAL: usize = 20 * MIB;

const GROUPS: &[(&str, &str, &[&str])] = &[
    (
        "config",
        "OpenCode config",
        &["opencode.json", "opencode.jsonc"],
    ),
    ("cli", "Terminal UI settings", &["cli.json"]),
    ("instructions", "Global instructions", &["AGENTS.md"]),
    ("agents", "Agents", &["agents/**"]),
    ("commands", "Commands", &["commands/**"]),
    ("skills", "Skills", &["skills/**"]),
    ("plugins", "Local plugins", &["plugins/**"]),
    ("themes", "Themes", &["themes/**"]),
];

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Profile {
    pub defaults: Vec<String>,
    pub custom: Vec<String>,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            defaults: GROUPS.iter().map(|g| g.0.to_owned()).collect(),
            custom: vec![],
        }
    }
}

impl Profile {
    pub fn patterns(&self) -> Result<Vec<String>> {
        if self.defaults.len() > GROUPS.len() || self.custom.len() > 64 {
            return Err(ApiError::bad_request("Too many sync patterns"));
        }
        let mut patterns = Vec::new();
        for id in &self.defaults {
            let group = GROUPS
                .iter()
                .find(|g| g.0 == id)
                .ok_or_else(|| ApiError::bad_request("Unknown sync group"))?;
            patterns.extend(group.2.iter().map(|p| p.to_string()));
        }
        for pattern in &self.custom {
            if pattern.len() > 256
                || pattern.split('/').any(|s| s != "**" && s.contains("**"))
                || !is_safe_config_path(&pattern.replace(['*', '?'], "x"))
            {
                return Err(ApiError::bad_request("Unsafe sync pattern"));
            }
            patterns.push(pattern.clone());
        }
        Ok(patterns)
    }

    pub fn matcher(&self) -> Result<GlobSet> {
        let mut builder = GlobSetBuilder::new();
        let invalid = |_| ApiError::bad_request("Invalid sync pattern");
        for pattern in self.patterns()? {
            let mut escaped = String::new();
            for ch in pattern.chars() {
                if "[]{}".contains(ch) {
                    escaped.push('\\');
                }
                escaped.push(ch);
            }
            builder.add(
                GlobBuilder::new(&escaped)
                    .literal_separator(true)
                    .backslash_escape(true)
                    .build()
                    .map_err(invalid)?,
            );
        }
        builder.build().map_err(invalid)
    }
}

pub fn is_safe_config_path(path: &str) -> bool {
    if path.len() > 512
        || path.split('/').count() > 16
        || path.chars().any(char::is_control)
        || path.contains(['<', '>', ':', '"', '\\', '|', '?', '*'])
    {
        return false;
    }
    path.split('/').all(|part| {
        let lower = part.to_ascii_lowercase();
        let stem = lower.split('.').next().unwrap_or_default().trim_end();
        !part.is_empty()
            && part.len() <= 128
            && !part.starts_with(' ')
            && !part.ends_with(['.', ' '])
            && !matches!(
                lower.as_str(),
                ".git" | "node_modules" | "auth.json" | "auth.jsonc" | "service.json" | ".env"
            )
            && !lower.starts_with("osb")
            && !lower.starts_with(".osb")
            && !lower.contains(".osb-backup-")
            && !lower.contains(".osbplugin-backup-")
            && !matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$")
            && !matches!(
                stem.as_bytes(),
                [b'c', b'o', b'm', b'1'..=b'9'] | [b'l', b'p', b't', b'1'..=b'9']
            )
    })
}

pub fn digest_valid(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct FileEntry {
    pub path: String,
    pub sha256: String,
    pub size: usize,
    pub binary: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Skill {
    pub id: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub repo: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub commit: String,
    pub path: String,
    pub files: Vec<FileEntry>,
    pub size: usize,
    pub updated_at: i64,
}

#[derive(Default, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Manifest {
    pub profile: Profile,
    pub files: Vec<FileEntry>,
    pub skills: Vec<Skill>,
}

impl Manifest {
    pub fn owns_skill_path(&self, path: &str) -> bool {
        let mut parts = path.split('/');
        parts
            .next()
            .is_some_and(|p| p.eq_ignore_ascii_case("skills"))
            && parts
                .next()
                .is_some_and(|id| self.skills.iter().any(|s| s.id.eq_ignore_ascii_case(id)))
    }

    pub fn hashes(&self) -> impl Iterator<Item = &str> {
        self.files
            .iter()
            .chain(self.skills.iter().flat_map(|s| &s.files))
            .map(|f| f.sha256.as_str())
    }

    pub fn entries(&self) -> impl Iterator<Item = (String, &FileEntry, Option<&str>)> {
        self.files
            .iter()
            .map(|f| (f.path.clone(), f, None))
            .chain(self.skills.iter().flat_map(|s| {
                s.files.iter().map(move |f| {
                    (
                        format!("skills/{}/{}", s.id, f.path),
                        f,
                        Some(s.id.as_str()),
                    )
                })
            }))
    }

    pub fn validate(&self) -> Result<()> {
        let matcher = self.profile.matcher()?;
        if self.files.len() > MAX_FILES
            || self.skills.len() > 100
            || self.hashes().count() > 3000
            || self.files.iter().map(|f| f.size).sum::<usize>() > MAX_TOTAL
        {
            return Err(ApiError::bad_request("Sync manifest exceeds limits"));
        }
        let mut paths = HashSet::new();
        let mut total = 0;
        for (path, file, skill) in self.entries() {
            total += file.size;
            if !is_safe_config_path(&path)
                || !paths.insert(path.to_lowercase())
                || file.size > MIB
                || total > 64 * MIB
                || (skill.is_none() && (!matcher.is_match(&path) || self.owns_skill_path(&path)))
            {
                return Err(ApiError::bad_request(format!(
                    "Invalid, duplicate or oversized sync entry: {path}"
                )));
            }
        }
        for path in &paths {
            if path
                .match_indices('/')
                .any(|(i, _)| paths.contains(&path[..i]))
            {
                return Err(ApiError::bad_request("File and directory paths overlap"));
            }
        }
        Ok(())
    }
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Revision {
    pub revision: i64,
    pub created_at: Option<i64>,
    pub message: String,
    pub source: String,
    #[serde(flatten)]
    pub manifest: Manifest,
    pub changes: Vec<Value>,
    pub skill_changes: Vec<Value>,
    pub logins: Vec<Value>,
}

impl Revision {
    pub fn dashboard(&self, logins: Vec<Value>) -> Value {
        let groups: Vec<_> = GROUPS
            .iter()
            .map(|(id, label, patterns)| json!({"id":id,"label":label,"patterns":patterns}))
            .collect();
        json!({"revision":self.revision,"created_at":self.created_at,"source":self.source,"message":self.message,
            "profile": self.manifest.profile,"files":self.manifest.files,"skills":self.manifest.skills,
            "groups":groups,"logins":logins,"limits":{"file_bytes":MIB,"total_bytes":MAX_TOTAL,"files":MAX_FILES}})
    }

    pub fn diff(&mut self, before: &Manifest) -> Value {
        let files = |m: &Manifest| {
            m.files
                .iter()
                .map(|f| (f.path.clone(), (f.sha256.clone(), f.binary)))
                .collect::<BTreeMap<_, _>>()
        };
        let old = files(before);
        let new = files(&self.manifest);
        let mut counts = [0; 3];
        for path in old
            .keys()
            .chain(new.keys())
            .collect::<std::collections::BTreeSet<_>>()
        {
            let (a, b) = (old.get(path), new.get(path));
            if a == b {
                continue;
            }
            let index = if a.is_none() {
                0
            } else if b.is_none() {
                2
            } else {
                1
            };
            counts[index] += 1;
            let status = ["added", "modified", "removed"][index];
            self.changes.push(json!({
                "path": path, "previous": a.map(|v| &v.0), "sha256": b.map(|v| &v.0),
                "binary": a.is_some_and(|v| v.1) || b.is_some_and(|v| v.1), "status": status,
            }));
        }
        for id in before
            .skills
            .iter()
            .chain(&self.manifest.skills)
            .map(|s| &s.id)
            .collect::<std::collections::BTreeSet<_>>()
        {
            let a = before.skills.iter().find(|s| &s.id == id);
            let b = self.manifest.skills.iter().find(|s| &s.id == id);
            if a != b {
                self.skill_changes.push(json!({"id":id,"previous":a.map(|s| &s.commit),"commit":b.map(|s| &s.commit),
                    "status": if a.is_none() {"added"} else if b.is_none() {"removed"} else {"updated"}}));
            }
        }
        json!({"revision":self.revision,"created_at":self.created_at,"source":self.source,"message":self.message,
            "files":self.manifest.files.len(),"added":counts[0],"modified":counts[1],"removed":counts[2],
            "logins_changed":!self.logins.is_empty(),"skills_changed":self.skill_changes.len()})
    }
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct FileStamp {
    pub path: String,
    pub sha256: String,
    #[serde(default)]
    pub size: usize,
}

#[derive(Clone, Default)]
pub struct Settings {
    pub revision: i64,
    pub frame: Value,
    pub force: Vec<FileStamp>,
}

impl Settings {
    pub fn websocket_frame(&self, auth: bool) -> Value {
        let mut frame = self.frame.clone();
        if !auth {
            frame["credentials"] = json!([]);
        }
        frame["force"] = json!(self.force);
        frame
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_and_profile_boundaries() {
        for bad in [
            "../x",
            "a//b",
            "C:/x",
            "x\\y",
            "nul.txt",
            "AUTH.json",
            "service.json",
            "osb-x",
            "a/.git/b",
            "x.osb-backup-3",
        ] {
            assert!(!is_safe_config_path(bad), "{bad}");
        }
        let mut p = Profile::default();
        p.custom.push("custom/**/*.png".into());
        let g = p.matcher().unwrap();
        for good in [
            "skills/x/SKILL.md",
            "custom/a.png",
            "custom/sub/icon.png",
            "opencode.jsonc",
        ] {
            assert!(g.is_match(good));
        }
        assert!(!g.is_match("custom2/icon.png"));
    }
}
