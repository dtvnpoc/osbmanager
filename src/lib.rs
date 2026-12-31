pub mod apps;
pub mod auth;
pub mod automations;
pub mod bridge;
mod code;
pub mod compression;
pub mod db;
pub mod discord;
pub mod docker;
pub mod error;
mod git_profile;
pub mod live;
mod logins;
pub mod network;
pub mod plugin_updates;
pub mod push;
pub mod routes;
pub mod sandbox;
pub mod settings;
mod skills;
pub mod state;
mod streams;
mod sync;
pub mod tunnel;
pub mod unified;
pub mod users;
mod vault;
mod vscode_profile;
pub mod webhooks;

pub use error::{ApiError, Result};
pub use state::AppState;

/// Whether a computer filter covers `client`. Empty: every computer.
/// `!id` entries exclude: a list of only exclusions means every computer
/// except those (computers added later included); with named ids too, the
/// named ones minus the excluded.
pub fn client_matches(filter: &[String], client: &str) -> bool {
    if filter.iter().any(|e| e.strip_prefix('!') == Some(client)) {
        return false;
    }
    let mut named = filter.iter().filter(|e| !e.starts_with('!'));
    let first = named.next();
    first.is_none() || first.is_some_and(|e| e == client) || named.any(|e| e == client)
}

#[cfg(test)]
mod client_filter_tests {
    use super::client_matches;

    #[test]
    fn exclusions_cover_every_other_computer() {
        let f = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(client_matches(&[], "a"));
        assert!(client_matches(&f(&["a"]), "a"));
        assert!(!client_matches(&f(&["a"]), "b"));
        assert!(!client_matches(&f(&["!thedt"]), "thedt"));
        assert!(client_matches(&f(&["!thedt"]), "added-later"));
        assert!(!client_matches(&f(&["a", "!a"]), "a"));
    }
}
