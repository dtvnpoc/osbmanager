use crate::{
    auth,
    settings::{digest_valid, FileEntry, MIB},
    ApiError, Result,
};
use axum::http::StatusCode;
use chacha20poly1305::{
    aead::{Aead, AeadCore, OsRng, Payload},
    KeyInit, XChaCha20Poly1305, XNonce,
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub struct Vault {
    cipher: XChaCha20Poly1305,
    blobs: PathBuf,
}

fn private_write(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let mut opts = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.create_new(true).write(true).open(path)?;
    file.write_all(data)?;
    file.sync_all()
}

fn storage_error(_: std::io::Error) -> ApiError {
    ApiError::internal("Sync storage operation failed")
}

impl Vault {
    pub fn open(dir: &Path) -> std::result::Result<Self, Box<dyn std::error::Error>> {
        let path = dir.join("secret.key");
        let key = match std::env::var("OSB_SECRET_KEY")
            .ok()
            .filter(|s| !s.is_empty())
        {
            Some(k) => k,
            None if path.try_exists()? => fs::read_to_string(path)?,
            None => {
                let key = auth::random_token();
                private_write(&path, key.as_bytes())?;
                key
            }
        };
        let key = hex::decode(key.trim())?;
        let cipher =
            XChaCha20Poly1305::new_from_slice(&key).map_err(|_| "Expected a 32-byte sync key")?;
        let blobs = dir.join("blobs");
        fs::create_dir_all(&blobs)?;
        Ok(Self { cipher, blobs })
    }

    pub fn seal(&self, label: &str, bytes: &[u8]) -> Result<Vec<u8>> {
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let mut out = nonce.to_vec();
        out.extend(
            self.cipher
                .encrypt(
                    &nonce,
                    Payload {
                        msg: bytes,
                        aad: label.as_bytes(),
                    },
                )
                .map_err(|_| ApiError::internal("Could not protect sync data"))?,
        );
        Ok(out)
    }

    pub fn unseal(&self, label: &str, data: &[u8]) -> Result<Vec<u8>> {
        let error = || ApiError::internal("Cannot read sync data; check secret key");
        let (nonce, msg) = data.split_at_checked(24).ok_or_else(error)?;
        self.cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg,
                    aad: label.as_bytes(),
                },
            )
            .map_err(|_| error())
    }

    fn path(&self, hash: &str) -> Result<PathBuf> {
        if !digest_valid(hash) {
            return Err(ApiError::bad_request("Invalid file digest"));
        }
        Ok(self.blobs.join(&hash[..2]).join(hash))
    }

    pub fn read(&self, hash: &str) -> Result<Vec<u8>> {
        let data = fs::read(self.path(hash)?).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                ApiError::new(StatusCode::NOT_FOUND, "File not found")
            } else {
                storage_error(e)
            }
        })?;
        let bytes = self.unseal(hash, &data)?;
        if bytes.len() > MIB || hex::encode(Sha256::digest(&bytes)) != hash {
            return Err(ApiError::internal("Invalid file digest"));
        }
        Ok(bytes)
    }

    pub fn store(&self, bytes: &[u8]) -> Result<FileEntry> {
        if bytes.len() > MIB {
            return Err(ApiError::bad_request("File exceeds 1 MiB"));
        }
        let hash = hex::encode(Sha256::digest(bytes));
        let path = self.path(&hash)?;
        if !path.is_file() {
            let parent = path.parent().unwrap();
            fs::create_dir_all(parent).map_err(storage_error)?;
            let tmp = path.with_extension(uuid::Uuid::new_v4().to_string());
            let data = self.seal(&hash, bytes)?;
            let write = || private_write(&tmp, &data).and_then(|_| fs::rename(&tmp, &path));
            // Cleanup may have removed an empty shard folder in between.
            let written = write().or_else(|_| {
                let _ = fs::remove_file(&tmp);
                fs::create_dir_all(parent).and_then(|_| write())
            });
            if let Err(e) = written {
                let _ = fs::remove_file(&tmp);
                if !path.is_file() {
                    return Err(storage_error(e));
                }
            }
        } else {
            // A fresh preview may reuse a previously unreferenced blob.
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .and_then(|f| f.set_modified(std::time::SystemTime::now()))
                .map_err(storage_error)?;
        }
        Ok(FileEntry {
            path: String::new(),
            sha256: hash,
            size: bytes.len(),
            binary: bytes.iter().take(8192).any(|b| *b == 0) || std::str::from_utf8(bytes).is_err(),
        })
    }

    /// Deletes blobs nothing references that are over a day old (previews and
    /// pulls in progress use younger ones), and shard folders left empty.
    pub fn prune(&self, keep: &HashSet<String>) -> std::io::Result<usize> {
        let old = |meta: &fs::Metadata, secs: u64| {
            meta.modified()
                .ok()
                .and_then(|m| m.elapsed().ok())
                .is_some_and(|d| d.as_secs() > secs)
        };
        let mut removed = 0;
        for prefix in fs::read_dir(&self.blobs)? {
            let prefix = prefix?;
            if !prefix.file_type()?.is_dir() {
                continue;
            }
            let mut left = 0;
            for file in fs::read_dir(prefix.path())? {
                let file = file?;
                let hash = file.file_name().to_string_lossy().into_owned();
                if digest_valid(&hash) && !keep.contains(&hash) && old(&file.metadata()?, 86400) {
                    fs::remove_file(file.path())?;
                    removed += 1;
                } else {
                    left += 1;
                }
            }
            // Only folders untouched for an hour, so a store that just made
            // one is not raced; a later run removes the rest.
            if left == 0 && old(&prefix.metadata()?, 3600) {
                let _ = fs::remove_dir(prefix.path());
            }
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, SystemTime};

    fn age(path: &Path, secs: u64) {
        let when = SystemTime::now() - Duration::from_secs(secs);
        fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_modified(when)
            .unwrap();
    }

    #[test]
    fn prune_removes_old_unused_blobs_and_their_empty_folders() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::open(dir.path()).unwrap();
        let kept = vault.store(b"kept").unwrap().sha256;
        let old = vault.store(b"old").unwrap().sha256;
        let fresh = vault.store(b"fresh").unwrap().sha256;
        for hash in [&kept, &old] {
            age(&vault.path(hash).unwrap(), 2 * 86400);
        }
        let shard = |h: &str| dir.path().join("blobs").join(&h[..2]);
        // An empty folder from an earlier run, old enough to go.
        let stale = dir.path().join("blobs").join("zz");
        fs::create_dir(&stale).unwrap();
        let mut keep = HashSet::new();
        keep.insert(kept.clone());

        // Folder times only count once a run finds them empty; age them now.
        let removed = vault.prune(&keep).unwrap();
        assert_eq!(removed, 1);
        assert!(vault.read(&kept).is_ok());
        assert!(vault.read(&fresh).is_ok(), "younger than a day stays");
        assert!(vault.read(&old).is_err());
        assert!(stale.exists(), "a new empty folder waits an hour");

        let dir_age = |p: &Path| {
            let f = fs::File::open(p).unwrap();
            f.set_modified(SystemTime::now() - Duration::from_secs(7200))
                .unwrap();
        };
        dir_age(&stale);
        if shard(&old) != shard(&kept) && shard(&old) != shard(&fresh) {
            dir_age(&shard(&old));
        }
        vault.prune(&keep).unwrap();
        assert!(!stale.exists());
        if shard(&old) != shard(&kept) && shard(&old) != shard(&fresh) {
            assert!(!shard(&old).exists());
        }
        // Storing into a removed shard folder works.
        assert_eq!(vault.store(b"old").unwrap().sha256, old);
        assert!(vault.read(&old).is_ok());
    }
}
