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
        ContainerCreateBody, HostConfig, Mount, MountType, NetworkCreateRequest, RestartPolicy,
        RestartPolicyNameEnum,
    },
    query_parameters::{
        BuildImageOptionsBuilder, CreateContainerOptionsBuilder, InspectImageOptions,
        ListContainersOptionsBuilder, RemoveContainerOptionsBuilder, StopContainerOptionsBuilder,
    },
    Docker, API_DEFAULT_VERSION,
};
use futures_util::StreamExt;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

/// Label carried by every container this manager creates.
pub const LABEL_MANAGED: &str = "osb.managed";
pub const LABEL_SANDBOX: &str = "osb.sandbox";
pub const LABEL_CLIENT: &str = "osb.client";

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
    pub directory: PathBuf,
    pub home: String,
    pub env: Vec<String>,
    pub extra_hosts: Vec<String>,
    pub network: Option<String>,
}

#[derive(Clone)]
pub struct Engine {
    docker: Docker,
}

impl Engine {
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
    pub async fn connect() -> Result<Self> {
        let docker = Self::open()?
            .negotiate_version()
            .await
            .map_err(engine_error)?;
        Ok(Self { docker })
    }

    /// Waits until the engine answers, then connects. The engine may still be
    /// starting when it runs next to the manager in the same container.
    pub async fn connect_when_ready(attempts: u32) -> Result<Self> {
        let mut attempt = 1;
        loop {
            match Self::connect().await {
                Ok(engine) => return Ok(engine),
                Err(error) if attempt >= attempts => return Err(error),
                Err(_) => {
                    attempt += 1;
                    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                }
            }
        }
    }

    /// Creates the sandbox bridge network if needed (containers on it cannot
    /// reach each other) and returns its gateway address, which is how
    /// sandboxes reach a manager running next to the engine.
    pub async fn ensure_network(&self, name: &str) -> Result<Option<String>> {
        let missing = match self.docker.inspect_network(name, None).await {
            Ok(_) => false,
            Err(DockerError::DockerResponseServerError {
                status_code: 404, ..
            }) => true,
            Err(error) => return Err(engine_error(error)),
        };
        if missing {
            let request = NetworkCreateRequest {
                name: name.to_owned(),
                driver: Some("bridge".to_owned()),
                options: Some(HashMap::from([(
                    "com.docker.network.bridge.enable_icc".to_owned(),
                    "false".to_owned(),
                )])),
                labels: Some(HashMap::from([(
                    LABEL_MANAGED.to_owned(),
                    "true".to_owned(),
                )])),
                ..Default::default()
            };
            self.docker
                .create_network(request)
                .await
                .map_err(engine_error)?;
        }

        let network = self
            .docker
            .inspect_network(name, None)
            .await
            .map_err(engine_error)?;
        Ok(network
            .ipam
            .and_then(|ipam| ipam.config)
            .and_then(|configs| configs.into_iter().find_map(|config| config.gateway)))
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
        self.docker
            .create_container(Some(options), sandbox_body(spec))
            .await
            .map_err(engine_error)?;
        self.start(&spec.container).await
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

    /// Maps sandbox id to container state (`running`, `exited`, ...) for
    /// every container labelled as managed by this manager.
    pub async fn sandbox_states(&self) -> Result<HashMap<String, String>> {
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
                let id = container.labels?.get(LABEL_SANDBOX)?.clone();
                let state = container
                    .state
                    .map(|state| state.to_string())
                    .unwrap_or_else(|| "unknown".to_owned());
                Some((id, state))
            })
            .collect())
    }
}

/// What the manager needs from the engine before it serves sandboxes.
pub struct Bootstrap<'a> {
    pub image: &'a str,
    /// Directory with the sandbox image Dockerfile, used when the image is missing.
    pub image_context: Option<&'a Path>,
    pub network: Option<&'a str>,
}

