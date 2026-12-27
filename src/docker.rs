//! Docker Engine API client for sandbox containers.
//!
//! The manager talks to the engine directly over its unix socket (named pipe
//! on Windows) with bollard. No `docker` CLI is spawned and no shell is
//! involved, so container settings are typed values rather than arguments.

use crate::{ApiError, Result};
use axum::http::StatusCode;
use bollard::{
    body_full,
    errors::Error as DockerError,
    models::{
        ContainerCreateBody, EndpointSettings, HostConfig, Mount, MountBindOptions, MountType,
        NetworkConnectRequest, NetworkCreateRequest, NetworkDisconnectRequest, RestartPolicy,
        RestartPolicyNameEnum,
    },
    query_parameters::{
        BuildImageOptionsBuilder, CreateContainerOptionsBuilder, CreateImageOptionsBuilder,
        InspectImageOptions, ListContainersOptionsBuilder, LogsOptionsBuilder,
        RemoveContainerOptionsBuilder, RemoveVolumeOptionsBuilder, StopContainerOptionsBuilder,
        UploadToContainerOptionsBuilder,
    },
    Docker, API_DEFAULT_VERSION,
};
use futures_util::StreamExt;
use std::{collections::HashMap, path::Path};

/// Label carried by every container this manager creates.
pub const LABEL_MANAGED: &str = "osb.managed";
pub const LABEL_SANDBOX: &str = "osb.sandbox";
pub const LABEL_CLIENT: &str = "osb.client";
/// Set on Docker-in-Docker sandboxes, so `sandbox_states` can report it.
pub const LABEL_DOCKER: &str = "osb.docker";

/// Image label: the image has openvscode-server.
pub const LABEL_CODE: &str = "osb.code";
/// Container label: the manager started this container with a VS Code token.
pub const LABEL_CODE_PORT: &str = "osb.code.port";
/// Port VS Code listens on inside the container, on the sandbox's own bridge.
pub const CODE_PORT: u16 = 3000;
/// Environment variable with VS Code's connection token.
pub const CODE_TOKEN_ENV: &str = "OSB_CODE_TOKEN";

/// Name of the manager on every sandbox bridge. The manager sets it when it
/// joins, so its container name and hostname can be anything.
pub const MANAGER_ALIAS: &str = "osb-manager";

/// Where a sandbox's VS Code listens and the token it expects.
#[derive(Clone, Debug)]
pub struct CodeTarget {
    pub address: String,
    pub token: String,
}

/// A sandbox container's state as the engine reports it.
#[derive(Clone, Debug)]
pub struct RuntimeState {
    /// `running`, `exited`, ...
    pub state: String,
    /// Made from an image with VS Code and started with a token for it.
    pub code: bool,
}

fn has_code(labels: &HashMap<String, String>) -> bool {
    labels.contains_key(LABEL_CODE) && labels.contains_key(LABEL_CODE_PORT)
}

/// The manager's own container when it can join sandbox bridges, or `None`
/// when it runs on the host.
///
/// Docker and Podman bind-mount `/etc/hostname` from a per-container
/// directory, so this does not depend on the container name or hostname.
/// If that mount is not visible, a Docker container still gets its ID as the
/// default hostname. Host and shared network modes cannot join a bridge, so
/// they count as host.
pub async fn manager_container() -> Option<String> {
    let id = std::fs::read_to_string("/proc/self/mountinfo")
        .ok()
        .and_then(|mounts| container_id(&mounts))
        .or_else(|| {
            let in_docker = Path::new("/.dockerenv").exists();
            in_docker.then(|| std::env::var("HOSTNAME").ok()).flatten()
        })?;
    let Ok(engine) = Engine::connect().await else {
        // Docker may come up later; a container ID from the mount is enough.
        return (id.len() == 64).then_some(id);
    };
    let info = engine.docker.inspect_container(&id, None).await.ok()?;
    let mode = info.host_config.and_then(|host| host.network_mode);
    let shared = mode.is_some_and(|m| m == "host" || m.starts_with("container:"));
    if shared {
        return None;
    }
    info.id
}

fn container_id(mountinfo: &str) -> Option<String> {
    mountinfo.lines().find_map(|line| {
        // Fields 4 and 5 are the mount source and the mount point.
        let fields: Vec<&str> = line.split(' ').collect();
        if fields.get(4) != Some(&"/etc/hostname") {
            return None;
        }
        let (_, rest) = fields.get(3)?.rsplit_once("containers/")?;
        let id = rest.split('/').next()?;
        let is_id = id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit());
        is_id.then(|| id.to_owned())
    })
}

/// Docker resolves bind sources on the daemon host, not in the manager.
pub fn host_directory(value: &str) -> std::result::Result<String, &'static str> {
    let path = value.trim_end_matches('/');
    if !path.starts_with('/')
        || path.contains('\\')
        || path.chars().any(char::is_control)
        || path[1..]
            .split('/')
            .any(|part| matches!(part, "" | "." | ".."))
        || [
            "/proc",
            "/sys",
            "/dev",
            "/run",
            "/var/run",
            "/var/lib/docker",
            "/etc",
        ]
        .iter()
        .any(|prefix| path == *prefix || path.starts_with(&format!("{prefix}/")))
    {
        return Err("OSB_SANDBOX_HOST_DIR must be a dedicated absolute Linux host directory");
    }
    Ok(path.into())
}

