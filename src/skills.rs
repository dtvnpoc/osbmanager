use crate::{
    settings::{is_safe_config_path, FileEntry, Skill, MIB},
    ApiError, Result,
};
use axum::http::StatusCode;
use flate2::read::GzDecoder;
use serde_json::{json, Value};
use std::{collections::BTreeMap, io::Read, time::Duration};

pub struct Resolved {
    pub repo: String,
    pub commit: String,
    pub reference: String,
    pub skills: Vec<Skill>,
    pub errors: Vec<Value>,
}

fn source_parts(source: &str, reference: Option<&str>) -> Result<(String, String, String)> {
    let bad = || ApiError::bad_request("Use owner/repo or a GitHub repository URL and valid ref");
    let source = source.trim().trim_end_matches('/');
    let mut parts = source
        .strip_prefix("https://github.com/")
        .unwrap_or(source)
        .split('/');
    let owner = parts.next().ok_or_else(bad)?;
    let repo = parts.next().ok_or_else(bad)?.trim_end_matches(".git");
    let valid = |s: &str| {
        !s.is_empty()
            && !matches!(s, "." | "..")
            && s.len() <= 100
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    };
    if !valid(owner) || !valid(repo) {
        return Err(bad());
    }
    let branch = match parts.next() {
        Some("tree") => parts.next().ok_or_else(bad)?,
        None => "HEAD",
        _ => return Err(bad()),
    };
    let branch = reference.unwrap_or(branch);
    let sub = parts.collect::<Vec<_>>().join("/");
    if branch.len() > 200
        || branch.contains("..")
        || !branch.split('/').all(valid)
        || (!sub.is_empty() && !is_safe_config_path(&sub))
    {
        return Err(bad());
    }
    Ok((format!("{owner}/{repo}"), branch.into(), sub))
}

fn download_error() -> ApiError {
    ApiError::new(StatusCode::BAD_GATEWAY, "Could not download from GitHub")
}

