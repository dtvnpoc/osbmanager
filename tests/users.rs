//! Manager users over real HTTP: an admin manages users; a member reaches
//! only what was granted or what they brought in themselves.

use osbmanager::{
    routes,
    state::{AppConfig, AppState},
};
use reqwest::StatusCode;
use serde_json::{json, Value};
use tokio::net::TcpListener;

const EMAIL: &str = "admin@example.com";
const PASSWORD: &str = "correct horse battery staple";
const MEMBER: &str = "member@example.com";
const MEMBER_PASSWORD: &str = "member password long enough";

struct Harness {
    base: String,
    http: reqwest::Client,
    _dir: tempfile::TempDir,
}

impl Harness {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let config = AppConfig {
            public_url: base.clone(),
            sandbox_root: "/sandbox".into(),
            sandbox_manager_url: base.clone(),
            sandbox_image: "unused".into(),
            sandbox_add_host: None,
            sandbox_network: "osb-sandboxes".into(),
            manager_container: None,
        };
        let state = AppState::open(
            &dir.path().join("manager.duckdb"),
            Some(EMAIL.into()),
            Some(PASSWORD.into()),
            config,
        )
        .unwrap();
        let app = routes::router().with_state(state);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            base,
            http: reqwest::Client::new(),
            _dir: dir,
        }
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.base)
    }

    async fn login(&self, email: &str, password: &str) -> Result<String, StatusCode> {
        let response = self
            .http
            .post(self.url("/api/login"))
            .json(&json!({ "email": email, "password": password }))
            .send()
            .await
            .unwrap();
        if response.status() != StatusCode::OK {
            return Err(response.status());
        }
        let body: Value = response.json().await.unwrap();
        Ok(body["token"].as_str().unwrap().to_owned())
    }

    async fn call(
        &self,
        method: reqwest::Method,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut request = self.http.request(method, self.url(path)).bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.unwrap();
        let status = response.status();
        let text = response.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    async fn get(&self, path: &str, token: &str) -> (StatusCode, Value) {
        self.call(reqwest::Method::GET, path, token, None).await
    }

    /// Enrolls a computer with a setup code made by `token`'s user.
    async fn enroll(&self, token: &str, name: &str) -> String {
        let (status, code) = self
            .call(
                reqwest::Method::POST,
                "/api/devices/setup-code",
                token,
                None,
            )
            .await;
        assert_eq!(status, 200, "{code}");
        let code = code["code"].as_str().unwrap().to_owned();
        let response = self
            .http
            .post(self.url("/oauth/device/code"))
            .form(&[
                ("client_id", "osbplugin"),
                ("name", name),
                ("location", "/home/me"),
                ("setup_code", code.as_str()),
            ])
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let (_, clients) = self.get("/api/clients", token).await;
        clients
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == name)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

fn names(list: &Value) -> Vec<String> {
    let mut out: Vec<String> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["name"].as_str().unwrap().to_owned())
        .collect();
    out.sort();
    out
}