fn owned_by(labels: &HashMap<String, String>, sandbox: &str, client: &str) -> bool {
    !client.is_empty()
        && [
            (LABEL_MANAGED, "true"),
            (LABEL_SANDBOX, sandbox),
            (LABEL_CLIENT, client),
        ]
        .iter()
        .all(|(key, value)| labels.get(*key).is_some_and(|v| v == value))
}

pub enum StorageAction<'a> {
    Create(&'a str),
    Remove(&'a str),
    /// Gives an older sandbox its own `service.json` (port and password).
    Service(&'a str),
    Publish(Vec<u8>),
    /// Removes the shared config once no sandbox uses it.
    Clear,
}

fn storage_body(
    image: &str,
    root: &str,
    action: &StorageAction<'_>,
) -> Result<ContainerCreateBody> {
    let root = host_directory(root).map_err(ApiError::bad_request)?;
    let (verb, id) = match action {
        StorageAction::Create(id) => ("create", crate::sandbox::validate_id(id)?),
        StorageAction::Remove(id) => ("remove", crate::sandbox::validate_id(id)?),
        StorageAction::Service(id) => ("service", crate::sandbox::validate_id(id)?),
        StorageAction::Publish(_) => ("publish", ""),
        StorageAction::Clear => ("clear", ""),
    };
    let host_config = HostConfig {
        mounts: Some(vec![bind(root, "/storage")]),
        network_mode: Some("none".into()),
        // Docker's archive upload needs a writable, disposable container layer.
        readonly_rootfs: Some(verb != "publish"),
        cap_drop: Some(vec!["ALL".into()]),
        cap_add: Some(vec!["CHOWN".into(), "DAC_OVERRIDE".into(), "FOWNER".into()]),
        security_opt: Some(vec!["no-new-privileges".into()]),
        pids_limit: Some(64),
        memory: Some(256 * 1024 * 1024),
        ..Default::default()
    };
    Ok(ContainerCreateBody {
        image: Some(image.into()),
        user: Some("0:0".into()),
        working_dir: Some("/".into()),
        entrypoint: Some(vec![
            "/usr/local/bin/node".into(),
            "-e".into(),
            include_str!("sandbox-storage.cjs").into(),
        ]),
        cmd: Some(vec![verb.into(), id.into()]),
        host_config: Some(host_config),
        ..Default::default()
    })
}

/// The reason the storage helper printed, with its `/storage` mount shown as
/// the host directory the admin has to fix.
fn storage_reason(output: &str, root: &str) -> Option<String> {
    let line = output
        .lines()
        .rev()
        .find_map(|line| line.trim().strip_prefix("osb-storage: "))?;
    let reason: String = line
        .replace("/storage", root.trim_end_matches('/'))
        .chars()
        .filter(|c| !c.is_control())
        .take(400)
        .collect();
    (!reason.is_empty()).then_some(reason)
}

const REQUEST_TIMEOUT_SECONDS: u64 = 120;
const STOP_TIMEOUT_SECONDS: i32 = 20;
const MEMORY_BYTES: i64 = 2 * 1024 * 1024 * 1024;
const NANO_CPUS: i64 = 2_000_000_000;
const PIDS_LIMIT: i64 = 512;

/// Everything needed to create one sandbox container.
pub struct SandboxSpec {
    pub id: String,
    pub container: String,
    pub client_id: String,
    pub image: String,
    pub root: String,
    pub home: String,
    pub env: Vec<String>,
    pub extra_hosts: Vec<String>,
    pub network: Option<String>,
    /// The internal bridge to the manager, joined before the worker starts.
    pub link: Option<String>,
    /// Docker-in-Docker: privileged, with its own Docker data volume. Never the
    /// host's Docker socket.
    pub docker: bool,
}

/// The volume holding a Docker-in-Docker sandbox's own images and containers.
pub fn docker_volume(sandbox: &str) -> String {
    format!("osb-sandbox-docker-{sandbox}")
}

/// What [`Engine::attach`] joins: the manager to the sandbox's internal link,
/// and the worker (once it exists) to the same link.
pub struct Attach<'a> {
    pub manager: &'a str,
    /// The worker's own bridge with a gateway (internet); the manager stays off it.
    pub egress: &'a str,
    /// Internal bridge shared by the manager and this worker only.
    pub link: &'a str,
    /// The worker container's ID, when it exists.
    pub worker: Option<&'a str>,
    pub sandbox: &'a str,
    pub client: &'a str,
}

#[derive(Clone)]
pub struct Engine {
    docker: Docker,
}

impl Engine {
    /// The sandbox's bridge with its labels checked, created when missing.
    /// Returns its ID, whether it is internal, and the containers on it.
    async fn ensure_network(
        &self,
        name: &str,
        sandbox: &str,
        client: &str,
        internal: bool,
    ) -> Result<(String, bool, Vec<String>)> {
        match self.docker.inspect_network(name, None).await {
            Ok(network) => {
                if network.driver.as_deref() != Some("bridge")
                    || !network
                        .labels
                        .as_ref()
                        .is_some_and(|l| owned_by(l, sandbox, client))
                {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "Refusing unrelated Docker network",
                    ));
                }
                let id = network
                    .id
                    .ok_or_else(|| ApiError::internal("Missing Docker network ID"))?;
                let containers = network.containers.unwrap_or_default().into_keys().collect();
                Ok((id, network.internal == Some(true), containers))
            }
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => {
                let request = NetworkCreateRequest {
                    name: name.into(),
                    driver: Some("bridge".into()),
                    internal: Some(internal),
                    labels: Some(sandbox_labels(sandbox, client)),
                    ..Default::default()
                };
                let id = self
                    .docker
                    .create_network(request)
                    .await
                    .map_err(engine_error)?
                    .id;
                Ok((id, internal, Vec::new()))
            }
            Err(e) => Err(engine_error(e)),
        }
    }

    /// One internal bridge per sandbox (its "link"): the manager container is
    /// the only other endpoint and joins it as [`MANAGER_ALIAS`].
    ///
    /// It must be internal. A bridge with a gateway becomes the manager's
    /// default gateway when it joins, and Docker then moves the manager's
    /// published port off `docker_gwbridge`: every open connection to the
    /// manager (all computers, the UI) drops, and again when it leaves on
    /// delete. The sandbox reaches the internet over its own egress bridge,
    /// which the manager never joins.
    pub async fn attach(&self, join: Attach<'_>) -> Result<()> {
        let Attach {
            manager,
            egress,
            link,
            worker,
            sandbox,
            client,
        } = join;
        let (egress_id, _, on_egress) = self.ensure_network(egress, sandbox, client, false).await?;
        let (link_id, internal, on_link) = self.ensure_network(link, sandbox, client, true).await?;
        if !internal {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "The sandbox link network must be internal",
            ));
        }
        if !on_link.iter().any(|id| id.starts_with(manager)) {
            self.join_network(&link_id, manager, Some(MANAGER_ALIAS))
                .await?;
        }
        if let Some(worker) = worker {
            if !on_link.iter().any(|id| id == worker) {
                self.join_network(&link_id, worker, None).await?;
            }
        }
        // Before 0.2.118 the manager joined the egress bridge itself. Leaving
        // it moves the published port once more; from then on it never joins.
        if on_egress.iter().any(|id| id.starts_with(manager)) {
            self.leave_network(&egress_id, manager).await?;
        }
        Ok(())
    }

    async fn join_network(
        &self,
        network: &str,
        container: &str,
        alias: Option<&str>,
    ) -> Result<()> {
        self.docker
            .connect_network(
                network,
                NetworkConnectRequest {
                    container: container.into(),
                    endpoint_config: Some(EndpointSettings {
                        aliases: alias.map(|a| vec![a.into()]),
                        ..Default::default()
                    }),
                },
            )
            .await
            .map_err(engine_error)
    }

    async fn leave_network(&self, network: &str, container: &str) -> Result<()> {
        self.docker
            .disconnect_network(
                network,
                NetworkDisconnectRequest {
                    container: container.into(),
                    force: Some(false),
                },
            )
            .await
            .map_err(engine_error)
    }

    pub async fn detach(&self, name: &str, sandbox: &str, client: &str) -> Result<()> {
        let network = match self.docker.inspect_network(name, None).await {
            Ok(n) => n,
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => return Ok(()),
            Err(e) => return Err(engine_error(e)),
        };
        if !network
            .labels
            .as_ref()
            .is_some_and(|l| owned_by(l, sandbox, client))
        {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Refusing unrelated Docker network",
            ));
        }
        let id = network
            .id
            .ok_or_else(|| ApiError::internal("Missing Docker network ID"))?;
        // The worker is gone, so this is normally only the manager, whichever
        // container it is now.
        for container in network.containers.unwrap_or_default().into_keys() {
            self.leave_network(&id, &container).await?;
        }
        self.docker.remove_network(&id).await.map_err(engine_error)
    }
    /// Connects to `DOCKER_HOST` when it names a unix socket or pipe,
    /// otherwise to the platform default socket. Nothing is sent yet.
    fn open() -> Result<Docker> {
        let host = std::env::var("DOCKER_HOST").unwrap_or_default();
        if host.starts_with("unix://") || host.starts_with("npipe://") {
            Docker::connect_with_local(&host, REQUEST_TIMEOUT_SECONDS, API_DEFAULT_VERSION)
        } else {
            Docker::connect_with_local_defaults()
        }
        .map_err(|error| {
            eprintln!("docker connect failed: {error}");
            ApiError::unavailable("Docker engine socket is not available")
        })
    }

    /// Connects and agrees on an API version with the engine, so older
    /// engines that reject the client's newest version still work.
    ///
    /// The first success is kept: every request used to start with its own
    /// version round trip, which a busy engine (creating or removing a
    /// sandbox) answers slowly.
    pub async fn connect() -> Result<Self> {
        static CONNECTED: std::sync::OnceLock<Engine> = std::sync::OnceLock::new();
        if let Some(engine) = CONNECTED.get() {
            return Ok(engine.clone());
        }
        let docker = Self::open()?
            .negotiate_version()
            .await
            .map_err(engine_error)?;
        Ok(CONNECTED.get_or_init(|| Self { docker }).clone())
    }

    pub async fn image_exists(&self, image: &str) -> Result<bool> {
        match self
            .docker
            .inspect_image(image, None::<InspectImageOptions>)
            .await
        {
            Ok(_) => Ok(true),
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(false),
            Err(error) => Err(engine_error(error)),
        }
    }

    pub async fn pull_image(&self, image: &str) -> Result<()> {
        let options = CreateImageOptionsBuilder::new().from_image(image).build();
        let mut progress = self.docker.create_image(Some(options), None, None);
        while let Some(step) = progress.next().await {
            let info = step.map_err(engine_error)?;
            if let Some(detail) = info.error_detail {
                let message = detail.message.unwrap_or_else(|| "Image pull failed".into());
                return Err(ApiError::new(StatusCode::BAD_GATEWAY, first_line(&message)));
            }
        }
        Ok(())
    }

    /// Builds `tag` from a local directory containing a Dockerfile. The
    /// context is packed into a tar archive and streamed to the engine.
    pub async fn build_image(&self, tag: &str, context: &Path) -> Result<()> {
        let context = context.to_path_buf();
        let archive = tokio::task::spawn_blocking(move || pack_context(&context))
            .await
            .map_err(|_| ApiError::internal("Could not pack the build context"))??;

        let options = BuildImageOptionsBuilder::new()
            .dockerfile("Dockerfile")
            .t(tag)
            .rm(true)
            .forcerm(true)
            .build();
        let mut progress = self
            .docker
            .build_image(options, None, Some(body_full(archive.into())));

        while let Some(step) = progress.next().await {
            let info = step.map_err(engine_error)?;
            if let Some(line) = info.stream.as_deref().map(str::trim_end) {
                if !line.is_empty() {
                    eprintln!("[sandbox image] {line}");
                }
            }
            if let Some(detail) = info.error_detail {
                let message = detail
                    .message
                    .unwrap_or_else(|| "Image build failed".into());
                eprintln!("[sandbox image] error: {message}");
                return Err(ApiError::new(StatusCode::BAD_GATEWAY, first_line(&message)));
            }
        }
        Ok(())
    }

    /// Creates and starts a sandbox container.
    pub async fn create_sandbox(&self, spec: &SandboxSpec) -> Result<()> {
        let options = CreateContainerOptionsBuilder::new()
            .name(&spec.container)
            .build();
        let created = self
            .docker
            .create_container(Some(options), sandbox_body(spec))
            .await
            .map_err(engine_error)?;
        let started = async {
            if let Some(link) = &spec.link {
                self.join_network(link, &created.id, None).await?;
            }
            self.start(&created.id).await
        };
        if let Err(error) = started.await {
            let _ = self.remove(&created.id).await;
            return Err(error);
        }
        Ok(())
    }

    /// Resolve a stored name to a Docker ID before acting. A name may have
    /// been reused by another host workload since the sandbox was created.
    pub async fn managed_id(
        &self,
        name: &str,
        sandbox: &str,
        client: &str,
    ) -> Result<Option<String>> {
        let info = match self.docker.inspect_container(name, None).await {
            Ok(info) => info,
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => return Ok(None),
            Err(e) => return Err(engine_error(e)),
        };
        let labels = info.config.and_then(|c| c.labels).unwrap_or_default();
        if !owned_by(&labels, sandbox, client) {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "Container does not belong to this sandbox",
            ));
        }
        info.id
            .map(Some)
            .ok_or_else(|| ApiError::internal("Missing Docker container ID"))
    }

    /// Only this short-lived helper sees the host root. It does not inherit
    /// the worker's entrypoint, tokens, network or Docker socket.
    pub async fn storage(&self, image: &str, root: &str, action: StorageAction<'_>) -> Result<()> {
        let body = storage_body(image, root, &action)?;
        let helper = self
            .docker
            .create_container(None, body)
            .await
            .map_err(engine_error)?;
        let result = async {
            if let StorageAction::Publish(archive) = action {
                let options = UploadToContainerOptionsBuilder::new().path("/tmp").build();
                self.docker
                    .upload_to_container(&helper.id, Some(options), body_full(archive.into()))
                    .await
                    .map_err(engine_error)?;
            }
            self.start(&helper.id).await?;
            match self.docker.wait_container(&helper.id, None).next().await {
                Some(Ok(exit)) if exit.status_code == 0 => Ok(()),
                Some(Err(DockerError::DockerContainerWaitError { code, .. })) => {
                    let reason = storage_reason(&self.output(&helper.id).await, root);
                    eprintln!(
                        "Sandbox storage helper failed, exit {code}: {}",
                        reason.as_deref().unwrap_or("no reason given")
                    );
                    Err(ApiError::unavailable(match reason {
                        Some(reason) => format!("Sandbox storage check failed: {reason}"),
                        None => "Sandbox storage check failed. Check host directory ownership, permissions and sandbox marker".into(),
                    }))
                }
                Some(Err(e)) => Err(engine_error(e)),
                _ => Err(ApiError::unavailable("Sandbox storage helper did not complete")),
            }
        }
        .await;
        if let Err(e) = self.remove(&helper.id).await {
            eprintln!(
                "Could not remove sandbox storage helper {}: {}",
                helper.id,
                e.message()
            );
        }
        result
    }

    /// The last few KiB a stopped container wrote to stderr.
    async fn output(&self, container: &str) -> String {
        let options = LogsOptionsBuilder::new().stderr(true).tail("20").build();
        let mut stream = self.docker.logs(container, Some(options));
        let mut text = String::new();
        while let Some(Ok(chunk)) = stream.next().await {
            text.push_str(&chunk.to_string());
            if text.len() > 8192 {
                break;
            }
        }
        text
    }

    pub async fn start(&self, container: &str) -> Result<()> {
        self.docker
            .start_container(container, None)
            .await
            .map(|_| ())
            .map_err(engine_error)
    }

    pub async fn stop(&self, container: &str) -> Result<()> {
        let options = StopContainerOptionsBuilder::new()
            .t(STOP_TIMEOUT_SECONDS)
            .build();
        self.docker
            .stop_container(container, Some(options))
            .await
            .map(|_| ())
            .map_err(engine_error)
    }

    /// Removes a Docker-in-Docker sandbox's data volume. Only names this
    /// manager gives (`docker_volume`); a missing volume is fine.
    pub async fn remove_docker_volume(&self, sandbox: &str) -> Result<()> {
        let options = RemoveVolumeOptionsBuilder::new().force(true).build();
        match self
            .docker
            .remove_volume(&docker_volume(sandbox), Some(options))
            .await
        {
            Ok(()) => Ok(()),
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(()),
            Err(error) => Err(engine_error(error)),
        }
    }

    /// Force-removes a container. A container that is already gone is fine.
    pub async fn remove(&self, container: &str) -> Result<()> {
        let options = RemoveContainerOptionsBuilder::new().force(true).build();
        match self.docker.remove_container(container, Some(options)).await {
            Ok(()) => Ok(()),
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(()),
            Err(error) => Err(engine_error(error)),
        }
    }

    /// Where VS Code listens in a running sandbox container. `network` is the
    /// sandbox's own bridge when the manager has joined it.
    pub async fn code_target(&self, container: &str, network: Option<&str>) -> Result<CodeTarget> {
        let conflict = |message: &str| ApiError::new(StatusCode::CONFLICT, message);
        let info = self
            .docker
            .inspect_container(container, None)
            .await
            .map_err(engine_error)?;
        if info.state.as_ref().and_then(|s| s.running) != Some(true) {
            return Err(conflict("Sandbox is not running"));
        }
        let config = info.config.unwrap_or_default();
        let token = config
            .env
            .unwrap_or_default()
            .into_iter()
            .find_map(|entry| {
                entry
                    .strip_prefix(&format!("{CODE_TOKEN_ENV}="))
                    .map(str::to_owned)
            })
            .filter(|token| !token.is_empty());
        let token = match token {
            Some(token) if config.labels.as_ref().is_some_and(has_code) => token,
            _ => {
                return Err(conflict(
                    "This sandbox has no VS Code. Update it to get the latest image",
                ))
            }
        };
        let networks = info
            .network_settings
            .and_then(|settings| settings.networks)
            .unwrap_or_default();
        let ip = match network {
            Some(name) => networks.get(name).and_then(|e| e.ip_address.clone()),
            None => networks.values().find_map(|e| e.ip_address.clone()),
        }
        .filter(|ip| !ip.is_empty())
        .ok_or_else(|| conflict("Sandbox has no network address"))?;
        Ok(CodeTarget {
            address: format!("{ip}:{CODE_PORT}"),
            token,
        })
    }

    /// Maps sandbox id to container state for every container labelled as
    /// managed by this manager.
    pub async fn sandbox_states(&self) -> Result<HashMap<String, RuntimeState>> {
        let filters = HashMap::from([("label".to_owned(), vec![format!("{LABEL_MANAGED}=true")])]);
        let options = ListContainersOptionsBuilder::new()
            .all(true)
            .filters(&filters)
            .build();
        let containers = self
            .docker
            .list_containers(Some(options))
            .await
            .map_err(engine_error)?;

        Ok(containers
            .into_iter()
            .filter_map(|container| {
                let labels = container.labels?;
                let id = labels.get(LABEL_SANDBOX)?.clone();
                let state = container
                    .state
                    .map(|state| state.to_string())
                    .unwrap_or_else(|| "unknown".to_owned());
                let code = has_code(&labels);
                Some((id, RuntimeState { state, code }))
            })
            .collect())
    }
}

