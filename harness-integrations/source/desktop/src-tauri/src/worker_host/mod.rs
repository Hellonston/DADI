mod accounts;
mod creator_owner;
pub mod credentials;
pub mod native_integration;
pub mod owner_cli;
mod owner_control;
mod request;
pub mod skill_capture;
mod skill_install;

use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

const LOCAL_USER: &str = "local";

#[derive(Default)]
pub struct WorkerHost(Mutex<()>);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Account {
    config_dir: String,
    profile_marker: Option<String>,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Registry {
    accounts: BTreeMap<String, Account>,
    #[serde(default)]
    revoked_accounts: std::collections::BTreeSet<String>,
    workspaces: BTreeMap<String, String>,
    #[serde(default)]
    projects: BTreeMap<String, String>,
    grants: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    secrets: BTreeMap<String, Vec<String>>,
}

fn home(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(std::env::var_os("HARNESS_HOME")
        .map(PathBuf::from)
        .unwrap_or(
            app.path()
                .app_data_dir()
                .map_err(|e| e.to_string())?
                .join("harness-link"),
        ))
}

fn identifier(value: &str) -> Result<(), String> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Invalid identifier".into());
    }
    Ok(())
}

fn read_registry(path: &Path) -> Result<Registry, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "Invalid worker registry".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Registry::default()),
        Err(e) => Err(e.to_string()),
    }
}

pub(crate) fn revoke_account(
    app: &AppHandle,
    provider: &str,
    account_id: &str,
) -> Result<(), String> {
    let state = app.state::<WorkerHost>();
    let _guard = state.0.lock().map_err(|_| "Worker registry unavailable")?;
    let home = home(app)?;
    let _lock = RegistryLock::acquire(&home)?;
    let path = home.join("worker-native-registry.json");
    let mut registry = read_registry(&path)?;
    let key = format!("{provider}:{account_id}");
    registry.accounts.remove(&key);
    registry.revoked_accounts.insert(key);
    write_registry(&path, &registry)?;
    Ok(())
}

pub(crate) struct RegistryLock(std::fs::File);
impl RegistryLock {
    pub(crate) fn acquire(home: &Path) -> Result<Self, String> {
        fs::create_dir_all(home).map_err(|e| e.to_string())?;
        let mut options = OpenOptions::new();
        options.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options
            .open(home.join("worker-native-registry.lock"))
            .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) } != 0 {
                return Err("Worker registry lock unavailable".into());
            }
        }
        Ok(Self(file))
    }
}
impl Drop for RegistryLock {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            unsafe {
                libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }
}

fn write_registry(path: &Path, registry: &Registry) -> Result<(), String> {
    write_registry_with_hook(path, registry, |_| Ok(()))
}