/// Waits for the engine, creates the sandbox network and builds the sandbox
/// image if it is missing. Returns the network gateway address, through which
/// sandboxes reach a manager running next to the engine.
pub async fn bootstrap(settings: Bootstrap<'_>) -> Result<Option<String>> {
    let engine = Engine::connect_when_ready(60).await?;

    let gateway = match settings.network {
        Some(network) => engine.ensure_network(network).await?,
        None => None,
    };

    if !engine.image_exists(settings.image).await? {
        let Some(context) = settings.image_context else {
            eprintln!(
                "Sandbox image {} is missing and OSB_SANDBOX_IMAGE_CONTEXT is not set",
                settings.image
            );
            return Ok(gateway);
        };
        eprintln!(
            "Building sandbox image {} (first start only)...",
            settings.image
        );
        engine.build_image(settings.image, context).await?;
    }
    Ok(gateway)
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

fn bind(source: PathBuf, target: &str) -> Mount {
    Mount {
        typ: Some(MountType::BIND),
        source: Some(source.display().to_string()),
        target: Some(target.to_owned()),
        read_only: Some(false),
        ..Default::default()
    }
}

/// Container settings: unprivileged user, all capabilities dropped, no new
/// privileges, resource limits, no published ports and no Docker socket.
fn sandbox_body(spec: &SandboxSpec) -> ContainerCreateBody {
    let labels = HashMap::from([
        (LABEL_MANAGED.to_owned(), "true".to_owned()),
        (LABEL_SANDBOX.to_owned(), spec.id.clone()),
        (LABEL_CLIENT.to_owned(), spec.client_id.clone()),
    ]);

    let host_config = HostConfig {
        mounts: Some(vec![
            bind(spec.directory.join("workspace"), "/workspace"),
            bind(
                spec.directory.join("config"),
                &format!("{}/.config/opencode", spec.home),
            ),
            bind(
                spec.directory.join("data"),
                &format!("{}/.local/share/opencode", spec.home),
            ),
        ]),
        restart_policy: Some(RestartPolicy {
            name: Some(RestartPolicyNameEnum::UNLESS_STOPPED),
            maximum_retry_count: None,
        }),
        memory: Some(MEMORY_BYTES),
        nano_cpus: Some(NANO_CPUS),
        pids_limit: Some(PIDS_LIMIT),
        cap_drop: Some(vec!["ALL".to_owned()]),
        security_opt: Some(vec!["no-new-privileges".to_owned()]),
        extra_hosts: (!spec.extra_hosts.is_empty()).then(|| spec.extra_hosts.clone()),
        network_mode: spec.network.clone(),
        init: Some(true),
        ..Default::default()
    };

    ContainerCreateBody {
        image: Some(spec.image.clone()),
        user: Some("1000:1000".to_owned()),
        working_dir: Some("/workspace".to_owned()),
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
            directory: PathBuf::from("/sandbox/2f1d1e0a-7c9b-4a43-a7f4-0e8b8c6d5a10"),
            home: "/home/node".into(),
            env: vec!["OSB_WORKSPACE=/workspace".into()],
            extra_hosts: vec![],
            network: Some("osb-sandboxes".into()),
        }
    }

    #[test]
    fn sandbox_containers_are_locked_down() {
        let body = sandbox_body(&spec());
        let host = body.host_config.expect("host config");

        assert_eq!(body.user.as_deref(), Some("1000:1000"));
        assert_eq!(host.cap_drop, Some(vec!["ALL".to_owned()]));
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
    fn only_the_sandbox_directories_are_mounted() {
        let host = sandbox_body(&spec()).host_config.expect("host config");
        let mounts = host.mounts.expect("mounts");
        let sources: Vec<_> = mounts
            .iter()
            .map(|mount| mount.source.clone().unwrap_or_default())
            .collect();

        assert_eq!(mounts.len(), 3);
        assert!(sources
            .iter()
            .all(|source| source.starts_with("/sandbox/2f1d1e0a")));
        assert!(!sources.iter().any(|source| source.contains("docker.sock")));
    }
}
