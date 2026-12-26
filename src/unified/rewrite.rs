#![allow(dead_code)]
use super::paths::{self, Platform};
use serde_json::Value;
pub(crate) struct Computer<'a> {
    pub seg: &'a str,
    pub platform: Platform,
}
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RewriteError {
    Conflict,
    Invalid,
}
pub(crate) fn split_project_id(v: &str) -> Option<(&str, &str)> {
    v.split_once('~')
}
fn path_key(k: &str) -> bool {
    matches!(
        k,
        "directory"
            | "canonical"
            | "cwd"
            | "worktree"
            | "root"
            | "from"
            | "path"
            | "file"
            | "location[directory]"
    )
}
fn id_key(k: &str) -> bool {
    matches!(k, "projectID" | "project" | "previous" | "adopted")
}
fn prefix(c: &Computer, s: &str) -> String {
    format!("{}~{}", c.seg, s)
}
fn unprefix(c: &Computer, s: &str) -> Result<String, RewriteError> {
    match split_project_id(s) {
        Some((seg, id)) if seg == c.seg => Ok(id.into()),
        Some(_) => Err(RewriteError::Conflict),
        None => Ok(s.into()),
    }
}
/// Percent-decoding (no `+` handling: for paths and URIs).
pub(crate) fn decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            if i + 2 >= b.len() {
                return None;
            }
            let h = (b[i + 1] as char).to_digit(16)?;
            let l = (b[i + 2] as char).to_digit(16)?;
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}
fn encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~:".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
fn uri_virtual(c: &Computer, s: &str) -> Option<String> {
    let p = decode(s.strip_prefix("file://")?)?;
    let p = if c.platform == Platform::Windows && p.as_bytes().get(2) == Some(&b':') {
        &p[1..]
    } else {
        &p
    };
    Some(format!(
        "file://{}",
        encode(&paths::to_virtual(c.seg, c.platform, p)?)
    ))
}
fn real_path(c: &Computer, s: &str) -> Result<String, RewriteError> {
    if !s.starts_with('/') {
        return Ok(s.into());
    }
    let (seg, rest) = paths::split_virtual(s).ok_or(RewriteError::Invalid)?;
    if seg != c.seg {
        return Err(RewriteError::Conflict);
    }
    paths::to_real(c.platform, rest).ok_or(RewriteError::Invalid)
}
fn real_uri(c: &Computer, s: &str) -> Result<String, RewriteError> {
    let Some(p) = s.strip_prefix("file://") else {
        return Ok(s.into());
    };
    let p = decode(p).ok_or(RewriteError::Invalid)?;
    if !p.starts_with('/') {
        return Ok(s.into());
    }
    let p = real_path(c, &p)?;
    let p = p.replace('\\', "/");
    let p = if c.platform == Platform::Windows && !p.starts_with('/') {
        format!("/{p}")
    } else {
        p
    };
    Ok(format!("file://{}", encode(&p)))
}
pub(crate) fn query_value_to_real(
    c: &Computer,
    key: &str,
    value: &str,
) -> Result<String, RewriteError> {
    if path_key(key) {
        real_path(c, value)
    } else if id_key(key) {
        unprefix(c, value)
    } else {
        Ok(value.into())
    }
}
fn map_strings(
    v: &mut Value,
    f: &mut impl FnMut(&str) -> Result<String, RewriteError>,
) -> Result<(), RewriteError> {
    match v {
        Value::String(s) => *s = f(s)?,
        Value::Array(a) => {
            for x in a {
                if let Value::String(s) = x {
                    *s = f(s)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}
fn walk(c: &Computer, v: &mut Value, forward: bool) -> Result<(), RewriteError> {
    match v {
        Value::Array(a) => {
            for x in a {
                walk(c, x, forward)?;
            }
        }
        Value::Object(o) => {
            let project = o.get("id").is_some_and(Value::is_string)
                && o.get("canonical").is_some_and(Value::is_string);
            let full = project && o.get("time").is_some_and(Value::is_object);
            let has_project_id = o.contains_key("projectID");
            if full && forward {
                let name = o
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        o.get("canonical")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim_end_matches(['/', '\\'])
                            .rsplit(['/', '\\'])
                            .next()
                            .unwrap_or("")
                            .to_string()
                    });
                o.insert("name".into(), Value::String(format!("{}-{name}", c.seg)));
            } else if project && !forward {
                if let Some(Value::String(name)) = o.get_mut("name") {
                    if let Some(n) = name.strip_prefix(&format!("{}-", c.seg)) {
                        *name = n.to_owned();
                    }
                }
            }
            // Tagged errors repeat their path inside `message`; map it there too.
            let error_paths: Vec<(String, String)> = if o.get("_tag").is_some_and(Value::is_string)
                && o.get("message").is_some_and(Value::is_string)
            {
                o.iter()
                    .filter(|(k, _)| path_key(k))
                    .filter_map(|(_, v)| v.as_str())
                    .filter(|s| !s.is_empty())
                    .filter_map(|s| {
                        let mapped = if forward {
                            paths::to_virtual(c.seg, c.platform, s)?
                        } else {
                            real_path(c, s).ok()?
                        };
                        (mapped != s).then(|| (s.to_owned(), mapped))
                    })
                    .collect()
            } else {
                Vec::new()
            };
            if let Some(Value::String(message)) = o.get_mut("message") {
                for (from, to) in &error_paths {
                    *message = message.replace(from.as_str(), to);
                }
            }
            for (k, x) in o.iter_mut() {
                if path_key(k) || k == "sandboxes" {
                    map_strings(x, &mut |s| {
                        if forward {
                            Ok(paths::to_virtual(c.seg, c.platform, s).unwrap_or_else(|| s.into()))
                        } else {
                            real_path(c, s)
                        }
                    })?;
                } else if k == "uri" {
                    if let Value::String(s) = x {
                        *s = if forward {
                            uri_virtual(c, s).unwrap_or_else(|| s.clone())
                        } else {
                            real_uri(c, s)?
                        };
                    }
                } else if k == "projectID"
                    || (has_project_id && matches!(k.as_str(), "previous" | "adopted"))
                    || (project && k == "id")
                {
                    map_strings(x, &mut |s| {
                        if forward {
                            Ok(prefix(c, s))
                        } else {
                            unprefix(c, s)
                        }
                    })?;
                }
                walk(c, x, forward)?;
            }
        }
        _ => {}
    }
    Ok(())
}
pub(crate) fn to_virtual(c: &Computer, value: &mut Value) {
    let _ = walk(c, value, true);
}
pub(crate) fn to_real(c: &Computer, value: &mut Value) -> Result<(), RewriteError> {
    walk(c, value, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn shapes() {
        let c = Computer {
            seg: "pc",
            platform: Platform::Posix,
        };
        let mut v = json!({"id":"evt", "type":"session.created", "data":{"projectID":"p", "location":{"directory":"/home/u"},"path":"relative", "text":"/home/u"},"location":{"directory":"/home/u"}});
        let original = v.clone();
        to_virtual(&c, &mut v);
        assert_eq!(v["data"]["projectID"], "pc~p");
        assert_eq!(v["data"]["text"], "/home/u");
        to_real(&c, &mut v).unwrap();
        assert_eq!(v, original);
    }
    #[test]
    fn error_message_paths() {
        let c = Computer {
            seg: "pc",
            platform: Platform::Windows,
        };
        let mut v = json!({"_tag":"FileNotFoundError","message":"File not found: C:\\Users\\a\\x","path":"C:\\Users\\a\\x"});
        to_virtual(&c, &mut v);
        assert_eq!(v["message"], "File not found: /pc/C:/Users/a/x");
        assert_eq!(v["path"], "/pc/C:/Users/a/x");
    }
    #[test]
    fn windows_uri_conflict() {
        let c = Computer {
            seg: "pc",
            platform: Platform::Windows,
        };
        let mut v = json!({"uri":"file:///C:/Users/a%20b", "directory":"C:\\Users\\a b"});
        let old = v.clone();
        to_virtual(&c, &mut v);
        to_real(&c, &mut v).unwrap();
        assert_eq!(v, old);
        assert_eq!(
            query_value_to_real(&c, "path", "/other/C:/x"),
            Err(RewriteError::Conflict)
        );
    }
    #[test]
    fn captured_turn() {
        let c = Computer {
            seg: "pc",
            platform: Platform::Posix,
        };
        let mut v: Value = serde_json::from_str(include_str!(
            "../../deploy/sandbox/vscode-opencode/test/fixtures/oc267-turn.json"
        ))
        .unwrap();
        let old = v.clone();
        to_virtual(&c, &mut v);
        to_real(&c, &mut v).unwrap();
        assert_eq!(v, old);
    }
}
