use crate::{
    error::{AppError, Result},
    models::{KeyStatus, Provider, StorageBackend},
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

const SERVICE: &str = "edu.sjtu.coursestudio";

#[derive(Clone, Copy)]
pub enum Secret {
    Jcourse,
    Ai(Provider),
}

impl Secret {
    fn account(self) -> &'static str {
        match self {
            Self::Jcourse => "jcourse_api_key",
            Self::Ai(Provider::Deepseek) => "ai_api_key_deepseek",
            Self::Ai(Provider::Gemini) => "ai_api_key_gemini",
            Self::Ai(Provider::Custom) => "ai_api_key_custom",
        }
    }
}

pub struct Secrets {
    path: PathBuf,
    native: bool,
    file_lock: Mutex<()>,
}

impl Secrets {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            path: data_dir.join("secrets.json"),
            native: cfg!(any(target_os = "macos", target_os = "windows")),
            file_lock: Mutex::new(()),
        }
    }

    fn entry(&self, account: &str) -> Option<keyring::Entry> {
        if self.native {
            return keyring::Entry::new(SERVICE, account).ok();
        }
        None
    }

    fn read_file(&self) -> Result<BTreeMap<String, Option<String>>> {
        match fs::symlink_metadata(&self.path) {
            Ok(metadata) if !metadata.is_file() => return Err(AppError::Secrets),
            Ok(_) => (),
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(err) => return Err(err.into()),
        }
        let file = match File::open(&self.path) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(err) => return Err(err.into()),
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            if file.metadata()?.nlink() != 1 {
                return Err(AppError::Secrets);
            }
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        serde_json::from_reader(file).map_err(|_| AppError::Secrets)
    }

    fn write_file(&self, values: &BTreeMap<String, Option<String>>) -> Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let tmp = self
            .path
            .with_extension(format!("{}.tmp", uuid::Uuid::new_v4()));
        let mut file = options.open(&tmp)?;
        let result = (|| {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(fs::Permissions::from_mode(0o600))?;
            }
            serde_json::to_writer(&mut file, values).map_err(|_| AppError::Secrets)?;
            file.flush()?;
            file.sync_all()?;
            drop(file);
            fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(tmp);
        }
        result
    }

    fn read(&self, secret: Secret) -> Result<Option<(String, StorageBackend)>> {
        let _lock = self.file_lock.lock().map_err(|_| AppError::Secrets)?;
        let account = secret.account();
        // An entry on disk may be newer than the native entry after a keychain failure.
        if let Some(value) = self.read_file()?.remove(account) {
            return Ok(value.map(|key| (key, StorageBackend::File0600)));
        }
        Ok(self
            .entry(account)
            .and_then(|entry| entry.get_password().ok())
            .map(|key| (key, StorageBackend::Keychain)))
    }

    pub fn get(&self, secret: Secret) -> Result<Option<String>> {
        Ok(self.read(secret)?.map(|(key, _)| key))
    }

    pub fn redaction_keys(&self) -> Result<Vec<String>> {
        let slots = [
            Secret::Jcourse,
            Secret::Ai(Provider::Deepseek),
            Secret::Ai(Provider::Gemini),
            Secret::Ai(Provider::Custom),
        ];
        let mut keys = Vec::new();
        for secret in slots {
            if let Some(key) = self.get(secret)?.filter(|key| !key.is_empty()) {
                keys.push(key);
            }
        }
        keys.sort_by_key(|key| std::cmp::Reverse(key.len()));
        Ok(keys)
    }

    pub fn status(&self, secret: Secret) -> Result<KeyStatus> {
        Ok(match self.read(secret)? {
            Some((key, storage_backend)) => KeyStatus {
                configured: true,
                fingerprint: Some(fingerprint(&key)),
                storage_backend,
            },
            None => KeyStatus::default(),
        })
    }

    pub fn save(&self, secret: Secret, key: &str) -> Result<KeyStatus> {
        let _lock = self.file_lock.lock().map_err(|_| AppError::Secrets)?;
        let account = secret.account();
        let mut values = self.read_file()?;
        let storage_backend = if self
            .entry(account)
            .is_some_and(|entry| entry.set_password(key).is_ok())
        {
            if values.remove(account).is_some() {
                self.write_file(&values)?;
            }
            StorageBackend::Keychain
        } else {
            values.insert(account.to_owned(), Some(key.to_owned()));
            self.write_file(&values)?;
            StorageBackend::File0600
        };
        Ok(KeyStatus {
            configured: true,
            fingerprint: Some(fingerprint(key)),
            storage_backend,
        })
    }

    pub fn delete(&self, secret: Secret) -> Result<()> {
        let _lock = self.file_lock.lock().map_err(|_| AppError::Secrets)?;
        let account = secret.account();
        let mut values = self.read_file()?;
        if self.native
            && !self.entry(account).is_some_and(|entry| {
                matches!(
                    entry.delete_credential(),
                    Ok(()) | Err(keyring::Error::NoEntry)
                )
            })
        {
            // An unavailable keychain may still hold an older key. Suppress it on recovery.
            values.insert(account.to_owned(), None);
            self.write_file(&values)?;
        } else if values.remove(account).is_some() {
            self.write_file(&values)?;
        }
        Ok(())
    }
}

fn fingerprint(key: &str) -> String {
    hex::encode(&Sha256::digest(key.as_bytes())[..6])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn file_storage_fingerprint_permissions_and_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let secrets = Secrets {
            native: false,
            ..Secrets::new(dir.path())
        };
        let key = Secret::Jcourse;
        assert!(!secrets.status(key).unwrap().configured);
        assert_eq!(
            secrets.save(key, "abc").unwrap().fingerprint.as_deref(),
            Some("ba7816bf8f01")
        );
        secrets
            .save(Secret::Ai(Provider::Gemini), "gemini-test-key")
            .unwrap();
        assert_eq!(
            secrets.status(key).unwrap().storage_backend,
            StorageBackend::File0600
        );
        assert_eq!(secrets.get(key).unwrap().as_deref(), Some("abc"));
        assert_eq!(
            secrets.redaction_keys().unwrap(),
            ["gemini-test-key", "abc"]
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&secrets.path, fs::Permissions::from_mode(0o644)).unwrap();
            secrets.get(key).unwrap();
            assert_eq!(
                fs::metadata(&secrets.path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        secrets.delete(key).unwrap();
        assert_eq!(secrets.get(key).unwrap(), None);
        assert_eq!(
            secrets
                .get(Secret::Ai(Provider::Gemini))
                .unwrap()
                .as_deref(),
            Some("gemini-test-key")
        );
        assert_eq!(
            serde_json::to_value(StorageBackend::File0600).unwrap(),
            "file_0600"
        );
    }
}
