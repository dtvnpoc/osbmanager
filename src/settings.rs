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
    #[serde(default)]
    pub access: Access,
}

/// Which computers get something. A computer is a client name: every
/// enrolled folder on a machine shares its host name, and each sandbox has
/// its own.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct Rule<T> {
    /// For computers that are not listed, including ones enrolled later.
    pub default: T,
    #[serde(default = "BTreeMap::new")]
    pub computers: BTreeMap<String, T>,
}

impl<T: Copy> Rule<T> {
    pub fn get(&self, computer: &str) -> T {
        self.computers
            .get(computer)
            .copied()
            .unwrap_or(self.default)
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpState {
    /// Listed and started.
    On,
    /// Listed but not started until turned on.
    Off,
    /// Not listed at all.
    Hidden,
}

/// Per-computer access. Anything without a rule goes everywhere, as the
/// synced files say.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Access {
    /// By MCP server name, including servers that are not in the synced config.
    #[serde(default)]
    pub mcp: BTreeMap<String, Rule<McpState>>,
    /// By skill source (`owner/repo`). Covers every skill installed from it.
    #[serde(default)]
    pub sources: BTreeMap<String, Rule<bool>>,
    /// By skill id. Replaces the source rule for that skill.
    #[serde(default)]
    pub skills: BTreeMap<String, Rule<bool>>,
}

/// Skill ids and repositories are matched without regard to case.
fn find<'a, T>(rules: &'a BTreeMap<String, Rule<T>>, key: &str) -> Option<&'a Rule<T>> {
    rules
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, rule)| rule)
}

impl Access {
    /// A skill's own rule wins over its source's rule.
    fn skill_rule(&self, id: &str, repo: &str) -> Option<&Rule<bool>> {
        find(&self.skills, id).or_else(|| find(&self.sources, repo))
    }

    pub fn skill_allowed(&self, id: &str, repo: &str, computer: &str) -> bool {
        self.skill_rule(id, repo).is_none_or(|r| r.get(computer))
    }

    /// True when every computer, including future ones, gets the skill.
    pub fn skill_everywhere(&self, id: &str, repo: &str) -> bool {
        self.skill_rule(id, repo)
            .is_none_or(|r| r.default && r.computers.values().all(|v| *v))
    }

    /// The MCP state of every server with a rule, as one computer sees it.
    pub fn mcp_for(&self, computer: &str) -> BTreeMap<&str, McpState> {
        self.mcp
            .iter()
            .map(|(name, rule)| (name.as_str(), rule.get(computer)))
            .collect()
    }

    /// Rules for skills and sources that are no longer installed are dropped.
    pub fn retain_installed(&mut self, skills: &[Skill]) {
        self.skills
            .retain(|id, _| skills.iter().any(|s| s.id.eq_ignore_ascii_case(id)));
        self.sources
            .retain(|repo, _| skills.iter().any(|s| s.repo.eq_ignore_ascii_case(repo)));
    }

    pub fn validate(&self) -> Result<()> {
        fn name(value: &str) -> bool {
            !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
        }
        fn rules<T>(map: &BTreeMap<String, Rule<T>>, limit: usize) -> bool {
            map.len() <= limit
                && map.iter().all(|(key, rule)| {
                    name(key)
                        && rule.computers.len() <= 200
                        && rule.computers.keys().all(|c| name(c))
                })
        }
        if rules(&self.mcp, 200) && rules(&self.sources, 100) && rules(&self.skills, 100) {
            Ok(())
        } else {
            Err(ApiError::bad_request("Invalid or too many access rules"))
        }
    }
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

    /// Blobs one computer may download: plain files and its allowed skills.
    pub fn hashes_for<'a>(&'a self, computer: &'a str) -> impl Iterator<Item = &'a str> {
        self.files
            .iter()
            .chain(
                self.skills
                    .iter()
                    .filter(|s| self.access.skill_allowed(&s.id, &s.repo, computer))
                    .flat_map(|s| &s.files),
            )
            .map(|f| f.sha256.as_str())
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
        self.access.validate()?;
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
            "access":self.manifest.access,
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
            "logins_changed":!self.logins.is_empty(),"skills_changed":self.skill_changes.len(),
            "access_changed":before.access != self.manifest.access})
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
    /// Everything, before the per-computer view is cut out of it.
    pub frame: Value,
    pub force: Vec<FileStamp>,
    pub access: Access,
    /// Skill id to its source, for source rules.
    pub sources: BTreeMap<String, String>,
}

/// The receiving end of a settings frame.
pub struct Peer<'a> {
    pub computer: &'a str,
    /// Login values are included.
    pub auth: bool,
    /// The worker reads files from the manager's shared, read-only config.
    /// Only skills that are not everywhere are sent, to install locally.
    pub shared: bool,
    /// The plugin understands access rules. Older plugins in a shared worker
    /// would try to write limited skills into the read-only config.
    pub access: bool,
}