/// What the manager needs from the engine before it serves sandboxes.
pub struct Bootstrap<'a> {
    pub image: &'a str,
    /// Directory with the sandbox image Dockerfile, used when the image is missing.
    pub image_context: Option<&'a Path>,
}

/// Pulls the prebuilt image, or builds an explicit local context if missing.
/// Returns whether the image was already present.
pub async fn bootstrap(settings: Bootstrap<'_>) -> Result<bool> {
    let engine = Engine::connect().await?;

    if engine.image_exists(settings.image).await? {
        return Ok(true);
    }
    if let Some(context) = settings.image_context {
        eprintln!(
            "Building sandbox image {} from explicit context...",
            settings.image
        );
        engine.build_image(settings.image, context).await?;
    } else {
        eprintln!("Pulling sandbox image {}...", settings.image);
        engine.pull_image(settings.image).await?;
    }
    Ok(false)
}

/// Pulls a prebuilt image that is already present again, so a tag like
/// `latest` picks up new releases (and their plugin) for new sandboxes.
/// Running sandboxes keep the image they were created with. When the
/// registry is unreachable the local copy stays in use.
pub async fn refresh_image(image: &str) {
    let Ok(engine) = Engine::connect().await else {
        return;
    };
    eprintln!("Checking for a newer sandbox image {image}...");
    match engine.pull_image(image).await {
        Ok(()) => eprintln!("Sandbox image {image} is up to date"),
        Err(error) => eprintln!(
            "Could not update sandbox image {image}: {}; using the local copy",
            error.message()
        ),
    }
}

