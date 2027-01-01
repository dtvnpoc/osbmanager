use axum::{
    http::{HeaderName, HeaderValue},
    routing::get,
    serve::ListenerExt,
};
use osbmanager::{
    automations, docker, routes,
    state::{AppConfig, AppState},
};
use std::{env, net::SocketAddr, path::PathBuf, time::Duration};
use tower_http::{
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
};

type BoxError = Box<dyn std::error::Error>;

fn main() -> Result<(), BoxError> {
    // Request handlers take the database lock and a few do short blocking
    // work; with only one worker per core (a Pi has 4), a handful of those
    // could stall every socket. Extra workers keep heartbeats and relays
    // running.
    let cores = std::thread::available_parallelism().map_or(4, |n| n.get());
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads((cores * 2).max(8))
        .enable_all()
        .build()?
        .block_on(run())
}

async fn run() -> Result<(), BoxError> {
    let bind: SocketAddr = env_or("OSB_BIND", "127.0.0.1:8080").parse()?;
    let public_url = parse_origin(&env_or("OSB_PUBLIC_URL", "http://127.0.0.1:8080"))?;
    let data_dir = PathBuf::from(env_or("OSB_DATA_DIR", "data"));
    let ui_dir = PathBuf::from(env_or("OSB_UI_DIR", "ui/dist"));

    std::fs::create_dir_all(&data_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&data_dir, std::fs::Permissions::from_mode(0o700))?;
    }

    // In a container, workers reach the manager on their own bridge under a
    // fixed alias, whatever the container is named. On the host they use the
    // public URL.
    let manager_container = docker::manager_container().await;
    let sandbox_manager_url = match &manager_container {
        Some(_) => format!("http://{}:{}", docker::MANAGER_ALIAS, bind.port()),
        None => public_url.clone(),
    };
    let config = AppConfig {
        public_url,
        sandbox_root: docker::host_directory(&sandbox_host_dir())?,
        sandbox_manager_url,
        sandbox_image: env_or(
            "OSB_SANDBOX_IMAGE",
            "ghcr.io/dtvnpoc/osbmanager-sandbox:latest",
        ),
        sandbox_add_host: env_opt("OSB_SANDBOX_ADD_HOST"),
        sandbox_network: env_or("OSB_SANDBOX_NETWORK", "osb-sandboxes"),
        manager_container,
    };
    let state = AppState::open(
        &data_dir.join("manager.duckdb"),
        env_opt("OSB_ADMIN_EMAIL"),
        env_opt("OSB_ADMIN_PASSWORD"),
        config,
    )?;
    // Sandboxes become available once the image is ready; the UI and API start now.
    tokio::spawn({
        let state = state.clone();
        async move { prepare_docker(&state).await }
    });
    // Settings edits and previews leave stored files behind; clear them out.
    tokio::spawn({
        let state = state.clone();
        async move {
            let mut every = tokio::time::interval(std::time::Duration::from_secs(6 * 3600));
            every.tick().await; // the first run happened at startup
            loop {
                every.tick().await;
                let state = state.clone();
                let _ = tokio::task::spawn_blocking(move || state.prune_sync_files()).await;
            }
        }
    });

    // The UI's page addresses (ui/src/routes.ts) get index.html with 200. Any other
    // unknown path still gets index.html, but as a 404, so the UI can send it home
    // while API clients and missing assets see the error.
    let index = ServeFile::new(ui_dir.join("index.html"));
    let spa = ServeDir::new(&ui_dir).not_found_service(index.clone());
    // Vite names built assets by content hash, so a browser may keep them for
    // good; index.html (no-store, below) points at the current ones.
    let assets = tower_http::set_header::SetResponseHeader::overriding(
        ServeDir::new(ui_dir.join("assets")),
        HeaderName::from_static("cache-control"),
        HeaderValue::from_static("public, max-age=31536000, immutable"),
    );
    let mut app = routes::router()
        .route("/health", get(|| async { "ok" }))
        .nest_service("/assets", assets);
    for page in [
        "/devices",
        "/settings",
        "/sandboxes",
        "/integrations",
        "/connect",
        "/apps",
        "/users",
        "/c/{*page}",
        // The device sign-in page a computer's "Connect to OSB Manager" opens.
        "/auth/device",
        "/auth/device/{code}",
    ] {
        app = app.route_service(page, index.clone());
    }
    let app = app
        .fallback_service(spa)
        .with_state(state.clone())
        // VS Code's assets set their own caching (code.rs); everything else is not cached.
        .layer(SetResponseHeaderLayer::if_not_present(
            HeaderName::from_static("cache-control"),
            HeaderValue::from_static("no-store"),
        ))
        .layer(header("x-content-type-options", "nosniff"))
        .layer(header("referrer-policy", "no-referrer"))
        // The UI bundle and JSON answers shrink 3-5x; event streams and
        // WebSockets are not compressed (tower-http's default predicate).
        .layer(
            tower_http::compression::CompressionLayer::new()
                .gzip(true)
                .br(true),
        );

    // Without TCP_NODELAY, small WebSocket frames (VS Code, terminals, events)
    // wait for Nagle and delayed ACKs, tens of milliseconds each way.
    let listener = tokio::net::TcpListener::bind(bind).await?.tap_io(|stream| {
        let _ = stream.set_nodelay(true);
    });
    eprintln!("Manager listening on http://{bind}");
    // Automations: init now, deinit on SIGTERM/Ctrl-C before the server stops.
    automations::manager_started(&state);
    osbmanager::plugin_updates::start(&state);
    osbmanager::network::start(&state);
    let stopping = state.clone();
    // The peer address keys rate limits for app credentials (apps.rs).
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        eprintln!("Stopping: running manager.stopping automations");
        automations::manager_stopping(&stopping).await;
    })
    .await?;
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
}