#[tokio::test]
async fn members_reach_only_what_they_were_granted() {
    let h = Harness::start().await;
    let admin = h.login(EMAIL, PASSWORD).await.unwrap();

    let (status, me) = h.get("/api/me", &admin).await;
    assert_eq!(status, 200);
    assert_eq!(me["role"], "admin");
    assert_eq!(me["can"]["users"], true);

    let shared = h.enroll(&admin, "shared").await;
    let _private = h.enroll(&admin, "private").await;

    // A member with one client and no manager areas.
    let (status, member) = h
        .call(
            reqwest::Method::POST,
            "/api/users",
            &admin,
            Some(json!({
                "email": MEMBER, "password": MEMBER_PASSWORD, "role": "member",
                "permissions": { "clients": [shared] },
            })),
        )
        .await;
    assert_eq!(status, 201, "{member}");
    let member_id = member["id"].as_str().unwrap().to_owned();
    let (status, _) = h
        .call(
            reqwest::Method::POST,
            "/api/users",
            &admin,
            Some(json!({ "email": "MEMBER@example.com", "password": MEMBER_PASSWORD, "role": "member" })),
        )
        .await;
    assert_eq!(status, 409, "emails are unique regardless of case");

    // Email is case-insensitive at sign-in; a wrong password is refused.
    let token = h
        .login("Member@Example.com", MEMBER_PASSWORD)
        .await
        .unwrap();
    assert_eq!(
        h.login(MEMBER, "wrong password!!").await,
        Err(StatusCode::UNAUTHORIZED)
    );
    assert_eq!(
        h.login("nobody@example.com", MEMBER_PASSWORD).await,
        Err(StatusCode::UNAUTHORIZED)
    );

    let (_, me) = h.get("/api/me", &token).await;
    assert_eq!(me["role"], "member");
    assert_eq!(me["can"]["users"], false);
    assert_eq!(me["can"]["settings"], false);
    assert_eq!(me["can"]["all_clients"], false);

    let (_, clients) = h.get("/api/clients", &token).await;
    assert_eq!(names(&clients), ["shared"]);

    // Admin-only and ungranted areas answer 403.
    for path in [
        "/api/users",
        "/api/webhooks",
        "/api/sync",
        "/api/apps",
        "/api/devices/pending",
    ] {
        let (status, body) = h.get(path, &token).await;
        assert_eq!(status, 403, "{path}: {body}");
    }
    let (status, _) = h
        .call(
            reqwest::Method::POST,
            "/api/devices/setup-code",
            &token,
            None,
        )
        .await;
    assert_eq!(status, 403);
    let (status, _) = h
        .call(
            reqwest::Method::POST,
            "/api/sandboxes",
            &token,
            Some(json!({ "name": "x" })),
        )
        .await;
    assert_eq!(status, 403);
    // Another client's RPC and revoke are refused.
    let (status, _) = h
        .call(
            reqwest::Method::POST,
            &format!("/api/clients/{_private}/rpc"),
            &token,
            Some(json!({ "method": "sessions.list", "params": {} })),
        )
        .await;
    assert_eq!(status, 403);
    let (status, _) = h
        .call(
            reqwest::Method::DELETE,
            &format!("/api/clients/{shared}"),
            &token,
            None,
        )
        .await;
    assert_eq!(status, 403, "granted is not owned");

    // Granted "connect": a computer enrolled with their code is theirs.
    let (status, _) = h
        .call(
            reqwest::Method::PATCH,
            &format!("/api/users/{member_id}"),
            &admin,
            Some(json!({ "permissions": { "clients": [shared], "connect": true } })),
        )
        .await;
    assert_eq!(status, 200);
    let own = h.enroll(&token, "mine").await;
    let (_, clients) = h.get("/api/clients", &token).await;
    assert_eq!(names(&clients), ["mine", "shared"]);
    let (status, _) = h
        .call(
            reqwest::Method::DELETE,
            &format!("/api/clients/{own}"),
            &token,
            None,
        )
        .await;
    assert_eq!(status, 204, "members revoke what they brought in");

    // "all" clients.
    h.call(
        reqwest::Method::PATCH,
        &format!("/api/users/{member_id}"),
        &admin,
        Some(json!({ "permissions": { "clients": "all" } })),
    )
    .await;
    let (_, clients) = h.get("/api/clients", &token).await;
    assert_eq!(names(&clients), ["private", "shared"]);

    // Members cannot change their own role.
    let (status, _) = h
        .call(
            reqwest::Method::PATCH,
            &format!("/api/users/{member_id}"),
            &token,
            Some(json!({ "role": "admin" })),
        )
        .await;
    assert_eq!(status, 403);

    // Own password: the old one is needed; other sessions end.
    let other = h.login(MEMBER, MEMBER_PASSWORD).await.unwrap();
    let (status, _) = h
        .call(
            reqwest::Method::PUT,
            "/api/me/password",
            &token,
            Some(json!({ "current": "wrong wrong wrong", "password": "a brand new password" })),
        )
        .await;
    assert_eq!(status, 403);
    let (status, _) = h
        .call(
            reqwest::Method::PUT,
            "/api/me/password",
            &token,
            Some(json!({ "current": MEMBER_PASSWORD, "password": "a brand new password" })),
        )
        .await;
    assert_eq!(status, 204);
    assert_eq!(h.get("/api/me", &token).await.0, 200, "this session stays");
    assert_eq!(h.get("/api/me", &other).await.0, 401, "others end");

    // Disabling ends the session and sign-in.
    let (status, _) = h
        .call(
            reqwest::Method::PATCH,
            &format!("/api/users/{member_id}"),
            &admin,
            Some(json!({ "disabled": true })),
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(h.get("/api/me", &token).await.0, 401);
    assert_eq!(
        h.login(MEMBER, "a brand new password").await,
        Err(StatusCode::UNAUTHORIZED)
    );

    // Removal.
    let (status, _) = h
        .call(
            reqwest::Method::DELETE,
            &format!("/api/users/{member_id}"),
            &admin,
            None,
        )
        .await;
    assert_eq!(status, 204);
    let (_, users) = h.get("/api/users", &admin).await;
    assert_eq!(users.as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn there_is_always_an_enabled_admin() {
    let h = Harness::start().await;
    let admin = h.login(EMAIL, PASSWORD).await.unwrap();
    let (_, users) = h.get("/api/users", &admin).await;
    let id = users[0]["id"].as_str().unwrap().to_owned();
    for change in [json!({ "role": "member" }), json!({ "disabled": true })] {
        let (status, body) = h
            .call(
                reqwest::Method::PATCH,
                &format!("/api/users/{id}"),
                &admin,
                Some(change),
            )
            .await;
        assert_eq!(status, 400, "{body}");
    }
    let (status, _) = h
        .call(
            reqwest::Method::DELETE,
            &format!("/api/users/{id}"),
            &admin,
            None,
        )
        .await;
    assert_eq!(status, 400);

    // With a second admin the first may step down.
    let (status, _) = h
        .call(
            reqwest::Method::POST,
            "/api/users",
            &admin,
            Some(json!({ "email": "second@example.com", "password": PASSWORD, "role": "admin" })),
        )
        .await;
    assert_eq!(status, 201);
    let (status, _) = h
        .call(
            reqwest::Method::PATCH,
            &format!("/api/users/{id}"),
            &admin,
            Some(json!({ "role": "member" })),
        )
        .await;
    assert_eq!(status, 200);
    // The demoted session is now a member.
    assert_eq!(h.get("/api/users", &admin).await.0, 403);
}

#[tokio::test]
async fn the_admin_from_before_users_signs_in_as_the_first_admin() {
    const LEGACY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("manager.duckdb");
    {
        // A database from before users: one row in `admin`, a live session.
        let db = osbmanager::db::Database::open(&path).unwrap();
        let conn = db.lock().unwrap();
        conn.execute("DROP TABLE users", []).unwrap();
        conn.execute("ALTER TABLE admin_sessions DROP COLUMN user_id", [])
            .unwrap();
        let hash = osbmanager::auth::hash_password(EMAIL, PASSWORD).unwrap();
        conn.execute(
            "INSERT INTO admin (id, email, password_hash) VALUES (1, ?1, ?2)",
            [EMAIL, hash.as_str()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?1, ?2)",
            duckdb::params![
                osbmanager::auth::token_hash(LEGACY),
                osbmanager::auth::now() + 3600
            ],
        )
        .unwrap();
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let config = AppConfig {
        public_url: base.clone(),
        sandbox_root: "/sandbox".into(),
        sandbox_manager_url: base.clone(),
        sandbox_image: "unused".into(),
        sandbox_add_host: None,
        sandbox_network: "osb-sandboxes".into(),
        manager_container: None,
    };
    // No env credentials: the stored admin must carry over.
    let state = AppState::open(&path, None, None, config).unwrap();
    let app = routes::router().with_state(state);
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let h = Harness {
        base,
        http: reqwest::Client::new(),
        _dir: dir,
    };
    let (_, setup) = h
        .http
        .get(h.url("/api/setup"))
        .send()
        .await
        .map(|r| (r.status(), r))
        .unwrap();
    assert_eq!(setup.json::<Value>().await.unwrap()["required"], false);
    let (status, me) = h.get("/api/me", LEGACY).await;
    assert_eq!(status, 200, "a session from before stays signed in");
    assert_eq!(me["role"], "admin");
    let token = h.login(EMAIL, PASSWORD).await.unwrap();
    let (_, me) = h.get("/api/me", &token).await;
    assert_eq!(me["role"], "admin");
    assert_eq!(me["email"], EMAIL);
}
