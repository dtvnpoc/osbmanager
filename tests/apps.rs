//! App device credentials and pairing (docs/unified-api.md, "App credentials").

use axum::http::{HeaderMap, HeaderValue};
use base64::{engine::general_purpose::STANDARD, Engine};
use osbmanager::{
    apps, routes,
    state::{AppConfig, AppState},
};
use serde_json::{json, Value};

struct Harness {
    base: String,
    state: AppState,
    admin: String,
    http: reqwest::Client,
    _dir: tempfile::TempDir,
}

async fn harness() -> Harness {
    let dir = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let config = AppConfig {
        public_url: base.clone(),
        sandbox_root: "/sandbox".into(),
        sandbox_manager_url: base.clone(),
        sandbox_image: "unused".into(),
        sandbox_add_host: None,
        sandbox_network: "test".into(),
        manager_container: None,
    };
    let state = AppState::open(
        &dir.path().join("db"),
        Some("admin@example.com".into()),
        Some("correct horse battery".into()),
        config,
    )
    .unwrap();
    let app = routes::router().with_state(state.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let http = reqwest::Client::new();
    let login: Value = http
        .post(format!("{base}/api/login"))
        .json(&json!({"email":"admin@example.com","password":"correct horse battery"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    Harness {
        base,
        state,
        admin: login["token"].as_str().unwrap().to_owned(),
        http,
        _dir: dir,
    }
}

impl Harness {
    async fn post(&self, path: &str, body: Value) -> reqwest::Response {
        self.http
            .post(format!("{}{path}", self.base))
            .bearer_auth(&self.admin)
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    async fn list(&self) -> Value {
        self.http
            .get(format!("{}/api/apps", self.base))
            .bearer_auth(&self.admin)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    }
}

fn basic(credential: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        format!("Basic {}", STANDARD.encode(credential))
            .parse()
            .unwrap(),
    );
    headers
}

#[tokio::test]
async fn credentials_pairing_and_revocation() {
    let h = harness().await;
    let created: Value = h
        .post("/api/apps", json!({"name":" Phone "}))
        .await
        .json()
        .await
        .unwrap();
    let password = created["password"].as_str().unwrap();
    assert!(password.starts_with("osbapp_"));
    assert_eq!(created["kind"], "password");
    let list = h.list().await;
    assert_eq!(list[0]["name"], "Phone");
    assert!(list[0].get("password").is_none());
    assert!(!list.to_string().contains(password));

    let headers = basic(&format!("opencode:{password}"));
    let device = apps::authenticate(&h.state, &headers, None, None)
        .unwrap_or_else(|_| panic!("authentication failed"));
    assert_eq!(device.name, "Phone");
    assert!(h.list().await[0]["last_used_at"].is_i64());
    let query = format!(
        "auth_token={}",
        url::form_urlencoded::byte_serialize(
            STANDARD.encode(format!("opencode:{password}")).as_bytes()
        )
        .collect::<String>()
    );
    assert!(apps::authenticate(&h.state, &HeaderMap::new(), Some(&query), None).is_ok());

    let mut revoked = device.revoked;
    let deleted = h
        .http
        .delete(format!("{}/api/apps/{}", h.base, device.id))
        .bearer_auth(&h.admin)
        .send()
        .await
        .unwrap();
    assert_eq!(deleted.status(), 204);
    revoked.changed().await.unwrap();
    assert!(*revoked.borrow());
    assert!(apps::authenticate(&h.state, &headers, None, None).is_err());
    let again = h
        .http
        .delete(format!("{}/api/apps/{}", h.base, device.id))
        .bearer_auth(&h.admin)
        .send()
        .await
        .unwrap();
    assert_eq!(again.status(), 404);

    // Pairing: a browser sees a page and the code survives; the app takes it once.
    let pair: Value = h
        .post("/api/apps/pair", json!({}))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(pair["expires_in"], 300);
    let qr: Value = serde_json::from_str(pair["qr"].as_str().unwrap()).unwrap();
    assert_eq!(qr["code"], pair["code"]);
    assert_eq!(qr["urls"], json!([h.base]));
    let link = pair["link"].as_str().unwrap();
    assert_eq!(
        link,
        format!("{}/auth/connect/{}", h.base, pair["code"].as_str().unwrap())
    );
    let page = h
        .http
        .get(link)
        .header("accept", "text/html")
        .send()
        .await
        .unwrap();
    assert_eq!(page.status(), 200);
    assert!(page.text().await.unwrap().contains("OpenCode app"));
    let taken = h
        .http
        .get(link)
        .header("accept", "application/json")
        .send()
        .await
        .unwrap();
    assert_eq!(taken.status(), 200);
    assert_eq!(taken.headers()["cache-control"], "no-store");
    let paired: Value = taken.json().await.unwrap();
    let token = paired["token"].as_str().unwrap();
    assert!(token.starts_with("osbapp_"));
    let used = h.http.get(link).send().await.unwrap();
    assert_eq!(used.status(), 401);
    assert!(used.headers().get("www-authenticate").is_none());
    let device = apps::authenticate(&h.state, &basic(&format!("opencode:{token}")), None, None)
        .unwrap_or_else(|_| panic!("paired token refused"));
    assert_eq!(device.name, "Paired device");
    let list = h.list().await;
    assert_eq!(list[0]["kind"], "paired");
}

#[tokio::test]
async fn only_app_credentials_sign_in() {
    let h = harness().await;
    let created: Value = h
        .post("/api/apps", json!({"name":"Laptop"}))
        .await
        .json()
        .await
        .unwrap();
    let password = created["password"].as_str().unwrap().to_owned();
    let refused = |headers: HeaderMap| {
        let state = h.state.clone();
        async move {
            apps::authenticate(&state, &headers, None, None)
                .err()
                .unwrap()
        }
    };

    for credential in [
        format!("admin:{password}"),
        format!("opencode:{password}x"),
        "opencode:osbapp_nope".to_owned(),
        format!("opencode:{}", h.admin),
        password.clone(),
    ] {
        let response = refused(basic(&credential)).await;
        assert_eq!(response.status(), 401, "{credential}");
    }
    // The admin session token is not a device credential, in any form.
    let mut bearer = HeaderMap::new();
    bearer.insert(
        "authorization",
        format!("Bearer {}", h.admin).parse().unwrap(),
    );
    assert_eq!(refused(bearer).await.status(), 401);

    // OpenCode's 401: a challenge only for non-browser clients and navigations.
    let response = refused(HeaderMap::new()).await;
    assert_eq!(
        response.headers()["www-authenticate"],
        "Basic realm=\"Secure Area\""
    );
    let body = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap(),
        json!({"_tag":"UnauthorizedError","message":"Authentication required"})
    );
    let mut fetch = HeaderMap::new();
    fetch.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
    assert!(refused(fetch)
        .await
        .headers()
        .get("www-authenticate")
        .is_none());
    let mut navigate = HeaderMap::new();
    navigate.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    assert!(refused(navigate)
        .await
        .headers()
        .get("www-authenticate")
        .is_some());

    // Bad names and the admin requirement.
    for name in ["", "   ", &"x".repeat(65), "a\nb"] {
        let response = h.post("/api/apps", json!({ "name": name })).await;
        assert_eq!(response.status(), 400, "{name:?}");
    }
    let anonymous = h
        .http
        .post(format!("{}/api/apps", h.base))
        .json(&json!({"name":"x"}))
        .send()
        .await
        .unwrap();
    assert_eq!(anonymous.status(), 401);
    let anonymous = h
        .http
        .post(format!("{}/api/apps/pair", h.base))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(anonymous.status(), 401);
}

#[tokio::test]
async fn failed_sign_ins_are_limited_per_address() {
    let h = harness().await;
    let created: Value = h
        .post("/api/apps", json!({"name":"Laptop"}))
        .await
        .json()
        .await
        .unwrap();
    let good = basic(&format!(
        "opencode:{}",
        created["password"].as_str().unwrap()
    ));
    let bad = basic("opencode:osbapp_wrong");
    let attacker: std::net::SocketAddr = "10.1.1.1:5000".parse().unwrap();
    let other: std::net::SocketAddr = "10.2.2.2:5000".parse().unwrap();
    let mut statuses = Vec::new();
    for _ in 0..22 {
        let response = apps::authenticate(&h.state, &bad, None, Some(attacker))
            .err()
            .unwrap();
        statuses.push(response.status().as_u16());
    }
    assert!(statuses[..20].iter().all(|s| *s == 401), "{statuses:?}");
    assert_eq!(statuses[20..], [429, 429]);
    let limited = apps::authenticate(&h.state, &bad, None, Some(attacker))
        .err()
        .unwrap();
    assert_eq!(limited.headers()["retry-after"], "60");
    // Another address still gets plain 401s, and a valid credential always works.
    let response = apps::authenticate(&h.state, &bad, None, Some(other))
        .err()
        .unwrap();
    assert_eq!(response.status(), 401);
    assert!(apps::authenticate(&h.state, &good, None, Some(attacker)).is_ok());
    // Requests without credentials are not counted as attempts.
    for _ in 0..30 {
        let response = apps::authenticate(&h.state, &HeaderMap::new(), None, Some(other))
            .err()
            .unwrap();
        assert_eq!(response.status(), 401);
    }
}

#[tokio::test]
async fn pairing_codes_are_bounded() {
    let h = harness().await;
    let mut links = Vec::new();
    for _ in 0..9 {
        let pair: Value = h
            .post("/api/apps/pair", json!({"name":"Tablet"}))
            .await
            .json()
            .await
            .unwrap();
        links.push(pair["link"].as_str().unwrap().to_owned());
    }
    // At most eight codes wait at once: the oldest is gone.
    assert_eq!(h.http.get(&links[0]).send().await.unwrap().status(), 401);
    assert_eq!(h.http.get(&links[8]).send().await.unwrap().status(), 200);
    assert_eq!(
        h.http
            .get(format!("{}/auth/connect/{}", h.base, "x".repeat(200)))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
}

#[test]
fn cross_site_requests_are_rejected_like_opencode() {
    let dir = tempfile::tempdir().unwrap();
    let state = AppState::open(
        &dir.path().join("db"),
        None,
        None,
        AppConfig {
            public_url: "https://osb.example.com".into(),
            sandbox_root: "/sandbox".into(),
            sandbox_manager_url: "http://x".into(),
            sandbox_image: "unused".into(),
            sandbox_add_host: None,
            sandbox_network: "test".into(),
            manager_container: None,
        },
    )
    .unwrap();
    let mut headers = HeaderMap::new();
    assert!(apps::reject_cross_site(&state, &headers).is_none());
    headers.insert("sec-fetch-site", HeaderValue::from_static("cross-site"));
    headers.insert("sec-fetch-mode", HeaderValue::from_static("navigate"));
    let response = apps::reject_cross_site(&state, &headers).unwrap();
    assert_eq!(response.status(), 403);
    headers.insert("sec-fetch-mode", HeaderValue::from_static("cors"));
    headers.insert("origin", HeaderValue::from_static("http://localhost:3000"));
    assert!(apps::reject_cross_site(&state, &headers).is_none());
    headers.insert("origin", HeaderValue::from_static("https://evil.example"));
    assert!(apps::reject_cross_site(&state, &headers).is_some());
}
