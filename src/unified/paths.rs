#![allow(dead_code)]

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Platform {
    Posix,
    Windows,
}

pub(crate) fn platform_of(location: &str) -> Platform {
    if is_absolute(Platform::Windows, location) {
        Platform::Windows
    } else {
        Platform::Posix
    }
}

pub(crate) fn segment_base(name: &str) -> String {
    let mut s = String::new();
    for c in name.chars() {
        let c = if c.is_ascii_alphanumeric() || "._-".contains(c) {
            c
        } else {
            '-'
        };
        if c != '-' || !s.ends_with('-') {
            s.push(c);
        }
    }
    let mut s = s
        .trim_matches(['-', '.'])
        .chars()
        .take(48)
        .collect::<String>();
    s = s.trim_matches(['-', '.']).to_string();
    if s.is_empty() {
        s = "computer".into();
    }
    if s.eq_ignore_ascii_case("UNC") || s.eq_ignore_ascii_case(".osb-tmp") || s == "." || s == ".."
    {
        s.push_str("-2");
    }
    s
}

pub(crate) fn is_absolute(platform: Platform, s: &str) -> bool {
    match platform {
        Platform::Posix => s.starts_with('/'),
        Platform::Windows => {
            let b = s.as_bytes();
            (b.len() >= 3
                && b[0].is_ascii_alphabetic()
                && b[1] == b':'
                && (b[2] == b'/' || b[2] == b'\\'))
                || s.starts_with("\\\\")
        }
    }
}

pub(crate) fn to_virtual(seg: &str, platform: Platform, real: &str) -> Option<String> {
    if !is_absolute(platform, real) {
        return None;
    }
    let p = real.replace('\\', "/");
    match platform {
        Platform::Posix => {
            if real == "/" {
                Some(format!("/{seg}"))
            } else {
                Some(format!("/{seg}{real}"))
            }
        }
        Platform::Windows => {
            if let Some(unc) = p.strip_prefix("//") {
                Some(format!("/{seg}/UNC/{unc}"))
            } else {
                Some(format!("/{seg}/{p}"))
            }
        }
    }
}

pub(crate) fn split_virtual(virt: &str) -> Option<(&str, &str)> {
    if virt.contains('\0') {
        return None;
    }
    let v = virt.strip_prefix('/')?;
    let (seg, rest) = match v.find('/') {
        Some(i) => (&v[..i], &v[i..]),
        None => (v, ""),
    };
    if seg.is_empty() {
        None
    } else {
        Some((seg, rest))
    }
}

pub(crate) fn to_real(platform: Platform, rest: &str) -> Option<String> {
    if rest.contains('\0') {
        return None;
    }
    match platform {
        Platform::Posix => {
            if rest.is_empty() {
                Some("/".into())
            } else if rest.starts_with('/') {
                Some(rest.into())
            } else {
                None
            }
        }
        Platform::Windows => {
            let r = rest.strip_prefix('/')?;
            if let Some(unc) = r.strip_prefix("UNC/") {
                let unc = unc.replace('/', "\\");
                if unc.split('\\').filter(|s| !s.is_empty()).count() < 2 {
                    return None;
                }
                return Some(format!("\\\\{unc}"));
            }
            let b = r.as_bytes();
            if b.len() < 2
                || !b[0].is_ascii_alphabetic()
                || b[1] != b':'
                || (b.len() > 2 && b[2] != b'/' && b[2] != b'\\')
            {
                return None;
            }
            let mut p = r.replace('/', "\\");
            if p.len() == 2 {
                p.push('\\');
            }
            Some(p)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn roundtrips() {
        for (p, s) in [
            (Platform::Posix, "/home/u/é x/"),
            (Platform::Posix, "/"),
            (Platform::Windows, "C:\\"),
            (Platform::Windows, "d:\\Users\\é x\\"),
            (Platform::Windows, "\\\\srv\\sh\\x"),
        ] {
            let v = to_virtual("pc", p, s).unwrap();
            assert_eq!(to_real(p, split_virtual(&v).unwrap().1).unwrap(), s);
        }
    }
    #[test]
    fn rejects() {
        assert!(to_virtual("pc", Platform::Posix, "foo").is_none());
        assert!(split_virtual("").is_none());
        assert!(to_real(Platform::Windows, "").is_none());
        assert!(to_real(Platform::Windows, "/foo").is_none());
    }
}