/// Packs a build context directory into an uncompressed tar archive.
fn pack_context(directory: &Path) -> Result<Vec<u8>> {
    let mut builder = tar::Builder::new(Vec::new());
    builder.follow_symlinks(false);
    builder
        .append_dir_all(".", directory)
        .and_then(|()| builder.into_inner())
        .map_err(|error| {
            eprintln!("packing build context failed: {error}");
            ApiError::internal("Could not pack the build context")
        })
}

fn bind(source: String, target: &str) -> Mount {
    Mount {
        typ: Some(MountType::BIND),
        source: Some(source),
        bind_options: Some(MountBindOptions {
            non_recursive: Some(true),
            ..Default::default()
        }),
        target: Some(target.to_owned()),
        read_only: Some(false),
        ..Default::default()
    }
}

fn sandbox_labels(id: &str, client: &str) -> HashMap<String, String> {
    HashMap::from([
        (LABEL_MANAGED.into(), "true".into()),
        (LABEL_SANDBOX.into(), id.into()),
        (LABEL_CLIENT.into(), client.into()),
    ])
}

/// Root in the container with Docker default capabilities, no new privileges,
/// resource limits, no published ports and no Docker socket.
fn sandbox_body(spec: &SandboxSpec) -> ContainerCreateBody {
    let directory = format!("{}/{}", spec.root, spec.id);
    let mut shared = bind(
        format!("{}/config", spec.root),
        &format!("{}/.config/opencode", spec.home),
    );
    shared.read_only = Some(true);
    let mut labels = sandbox_labels(&spec.id, &spec.client_id);
    // Containers from older images lack the image's LABEL_CODE, so this alone
    // does not offer VS Code.
    labels.insert(LABEL_CODE_PORT.into(), CODE_PORT.to_string());

    // The sandbox's own OpenCode service config (fixed port, its password),
    // over the shared config's placeholder: CLI commands find the server
    // without writing a password into the read-only config.
    let mut service = bind(
        format!("{directory}/service.json"),
        &format!("{}/.config/opencode/service.json", spec.home),
    );
    service.read_only = Some(true);

    let mut mounts = vec![
        bind(format!("{directory}/workspace"), &spec.home),
        shared,
        service,
        bind(
            format!("{directory}/data"),
            &format!("{}/.local/share/opencode", spec.home),
        ),
    ];
    if spec.docker {
        // Its own dockerd keeps images and containers here, apart from the host's.
        mounts.push(Mount {
            typ: Some(MountType::VOLUME),
            source: Some(docker_volume(&spec.id)),
            target: Some("/var/lib/docker".to_owned()),
            read_only: Some(false),
            ..Default::default()
        });
        labels.insert(LABEL_DOCKER.into(), "true".into());
    }
    let host_config = HostConfig {
        mounts: Some(mounts),
        // Docker-in-Docker needs a privileged container (and so may gain new
        // privileges); everything else keeps `no-new-privileges`.
        privileged: spec.docker.then_some(true),
        security_opt: (!spec.docker).then(|| vec!["no-new-privileges".to_owned()]),
        restart_policy: Some(RestartPolicy {
            name: Some(RestartPolicyNameEnum::UNLESS_STOPPED),
            maximum_retry_count: None,
        }),
        memory: Some(MEMORY_BYTES),
        nano_cpus: Some(NANO_CPUS),
        pids_limit: Some(PIDS_LIMIT),
        extra_hosts: (!spec.extra_hosts.is_empty()).then(|| spec.extra_hosts.clone()),
        network_mode: spec.network.clone(),
        init: Some(true),
        ..Default::default()
    };

    ContainerCreateBody {
        image: Some(spec.image.clone()),
        user: Some("0:0".to_owned()),
        working_dir: Some(spec.home.clone()),
        env: Some(spec.env.clone()),
        labels: Some(labels),
        host_config: Some(host_config),
        ..Default::default()
    }
}