fn write_registry_with_hook(
    path: &Path,
    registry: &Registry,
    hook: impl Fn(&str) -> Result<(), String>,
) -> Result<(), String> {
    let directory = path.parent().ok_or("Invalid worker registry path")?;
    fs::create_dir_all(directory).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    let temporary = path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4().simple()));
    let result = (|| {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
        file.write_all(&serde_json::to_vec(registry).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        hook("before_rename")?;
        fs::rename(&temporary, path).map_err(|e| e.to_string())?;
        hook("after_rename")?;
        std::fs::File::open(directory)
            .and_then(|dir| dir.sync_all())
            .map_err(|e| e.to_string())?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

/// Owner UI assigns an existing provider account or workspace. The host never accepts paths from a worker.
#[tauri::command]
pub fn worker_host_assign(
    app: AppHandle,
    state: State<'_, WorkerHost>,
    assignment: Assignment,
    expected_host_id: Option<String>,
) -> Result<(), String> {
    if let Some(host_id) = scoped_remote(&app, expected_host_id.as_deref())? {
        request::proxy_for_host(
            app,
            "owner.assign".into(),
            serde_json::to_value(assignment).map_err(|_| "Invalid assignment")?,
            &host_id,
        )?;
        return Ok(());
    }
    let _guard = state.0.lock().map_err(|_| "Worker registry unavailable")?;
    let home = home(&app)?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    assign(&home, &data, assignment)
}

fn assign(home: &Path, data: &Path, assignment: Assignment) -> Result<(), String> {
    let _lock = RegistryLock::acquire(home)?;
    let path = home.join("worker-native-registry.json");
    let mut registry = read_registry(&path)?;
    match assignment {
        Assignment::Account {
            provider,
            account_id,
            enabled,
        } => {
            if provider != "claude" && provider != "codex" && provider != "omp" {
                return Err("Unsupported provider".into());
            }
            identifier(&account_id)?;
            if provider == "omp" && account_id != "default" {
                return Err("omp uses the default account".into());
            }
            let key = format!("{provider}:{account_id}");
            if enabled {
                let profile_marker = if account_id != "default" {
                    let profile =
                        crate::harness::provider_account_path_at(data, &provider, &account_id)?;
                    let mut link = profile.as_os_str().to_owned();
                    link.push(".link");
                    let link = PathBuf::from(link);
                    let marker = if link.exists() { link } else { profile };
                    if !marker.exists() {
                        return Err("Provider account does not exist".into());
                    }
                    Some(marker.to_string_lossy().into_owned())
                } else {
                    None
                };
                let dir = if provider == "omp" {
                    crate::dirs_home().map(PathBuf::from)
                } else {
                    crate::harness::provider_account_dir_at(data, &provider, Some(&account_id))?
                }
                .or_else(|| {
                    crate::dirs_home().map(|home| PathBuf::from(home).join(format!(".{provider}")))
                })
                .ok_or("Provider account directory unavailable")?;
                registry.revoked_accounts.remove(&key);
                registry.accounts.insert(
                    key,
                    Account {
                        config_dir: dir.to_string_lossy().into_owned(),
                        profile_marker,
                    },
                );
            } else {
                registry.accounts.remove(&key);
                registry.revoked_accounts.insert(key);
            }
        }
        Assignment::Workspace {
            worker_id,
            path: workspace,
            enabled,
        } => {
            identifier(&worker_id)?;
            if enabled {
                let canonical =
                    fs::canonicalize(workspace).map_err(|_| "Workspace is unavailable")?;
                if !canonical.is_dir() {
                    return Err("Workspace must be a directory".into());
                }
                registry
                    .workspaces
                    .insert(worker_id, canonical.to_string_lossy().into_owned());
            } else {
                registry.workspaces.insert(worker_id, String::new());
            }
        }
        Assignment::Project {
            project_id,
            path: project,
            enabled,
        } => {
            identifier(&project_id)?;
            if enabled {
                let canonical = fs::canonicalize(project).map_err(|_| "Project is unavailable")?;
                if !canonical.is_dir() {
                    return Err("Project must be a directory".into());
                }
                registry
                    .projects
                    .insert(project_id, canonical.to_string_lossy().into_owned());
            } else {
                registry.projects.remove(&project_id);
            }
        }
        Assignment::Secret {
            worker_id,
            integration_id,
            account_id,
            secret_ref,
            enabled,
        } => {
            for part in [&worker_id, &integration_id] {
                identifier(part)?;
            }
            crate::connectors::secrets::service_name(&secret_ref, &account_id)
                .map_err(|_| "Invalid secret slot")?;
            let key = format!("{worker_id}:{integration_id}:{account_id}:{secret_ref}");
            if enabled {
                registry.secrets.insert(key, Vec::new());
            } else {
                registry.secrets.remove(&key);
            }
        }
        Assignment::Grants { worker_id, grants } => {
            identifier(&worker_id)?;
            if grants.len() > 256 || grants.iter().any(|g| g.is_empty() || g.len() > 512) {
                return Err("Invalid worker grants".into());
            }
            registry.grants.insert(worker_id, grants);
        }
    }
    write_registry(&path, &registry)
}

#[tauri::command]
pub fn worker_host_assignments(
    app: AppHandle,
    state: State<'_, WorkerHost>,
    expected_host_id: Option<String>,
) -> Result<Value, String> {
    if let Some(host_id) = scoped_remote(&app, expected_host_id.as_deref())? {
        return request::proxy_for_host(app, "owner.assignments".into(), json!({}), &host_id);
    }
    let _guard = state.0.lock().map_err(|_| "Worker registry unavailable")?;
    assignments(&home(&app)?)
}

fn assignments(home: &Path) -> Result<Value, String> {
    let registry = read_registry(&home.join("worker-native-registry.json"))?;
    let accounts: Vec<Value> = registry
        .accounts
        .iter()
        .filter_map(|(key, account)| {
            if !Path::new(&account.config_dir).is_absolute() {
                return None;
            }
            if let Some(marker) = &account.profile_marker {
                if !Path::new(marker).is_absolute() || !Path::new(marker).exists() {
                    return None;
                }
                if marker.ends_with(".link")
                    && fs::read_to_string(marker).ok().as_deref().map(str::trim)
                        != Some(account.config_dir.as_str())
                {
                    return None;
                }
            }
            let (provider, account_id) = key.split_once(':')?;
            Some(json!({"provider":provider,"accountId":account_id}))
        })
        .collect();
    Ok(
        json!({"accounts":accounts,"workspaces":registry.workspaces,"projects":registry.projects,"grants":registry.grants,"secretAssignments":registry.secrets.keys().collect::<Vec<_>>()}),
    )
}

#[derive(Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Assignment {
    Account {
        provider: String,
        account_id: String,
        enabled: bool,
    },
    Workspace {
        worker_id: String,
        path: String,
        enabled: bool,
    },
    Project {
        project_id: String,
        path: String,
        enabled: bool,
    },
    Secret {
        worker_id: String,
        integration_id: String,
        account_id: String,
        secret_ref: String,
        enabled: bool,
    },
    Grants {
        worker_id: String,
        grants: Vec<String>,
    },
}

#[tauri::command(async)]
pub fn worker_host_request(
    app: AppHandle,
    action: String,
    input: Value,
    expected_host_id: Option<String>,
) -> Result<Value, String> {
    match expected_host_id {
        Some(host) => request::proxy_for_host(app, action, input, &host),
        None => request::proxy(app, action, input),
    }
}

pub(crate) fn scoped_remote(
    app: &AppHandle,
    expected: Option<&str>,
) -> Result<Option<String>, String> {
    match expected {
        Some("local") => Ok(None),
        Some(host) => {
            identifier(host)?;
            Ok(Some(host.into()))
        }
        None => request::selected_host(app),
    }
}

pub(crate) fn remote_selected(app: &AppHandle) -> Result<bool, String> {
    Ok(request::selected_host(app)?.is_some())
}
pub(crate) fn request_remote_status(app: AppHandle) -> Result<Value, String> {
    request::proxy(app, "host.status".into(), json!({}))
}
pub(crate) fn host_management_for(
    app: AppHandle,
    host_id: &str,
    action: &str,
    input: Value,
) -> Result<Value, String> {
    request::proxy_for_host(app, format!("host.{action}"), input, host_id)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workers_read_only_their_distinct_dotted_secret_slots() {
        use crate::connectors::secrets::{MemorySecretStore, SecretStore, SecretValue};
        let backend = MemorySecretStore::default();
        backend
            .set("mail.api", "owner", &SecretValue::new("first"))
            .unwrap();
        backend
            .set("mail", "api.owner", &SecretValue::new("second"))
            .unwrap();
        let mut registry = Registry::default();
        for (worker, account, secret_ref) in
            [("one", "owner", "mail.api"), ("two", "api.owner", "mail")]
        {
            registry
                .workspaces
                .insert(worker.into(), "/workspace".into());
            registry
                .grants
                .insert(worker.into(), vec!["mail@1:read".into()]);
            registry
                .secrets
                .insert(format!("{worker}:mail:{account}:{secret_ref}"), vec![]);
        }
        let req = |worker: &str, account: &str, secret_ref: &str| SecretRequest {
            token: String::new(),
            user_id: "local".into(),
            worker_id: worker.into(),
            integration_id: "mail".into(),
            account_id: account.into(),
            secret_ref: secret_ref.into(),
        };
        assert_eq!(
            read_authorized_secret(&registry, &backend, &req("one", "owner", "mail.api")).unwrap(),
            "first"
        );
        assert_eq!(
            read_authorized_secret(&registry, &backend, &req("two", "api.owner", "mail")).unwrap(),
            "second"
        );
        assert!(
            read_authorized_secret(&registry, &backend, &req("one", "api.owner", "mail")).is_err()
        );
    }

    #[test]
    fn interrupted_registry_replace_is_retryable() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("registry.json");
        let mut original = Registry::default();
        original.workspaces.insert("w".into(), "/old".into());
        write_registry(&path, &original).unwrap();
        let mut next = Registry::default();
        next.workspaces.insert("w".into(), "/new".into());
        for stage in ["before_rename", "after_rename"] {
            assert!(
                write_registry_with_hook(&path, &next, |step| if step == stage {
                    Err("injected".into())
                } else {
                    Ok(())
                })
                .is_err()
            );
            let expected = if stage == "before_rename" {
                "/old"
            } else {
                "/new"
            };
            assert_eq!(read_registry(&path).unwrap().workspaces["w"], expected);
        }
        write_registry(&path, &next).unwrap();
        write_registry(&path, &next).unwrap();
        assert_eq!(read_registry(&path).unwrap().workspaces["w"], "/new");
    }

    #[test]
    fn registry_round_trip_and_identifier_validation() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("native.json");
        let mut registry = Registry::default();
        registry.accounts.insert(
            "codex:default".into(),
            Account {
                config_dir: "/account".into(),
                profile_marker: None,
            },
        );
        write_registry(&path, &registry).unwrap();
        assert_eq!(
            read_registry(&path).unwrap().accounts["codex:default"].config_dir,
            "/account"
        );
        assert!(identifier("../bad").is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SecretRequest {
    token: String,
    user_id: String,
    worker_id: String,
    integration_id: String,
    account_id: String,
    secret_ref: String,
}

fn read_authorized_secret(
    registry: &Registry,
    backend: &dyn crate::connectors::secrets::SecretStore,
    request: &SecretRequest,
) -> Result<String, String> {
    for part in [&request.worker_id, &request.integration_id] {
        identifier(part)?;
    }
    crate::connectors::secrets::service_name(&request.secret_ref, &request.account_id)
        .map_err(|_| "Invalid secret slot")?;
    let key = format!(
        "{}:{}:{}:{}",
        request.worker_id, request.integration_id, request.account_id, request.secret_ref
    );
    let has_grant = registry
        .grants
        .get(&request.worker_id)
        .is_some_and(|grants| {
            let prefix = format!("{}@", request.integration_id);
            grants
                .iter()
                .any(|grant| grant.starts_with(&prefix) && grant.contains(':'))
        });
    if !registry.secrets.contains_key(&key)
        || !registry.workspaces.contains_key(&request.worker_id)
        || !has_grant
    {
        return Err("Secret access denied".into());
    }
    let secret = backend
        .get(&request.secret_ref, &request.account_id)
        .map_err(|_| "Secret store unavailable")?
        .ok_or("Secret unavailable")?;
    Ok(secret.expose().to_owned())
}

/// The host invokes this headless command with a private request on stdin.
/// A capability assignment and the host token are both required.
pub fn run_secret_broker() -> i32 {
    use std::io::Read;
    let result = (|| -> Result<String, String> {
        let home = std::env::var_os("HARNESS_HOME")
            .map(PathBuf::from)
            .ok_or("Host home unavailable")?;
        let mut input = String::new();
        std::io::stdin()
            .take(16_385)
            .read_to_string(&mut input)
            .map_err(|_| "Invalid broker request")?;
        if input.len() > 16_384 {
            return Err("Invalid broker request".into());
        }
        let request: SecretRequest =
            serde_json::from_str(&input).map_err(|_| "Invalid broker request")?;
        let token =
            fs::read_to_string(home.join("control-token")).map_err(|_| "Host token unavailable")?;
        let expected = token.trim().as_bytes();
        let supplied = request.token.as_bytes();
        let mut difference = expected.len() ^ supplied.len();
        for (a, b) in expected.iter().zip(supplied) {
            difference |= usize::from(a ^ b);
        }
        if expected.len() != 43 || difference != 0 || request.user_id != LOCAL_USER {
            return Err("Secret access denied".into());
        }
        let registry = read_registry(&home.join("worker-native-registry.json"))?;
        let backend = crate::connectors::secrets::select_backend(
            std::env::var("HARNESS_SECRET_BACKEND").ok().as_deref(),
            &std::env::var_os("HARNESS_SECRET_DIR")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join("connector-secrets")),
        )
        .map_err(|_| "Secret store unavailable")?;
        read_authorized_secret(&registry, backend.as_ref(), &request)
    })();
    match result {
        Ok(secret) => {
            println!("{}", serde_json::json!({"secret": secret}));
            0
        }
        Err(error) => {
            eprintln!("{error}");
            1
        }
    }
}