fn env_or(name: &str, default: &str) -> String {
    env::var(name).unwrap_or_else(|_| default.to_owned())
}

fn env_opt(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

/// Prepare the worker image and reattach after a Compose recreation.
/// Without a Docker socket, sandboxes are simply unavailable; failures are
/// logged and the rest of the manager keeps working.
async fn prepare_docker(state: &AppState) {
    if docker::Engine::connect().await.is_err() {
        eprintln!("Docker is not reachable; sandboxes are disabled");
        return;
    }
    match &state.config.manager_container {
        Some(id) => eprintln!(
            "Sandboxes reach this container ({}) at {}",
            &id[..12],
            state.config.sandbox_manager_url
        ),
        None => eprintln!(
            "Sandboxes reach the manager at {}",
            state.config.sandbox_manager_url
        ),
    }
    let image_context = env_opt("OSB_SANDBOX_IMAGE_CONTEXT").map(PathBuf::from);
    // The image may be published after the manager starts (first release,
    // registry hiccup), so keep retrying instead of giving up once.
    let mut delay = Duration::from_secs(15);
    let was_present = loop {
        let result = docker::bootstrap(docker::Bootstrap {
            image: &state.config.sandbox_image,
            image_context: image_context.as_deref(),
        })
        .await;
        match result {
            Ok(present) => break present,
            Err(error) => {
                eprintln!(
                    "Docker engine setup failed: {}; retrying in {}s",
                    error.message(),
                    delay.as_secs()
                );
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(600));
            }
        }
    };
    if let Err(error) = osbmanager::sandbox::reconnect(state).await {
        eprintln!("Sandbox setup failed: {}", error.message());
    }
    // After reconnecting, so running workers are reachable meanwhile.
    if was_present && image_context.is_none() {
        docker::refresh_image(&state.config.sandbox_image).await;
    }
}

/// `OSB_SANDBOX_DIR` is the name before 0.2.2; it still works so an upgrade
/// keeps finding existing sandboxes.
fn sandbox_host_dir() -> String {
    env_opt("OSB_SANDBOX_HOST_DIR")
        .or_else(|| {
            let old = env_opt("OSB_SANDBOX_DIR")?;
            eprintln!("OSB_SANDBOX_DIR is deprecated; rename it to OSB_SANDBOX_HOST_DIR");
            Some(old)
        })
        .unwrap_or_else(|| "/sandbox".into())
}

fn parse_origin(value: &str) -> Result<String, BoxError> {
    let url = url::Url::parse(value)?;
    let valid = matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    if valid {
        Ok(url.origin().ascii_serialization())
    } else {
        Err("OSB_PUBLIC_URL must be an http(s) origin without a path".into())
    }
}

fn header(name: &'static str, value: &'static str) -> SetResponseHeaderLayer<HeaderValue> {
    SetResponseHeaderLayer::overriding(
        HeaderName::from_static(name),
        HeaderValue::from_static(value),
    )
}
