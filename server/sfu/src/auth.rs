//! Who may join a group call's room: a signed-in Televo account that is
//! "joined" in that group call (scripts/sql/099), while the call goes on.
//! Asked of Supabase itself, so the router holds no copy of the rules.

use serde::Deserialize;

pub trait Authorize: Send + Sync + 'static {
    /// The user id behind `token`, if that user is in group call `group`.
    fn authorize(&self, token: &str, group: &str) -> impl std::future::Future<Output = Result<String, String>> + Send;
}

pub struct Supabase {
    http: reqwest::Client,
    url: String,
    anon_key: String,
    service_key: String,
}

impl Supabase {
    pub fn new(url: String, anon_key: String, service_key: String) -> Self {
        Supabase { http: reqwest::Client::new(), url: url.trim_end_matches('/').to_string(), anon_key, service_key }
    }
}

#[derive(Deserialize)]
struct User {
    id: String,
}

fn looks_like_uuid(s: &str) -> bool {
    s.len() == 36 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
}

impl Authorize for Supabase {
    async fn authorize(&self, token: &str, group: &str) -> Result<String, String> {
        if !looks_like_uuid(group) {
            return Err("invalid call".into());
        }
        let user: User = self
            .http
            .get(format!("{}/auth/v1/user", self.url))
            .header("apikey", &self.anon_key)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| "auth unavailable".to_string())?
            .error_for_status()
            .map_err(|_| "not signed in".to_string())?
            .json()
            .await
            .map_err(|_| "not signed in".to_string())?;
        if !looks_like_uuid(&user.id) {
            return Err("not signed in".into());
        }
        let rows: Vec<serde_json::Value> = self
            .http
            .get(format!(
                "{}/rest/v1/group_call_members?group_call_id=eq.{group}&user_id=eq.{}&status=eq.joined&select=user_id,group_calls!inner(ended_at)&group_calls.ended_at=is.null",
                self.url, user.id
            ))
            .header("apikey", &self.service_key)
            .bearer_auth(&self.service_key)
            .send()
            .await
            .map_err(|_| "membership check unavailable".to_string())?
            .error_for_status()
            .map_err(|_| "membership check failed".to_string())?
            .json()
            .await
            .map_err(|_| "membership check failed".to_string())?;
        if rows.is_empty() {
            return Err("not in this call".into());
        }
        Ok(user.id)
    }
}