async fn download(endpoint: &str, accept: &str, max: usize) -> Result<Vec<u8>> {
    let client = reqwest::Client::builder()
        .user_agent("osbmanager")
        .https_only(true)
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() < 3
                && attempt.url().host_str() == Some("codeload.github.com")
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        }))
        .build()
        .map_err(|_| download_error())?;
    let mut request = client
        .get(format!("https://api.github.com/repos/{endpoint}"))
        .header("Accept", accept);
    if let Ok(token) = std::env::var("OSB_GITHUB_TOKEN") {
        if !token.is_empty() {
            request = request.bearer_auth(token);
        }
    }
    let mut response = request.send().await.map_err(|_| download_error())?;
    match response.status().as_u16() {
        200 => (),
        404 => {
            return Err(ApiError::new(
                StatusCode::NOT_FOUND,
                "Repository or ref not found",
            ))
        }
        403 | 429 => {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "GitHub access denied or rate limited; check OSB_GITHUB_TOKEN",
            ))
        }
        _ => return Err(download_error()),
    }
    let mut bytes = vec![];
    while let Some(chunk) = response.chunk().await.map_err(|_| download_error())? {
        if bytes.len() + chunk.len() > max {
            return Err(ApiError::bad_request("GitHub response exceeds limit"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub async fn latest(repo: &str, reference: &str) -> Result<String> {
    let (repo, branch, _) = source_parts(repo, Some(reference))?;
    let bytes = download(
        &format!("{repo}/commits/{branch}"),
        "application/vnd.github.sha",
        1024,
    )
    .await?;
    let sha = String::from_utf8(bytes)
        .map_err(|_| download_error())?
        .trim()
        .to_owned();
    if sha.len() != 40 || !sha.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(download_error());
    }
    Ok(sha)
}

pub async fn resolve(
    source: &str,
    reference: Option<&str>,
    store: impl Fn(&[u8]) -> Result<FileEntry> + Send + 'static,
) -> Result<Resolved> {
    let (repo, reference, sub) = source_parts(source, reference)?;
    let commit = latest(&repo, &reference).await?;
    let bytes = download(
        &format!("{repo}/tarball/{commit}"),
        "application/vnd.github+json",
        100 * MIB,
    )
    .await?;
    tokio::task::spawn_blocking(move || {
        let mut result = Resolved {
            repo,
            reference,
            commit,
            skills: vec![],
            errors: vec![],
        };
        discover(&mut result, &bytes, &sub, store)?;
        Ok(result)
    })
    .await
    .map_err(|_| download_error())?
}

fn field(text: &str, key: &str) -> Option<String> {
    let mut lines = text.lines();
    if lines.next()?.trim() != "---" {
        return None;
    }
    let mut fields = lines.take_while(|s| s.trim() != "---");
    let value = fields
        .find_map(|s| s.strip_prefix(key)?.strip_prefix(':'))?
        .trim();
    let value = if value.starts_with(['|', '>']) {
        fields
            .take_while(|s| s.starts_with(' ') || s.is_empty())
            .map(str::trim)
            .collect::<Vec<_>>()
            .join(if value.starts_with('|') { "\n" } else { " " })
    } else {
        value.trim_matches(['\'', '"']).to_string()
    };
    (!value.is_empty()).then(|| value.chars().take(2048).collect())
}

// No archive member is extracted to disk. Store only regular files inside
// discovered skills and always construct destination paths from validated IDs.
fn discover(
    result: &mut Resolved,
    bytes: &[u8],
    sub: &str,
    store: impl Fn(&[u8]) -> Result<FileEntry>,
) -> Result<()> {
    let invalid = |_| ApiError::bad_request("Invalid or oversized GitHub archive");
    let mut decoder = GzDecoder::new(bytes).take((300 * MIB + 1) as u64);
    let mut files = BTreeMap::new();
    let mut roots = Vec::<String>::new();
    let mut tar = tar::Archive::new(&mut decoder);
    for (index, entry) in tar.entries().map_err(invalid)?.enumerate() {
        if index >= 50000 {
            return Err(ApiError::bad_request("Too many archive entries"));
        }
        let mut entry = entry.map_err(invalid)?;
        if !entry.header().entry_type().is_file() {
            continue;
        }
        let raw = entry.path_bytes();
        let Ok(path) = std::str::from_utf8(&raw) else {
            continue;
        };
        let Some((_, path)) = path.split_once('/') else {
            continue;
        };
        if !is_safe_config_path(path)
            || !(sub.is_empty() || path.strip_prefix(sub).is_some_and(|p| p.starts_with('/')))
        {
            continue;
        }
        let path = path.to_string();
        if path.rsplit('/').next() == Some("SKILL.md")
            && path[sub.len()..]
                .trim_start_matches('/')
                .matches('/')
                .count()
                <= 8
        {
            roots.push(path.strip_suffix("SKILL.md").unwrap().to_string());
        }
        let data = if entry.size() <= MIB as u64 {
            let mut data = vec![];
            entry.read_to_end(&mut data).map_err(invalid)?;
            Some(data)
        } else {
            None
        };
        if files.insert(path, data).is_some() {
            return Err(ApiError::bad_request("Duplicate archive path"));
        }
    }
    if decoder.limit() == 0 || roots.len() > 1000 {
        return Err(ApiError::bad_request("Archive exceeds limits"));
    }
    roots.sort();
    let mut top: Vec<String> = vec![];
    for root in roots {
        if !top.last().is_some_and(|parent| root.starts_with(parent)) {
            top.push(root);
        }
    }
    let repo_id = result.repo.split('/').next_back().unwrap();
    let mut ids = BTreeMap::new();
    let candidates: Vec<_> = top
        .into_iter()
        .map(|root| {
            let path = root.trim_end_matches('/');
            let id = if path.is_empty() {
                repo_id
            } else {
                path.rsplit('/').next().unwrap()
            }
            .to_owned();
            *ids.entry(id.to_ascii_lowercase()).or_insert(0) += 1;
            (id, root)
        })
        .collect();
    for (id, root) in candidates {
        let path = root.trim_end_matches('/').to_string();
        let members: Vec<_> = files
            .range(root.clone()..)
            .take_while(|(p, _)| p.starts_with(&root))
            .collect();
        let size = members
            .iter()
            .map(|(_, d)| d.as_ref().map_or(MIB + 1, Vec::len))
            .sum::<usize>();
        let error = if id.len() > 64
            || !id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            || !is_safe_config_path(&id)
        {
            Some("Invalid skill ID")
        } else if ids[&id.to_ascii_lowercase()] > 1 {
            Some("Duplicate skill ID")
        } else if members.len() > 500
            || size > 10 * MIB
            || members.iter().any(|(p, d)| {
                d.is_none() || !is_safe_config_path(&format!("skills/{id}/{}", &p[root.len()..]))
            })
        {
            Some("Skill exceeds sync limits")
        } else {
            None
        };
        if let Some(reason) = error {
            result.errors.push(json!({
                "id": id, "path": path, "size": size, "files": members.len(),
                "error": reason, "installed": false, "update": false,
                "name": null, "description": null,
            }));
            continue;
        }
        let text = std::str::from_utf8(files[&format!("{root}SKILL.md")].as_ref().unwrap())
            .unwrap_or_default();
        let mut entries = vec![];
        for (p, data) in members {
            let mut file = store(data.as_ref().unwrap())?;
            file.path = p[root.len()..].to_owned();
            entries.push(file);
        }
        result.skills.push(Skill {
            id,
            path,
            files: entries,
            size,
            updated_at: 0,
            name: field(text, "name"),
            description: field(text, "description"),
            repo: result.repo.clone(),
            reference: result.reference.clone(),
            commit: result.commit.clone(),
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_selected_skill_tree_is_packaged() {
        let dir = tempfile::tempdir().unwrap();
        let vault = crate::vault::Vault::open(dir.path()).unwrap();
        let mut archive = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        for (path, data) in [
            (
                "repo-sha/skills/engineering/review/SKILL.md",
                "---\nname: Review\ndescription: Check the patch\n---\n",
            ),
            (
                "repo-sha/skills/engineering/review/assets/icon.bin",
                "\0binary",
            ),
            (
                "repo-sha/skills/engineering/review/node_modules/x",
                "excluded",
            ),
            ("repo-sha/skills/other/SKILL.md", "another skill"),
        ] {
            let mut h = tar::Header::new_gnu();
            h.set_size(data.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            archive.append_data(&mut h, path, data.as_bytes()).unwrap();
        }
        let bytes = archive.into_inner().unwrap().finish().unwrap();
        let mut result = Resolved {
            repo: "org/repo".into(),
            reference: "HEAD".into(),
            commit: "1".repeat(40),
            skills: vec![],
            errors: vec![],
        };
        discover(&mut result, &bytes, "skills/engineering/review", |b| {
            vault.store(b)
        })
        .unwrap();
        assert_eq!(result.skills.len(), 1);
        let s = &result.skills[0];
        assert_eq!(s.id, "review");
        assert_eq!(s.name.as_deref(), Some("Review"));
        assert_eq!(s.files.len(), 2);
        assert!(s
            .files
            .iter()
            .any(|f| f.binary && f.path == "assets/icon.bin"));
    }
    #[test]
    fn github_sources_only() {
        assert_eq!(
            source_parts(
                "https://github.com/mattpocock/skills/tree/main/skills/engineering",
                None
            )
            .unwrap(),
            (
                "mattpocock/skills".into(),
                "main".into(),
                "skills/engineering".into()
            )
        );
        for bad in [
            "https://localhost/a/b",
            "a/b/tree/../x",
            "a/b.git?query",
            "a/../tree/main",
        ] {
            assert!(source_parts(bad, None).is_err());
        }
        assert_eq!(
            field("---\ndescription: >\n  one\n  two\n---", "description").unwrap(),
            "one two"
        );
    }
}
