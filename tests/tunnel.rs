use axum::{
    body::Body,
    http::{Method, StatusCode},
};
use osbmanager::{
    state::AppConfig,
    tunnel::{self, TunnelRequest},
    AppState,
};

#[tokio::test]
async fn unsupported_computer_is_unavailable() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(
        &dir.path().join("test.db"),
        None,
        None,
        AppConfig {
            public_url: String::new(),
            sandbox_root: String::new(),
            sandbox_manager_url: String::new(),
            sandbox_image: String::new(),
            sandbox_add_host: None,
            sandbox_network: String::new(),
            manager_container: None,
        },
    )
    .unwrap();
    let result = tunnel::request(
        &state,
        "offline",
        TunnelRequest {
            method: Method::GET,
            path: "/api/info".into(),
            headers: vec![],
            body: None::<Body>,
        },
    )
    .await;
    assert_eq!(
        result.err().unwrap().status(),
        StatusCode::SERVICE_UNAVAILABLE
    );
}