impl Settings {
    pub fn websocket_frame(&self, peer: &Peer) -> Value {
        let mut frame = self.frame.clone();
        if !peer.auth {
            frame["credentials"] = json!([]);
        }
        frame["force"] = json!(self.force);
        let access = &self.access;
        let wanted = |file: &Value| match file["skill"].as_str() {
            _ if peer.shared && !peer.access => false,
            None => !peer.shared,
            Some(id) => {
                let repo = self.sources.get(id).map_or("", String::as_str);
                access.skill_allowed(id, repo, peer.computer)
                    && !(peer.shared && access.skill_everywhere(id, repo))
            }
        };
        if let Some(files) = frame["files"].as_array_mut() {
            files.retain(wanted);
        }
        if peer.shared {
            frame["patterns"] = json!([]);
            frame["force"] = json!([]);
        }
        frame["mcp"] = json!(access.mcp_for(peer.computer));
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

    fn skill(id: &str, repo: &str, sha: &str) -> Skill {
        Skill {
            id: id.into(),
            name: None,
            description: None,
            repo: repo.into(),
            reference: "main".into(),
            commit: "0".repeat(40),
            path: id.into(),
            files: vec![FileEntry {
                path: "SKILL.md".into(),
                sha256: sha.repeat(64),
                size: 1,
                binary: false,
            }],
            size: 1,
            updated_at: 0,
        }
    }

    fn rule<T>(default: T, computers: &[(&str, T)]) -> Rule<T>
    where
        T: Copy,
    {
        Rule {
            default,
            computers: computers.iter().map(|(c, v)| (c.to_string(), *v)).collect(),
        }
    }

    #[test]
    fn access_rules_pick_skills_and_mcp_per_computer() {
        // One source with two skills; only the laptop gets the source, and
        // one of its skills is opened up to every computer.
        let mut manifest = Manifest {
            skills: vec![
                skill("review", "team/skills", "a"),
                skill("deploy", "team/skills", "b"),
                skill("public", "other/repo", "c"),
            ],
            ..Default::default()
        };
        manifest
            .access
            .sources
            .insert("Team/Skills".into(), rule(false, &[("laptop", true)]));
        manifest
            .access
            .skills
            .insert("review".into(), rule(true, &[]));
        manifest.access.mcp.insert(
            "cammcp".into(),
            rule(McpState::Hidden, &[("laptop", McpState::Off)]),
        );
        manifest.validate().unwrap();

        let allowed = |c: &str| -> Vec<&str> {
            manifest
                .skills
                .iter()
                .filter(|s| manifest.access.skill_allowed(&s.id, &s.repo, c))
                .map(|s| s.id.as_str())
                .collect()
        };
        assert_eq!(allowed("laptop"), ["review", "deploy", "public"]);
        assert_eq!(allowed("server"), ["review", "public"]);
        assert!(!manifest.hashes_for("server").any(|h| h.starts_with('b')));
        assert!(manifest.hashes_for("laptop").any(|h| h.starts_with('b')));

        let settings = Settings {
            frame: json!({ "files": [
                { "path": "AGENTS.md" },
                { "path": "skills/review/SKILL.md", "skill": "review" },
                { "path": "skills/deploy/SKILL.md", "skill": "deploy" },
            ]}),
            access: manifest.access.clone(),
            sources: manifest
                .skills
                .iter()
                .map(|s| (s.id.clone(), s.repo.clone()))
                .collect(),
            ..Default::default()
        };
        let paths = |computer, shared| {
            let peer = Peer {
                computer,
                auth: false,
                shared,
                access: true,
            };
            let frame = settings.websocket_frame(&peer);
            let files = frame["files"].as_array().unwrap().iter();
            let paths: Vec<String> = files.map(|f| f["path"].as_str().unwrap().into()).collect();
            (paths, frame["mcp"].clone())
        };
        let (files, mcp) = paths("laptop", false);
        assert_eq!(files.len(), 3);
        assert_eq!(mcp, json!({ "cammcp": "off" }));
        let (files, mcp) = paths("server", false);
        assert_eq!(files, ["AGENTS.md", "skills/review/SKILL.md"]);
        assert_eq!(mcp, json!({ "cammcp": "hidden" }));
        // A sandbox reads shared files from its mount; it is only sent the
        // limited skills it may use.
        assert_eq!(paths("laptop", true).0, ["skills/deploy/SKILL.md"]);
        assert!(paths("sandbox: ci", true).0.is_empty());

        // Uninstalling a source drops its rules.
        manifest.skills.retain(|s| s.repo != "team/skills");
        manifest.access.retain_installed(&manifest.skills);
        assert!(manifest.access.sources.is_empty() && manifest.access.skills.is_empty());
        assert_eq!(manifest.access.mcp.len(), 1);
    }
}