/// Turns engine errors into short API errors and logs the detail.
fn engine_error(error: DockerError) -> ApiError {
    eprintln!("docker engine error: {error}");
    match error {
        DockerError::DockerResponseServerError {
            status_code: 404,
            message,
        } => ApiError::new(StatusCode::NOT_FOUND, first_line(&message)),
        DockerError::DockerResponseServerError { message, .. } => {
            ApiError::new(StatusCode::BAD_GATEWAY, first_line(&message))
        }
        DockerError::RequestTimeoutError => {
            ApiError::new(StatusCode::GATEWAY_TIMEOUT, "Docker engine timed out")
        }
        _ => ApiError::unavailable("Docker engine is not reachable"),
    }
}

fn first_line(message: &str) -> String {
    message
        .lines()
        .next()
        .unwrap_or("Docker request failed")
        .chars()
        .take(300)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> SandboxSpec {
        SandboxSpec {
            id: "2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10".into(),
            container: "osb-sandbox-2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10".into(),
            client_id: "client".into(),
            image: "osb-opencode-sandbox:2.6.7".into(),
            root: "/sandbox".into(),
            home: "/root".into(),
            env: vec!["OSB_WORKSPACE=/workspace".into()],
            extra_hosts: vec![],
            network: Some("osb-sandboxes".into()),
            link: Some("osb-sandboxes-link".into()),
            docker: false,
        }
    }

    #[test]
    fn docker_in_docker_is_privileged_with_its_own_volume_and_no_host_socket() {
        let plain = sandbox_body(&spec());
        let host = plain.host_config.unwrap();
        assert_eq!(host.privileged, None);
        assert_eq!(host.security_opt.unwrap(), ["no-new-privileges"]);
        assert!(host
            .mounts
            .unwrap()
            .iter()
            .all(|m| m.typ == Some(MountType::BIND)));

        let dind = sandbox_body(&SandboxSpec {
            docker: true,
            ..spec()
        });
        assert_eq!(
            dind.labels.unwrap().get(LABEL_DOCKER).map(String::as_str),
            Some("true")
        );
        let host = dind.host_config.unwrap();
        assert_eq!(host.privileged, Some(true));
        assert_eq!(host.security_opt, None);
        let mounts = host.mounts.unwrap();
        let volume = mounts
            .iter()
            .find(|m| m.typ == Some(MountType::VOLUME))
            .unwrap();
        assert_eq!(volume.target.as_deref(), Some("/var/lib/docker"));
        assert_eq!(
            volume.source.as_deref(),
            Some("osb-sandbox-docker-2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10")
        );
        // Never the host's Docker: no socket, no host /var/lib/docker, no /run.
        for m in &mounts {
            let source = m.source.as_deref().unwrap_or("");
            let target = m.target.as_deref().unwrap_or("");
            assert!(!source.contains("docker.sock") && !target.contains("docker.sock"));
            assert!(!source.starts_with("/var/lib/docker") && !source.starts_with("/run"));
        }
        assert!(host.binds.is_none());
        assert!(!dind
            .env
            .unwrap()
            .iter()
            .any(|e| e.starts_with("DOCKER_HOST=")));
    }

    #[test]
    fn host_paths_and_management_labels_are_checked() {
        assert_eq!(host_directory("/srv/osb/").unwrap(), "/srv/osb");
        for path in [
            "",
            "/",
            "../host",
            "/var/lib/docker",
            "/etc/osb",
            "/a/../b",
            "//bad",
            "/run/docker.sock",
        ] {
            assert!(host_directory(path).is_err(), "{path}");
        }
        let labels = sandbox_labels("worker", "client");
        assert!(owned_by(&labels, "worker", "client"));
        assert!(!owned_by(&labels, "worker", "other"));
        assert!(!owned_by(&HashMap::new(), "worker", "client"));
    }

    #[test]
    fn own_container_id_comes_from_the_hostname_mount() {
        let id = "81839ba0ebd2a55f5e439ed80bbbe042fd8157cfbb32e5fa57e310d8c31adeb3";
        let docker = format!(
            "254 246 0:61 / /dev rw - tmpfs tmpfs rw\n\
             255 246 8:48 /var/lib/docker/containers/{id}/hostname /etc/hostname rw - ext4 /dev/sdd rw"
        );
        assert_eq!(container_id(&docker).as_deref(), Some(id));
        let podman = format!(
            "1 2 0:1 /storage/overlay-containers/{id}/userdata/hostname /etc/hostname rw - tmpfs t rw"
        );
        assert_eq!(container_id(&podman).as_deref(), Some(id));
        assert_eq!(container_id("1 2 8:1 / / rw - ext4 /dev/sda1 rw"), None);
        assert_eq!(
            container_id("1 2 8:1 /containers/short/hostname /etc/hostname rw - ext4 x rw"),
            None
        );
    }

    #[test]
    fn storage_helper_is_networkless_and_restricted_to_host_root() {
        let helper =
            storage_body("worker", "/srv/osb", &StorageAction::Create(&spec().id)).unwrap();
        let host = helper.host_config.unwrap();
        assert_eq!(helper.env, None);
        assert_eq!(host.network_mode.as_deref(), Some("none"));
        assert_eq!(host.privileged, None);
        let mounts = host.mounts.unwrap();
        assert_eq!(mounts.len(), 1);
        assert_eq!(mounts[0].source.as_deref(), Some("/srv/osb"));
        assert_eq!(
            mounts[0].bind_options.as_ref().unwrap().non_recursive,
            Some(true)
        );
        assert!(storage_body("worker", "/srv/osb", &StorageAction::Remove("../config")).is_err());
        let clear = storage_body("worker", "/srv/osb", &StorageAction::Clear).unwrap();
        assert_eq!(clear.cmd, Some(vec!["clear".to_owned(), String::new()]));
    }

    #[test]
    fn sandbox_containers_are_locked_down() {
        let body = sandbox_body(&spec());
        let host = body.host_config.expect("host config");

        assert_eq!(body.user.as_deref(), Some("0:0"));
        assert_eq!(host.cap_drop, None);
        assert_eq!(host.cap_add, None);
        assert_eq!(
            host.security_opt,
            Some(vec!["no-new-privileges".to_owned()])
        );
        assert_eq!(host.privileged, None);
        assert_eq!(host.port_bindings, None);
        assert!(body.exposed_ports.is_none());
        assert_eq!(host.network_mode.as_deref(), Some("osb-sandboxes"));
        assert_eq!(host.extra_hosts, None);
    }

    #[test]
    fn vscode_needs_the_image_label_and_a_manager_token() {
        let labels = sandbox_body(&spec()).labels.unwrap();
        assert_eq!(
            labels.get(LABEL_CODE_PORT).map(String::as_str),
            Some("3000")
        );
        // The image label is merged in by the engine.
        assert!(!has_code(&labels));
        let mut merged = labels.clone();
        merged.insert(LABEL_CODE.into(), "openvscode-server".into());
        assert!(has_code(&merged));
        // Older containers have the image label but no token.
        merged.remove(LABEL_CODE_PORT);
        assert!(!has_code(&merged));
    }

    #[test]
    fn storage_failures_name_the_host_directory() {
        let output = "node noise\nosb-storage: /storage must be owned by root, not uid 1000. Fix it on the Docker host: sudo chown root:root /storage && sudo chmod 0700 /storage\n";
        assert_eq!(
            storage_reason(output, "/AppData/osb/sandbox/").as_deref(),
            Some("/AppData/osb/sandbox must be owned by root, not uid 1000. Fix it on the Docker host: sudo chown root:root /AppData/osb/sandbox && sudo chmod 0700 /AppData/osb/sandbox")
        );
        assert_eq!(storage_reason("plain crash\n", "/srv/osb"), None);
        assert_eq!(storage_reason("osb-storage:   \n", "/srv/osb"), None);
        let long = format!("osb-storage: {}\u{1b}[31m", "x".repeat(1000));
        let reason = storage_reason(&long, "/srv/osb").unwrap();
        assert_eq!(reason.len(), 400);
        assert!(!reason.contains('\u{1b}'));
    }

    #[test]
    fn only_the_sandbox_directories_are_mounted() {
        let host = sandbox_body(&spec()).host_config.expect("host config");
        let mounts = host.mounts.expect("mounts");
        let sources: Vec<_> = mounts
            .iter()
            .map(|mount| mount.source.clone().unwrap_or_default())
            .collect();

        assert_eq!(mounts.len(), 4);
        assert_eq!(sources[1], "/sandbox/config");
        assert_eq!(mounts[1].read_only, Some(true));
        // The sandbox's own service.json, read-only, over the shared placeholder.
        assert!(
            sources[2].starts_with("/sandbox/2f1d1e0a") && sources[2].ends_with("/service.json")
        );
        assert_eq!(mounts[2].read_only, Some(true));
        assert_eq!(
            mounts[2].target.as_deref(),
            Some("/root/.config/opencode/service.json")
        );
        assert!(sources[0].starts_with("/sandbox/2f1d1e0a"));
        assert!(sources[3].starts_with("/sandbox/2f1d1e0a"));
        assert!(!sources.iter().any(|source| source.contains("docker.sock")));
    }
}
