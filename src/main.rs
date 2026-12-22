use axum::{
    http::{HeaderName, HeaderValue, StatusCode},
    routing::get,
};
use osbmanager::{
    docker, routes,
    state::{AppConfig, AppState},
};
use std::{env, net::SocketAddr, path::PathBuf};
use tower_http::{
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
};

type BoxError = Box<dyn std::error::Error>;

#[tokio::main]
async fn main() -> Result<(), BoxError> {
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

    let mut config = AppConfig {
        sandbox_manager_url: env::var("OSB_SANDBOX_MANAGER_URL")
            .unwrap_or_else(|_| public_url.clone()),
        public_url,
        sandbox_root: PathBuf::from(env_or("OSB_SANDBOX_ROOT", "/sandbox")),
        sandbox_image: env_or("OSB_SANDBOX_IMAGE", "osb-opencode-sandbox:2.6.7"),
        sandbox_add_host: env_opt("OSB_SANDBOX_ADD_HOST"),
        sandbox_network: env_opt("OSB_SANDBOX_NETWORK"),
        docker_enabled: env::var("OSB_DOCKER_ENABLED").as_deref() == Ok("1"),
    };
    if config.docker_enabled {
        prepare_docker(&mut config).await;
    }
    let state = AppState::open(
        &data_dir.join("manager.duckdb"),
        env::var("OSB_ADMIN_EMAIL").ok(),
        env::var("OSB_ADMIN_PASSWORD").ok(),
        config,
    )?;

    let spa = ServeDir::new(&ui_dir).not_found_service(ServeFile::new(ui_dir.join("index.html")));
    let app = routes::router()
        .route("/health", get(|| async { "ok" }))
        .route("/api/{*path}", get(|| async { StatusCode::NOT_FOUND }))
        .fallback_service(spa)
        .with_state(state)
        .layer(header("cache-control", "no-store"))
        .layer(header("x-content-type-options", "nosniff"))
        .layer(header("referrer-policy", "no-referrer"));

    let listener = tokio::net::TcpListener::bind(bind).await?;
    eprintln!("Manager listening on http://{bind}");
    axum::serve(listener, app).await?;
    Ok(())
}

fn env_or(name: &str, default: &str) -> String {
    env::var(name).unwrap_or_else(|_| default.to_owned())
}

fn env_opt(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

/// Prepares the sandbox network and image through the Docker Engine API.
/// Failures are logged and leave sandboxes unavailable; the rest of the
/// manager keeps working.
async fn prepare_docker(config: &mut AppConfig) {
    let image_context = env_opt("OSB_SANDBOX_IMAGE_CONTEXT").map(PathBuf::from);
    let result = docker::bootstrap(docker::Bootstrap {
        image: &config.sandbox_image,
        image_context: image_context.as_deref(),
        network: config.sandbox_network.as_deref(),
    })
    .await;

    match result {
        Ok(Some(gateway)) if config.sandbox_add_host.is_none() => {
            // Sandboxes reach the manager through the network gateway.
            config.sandbox_add_host = Some(format!("osb-manager:{gateway}"));
        }
        Ok(_) => {}
        Err(error) => eprintln!("Docker engine setup failed: {}", error.message()),
    }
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
