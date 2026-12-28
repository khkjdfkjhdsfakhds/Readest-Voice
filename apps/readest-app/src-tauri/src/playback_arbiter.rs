//! App-wide playback ownership arbiter.
//!
//! Each WebView (the main library window, detached reader windows, and quick-read)
//! has its own JS `TTSSessionManager` singleton. Without a Rust-side arbiter,
//! starting Quick-Read while a detached reader window is playing would emit two
//! simultaneous voices. Any playback source claims ownership here before playing;
//! previous owners receive a `playback-yield` event and must stop immediately.

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};

pub const PLAYBACK_YIELD_EVENT: &str = "playback-yield";

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackYieldPayload {
    pub winner_owner_id: String,
    pub generation: u64,
}

#[derive(Debug, Default)]
struct ArbiterInner {
    active_owner: Option<String>,
    generation: u64,
}

pub struct PlaybackArbiter {
    inner: Mutex<ArbiterInner>,
}

impl Default for PlaybackArbiter {
    fn default() -> Self {
        Self {
            inner: Mutex::new(ArbiterInner::default()),
        }
    }
}

impl PlaybackArbiter {
    /// Atomically claim playback ownership for `owner_id`.
    /// Returns `(generation, previous_owner_to_yield)`.
    pub fn claim(&self, owner_id: &str) -> (u64, Option<String>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.generation = inner.generation.wrapping_add(1);
        let gen = inner.generation;
        let prev = inner.active_owner.replace(owner_id.to_owned());
        let displaced = prev.filter(|p| p != owner_id);
        (gen, displaced)
    }

    /// Release ownership only if `owner_id` (and optionally `generation`) still holds it.
    pub fn release(&self, owner_id: &str, generation: Option<u64>) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let owner_matches = inner.active_owner.as_deref() == Some(owner_id);
        let gen_matches = generation.map_or(true, |g| g == inner.generation);
        if owner_matches && gen_matches {
            inner.active_owner = None;
            return true;
        }
        false
    }

    #[cfg(test)]
    pub fn current(&self) -> (Option<String>, u64) {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        (inner.active_owner.clone(), inner.generation)
    }
}

pub fn claim_and_broadcast<R: tauri::Runtime>(app: &AppHandle<R>, owner_id: &str) -> u64 {
    let arbiter = app.state::<PlaybackArbiter>();
    let (generation, displaced) = arbiter.claim(owner_id);
    if displaced.is_some() {
        let payload = PlaybackYieldPayload {
            winner_owner_id: owner_id.to_owned(),
            generation,
        };
        let _ = app.emit(PLAYBACK_YIELD_EVENT, payload);
    }
    generation
}

#[tauri::command]
pub fn claim_playback_owner(app: AppHandle, owner_id: String) -> Result<u64, String> {
    let trimmed = owner_id.trim();
    if trimmed.is_empty() {
        return Err("owner_id must not be empty".into());
    }
    Ok(claim_and_broadcast(&app, trimmed))
}

#[tauri::command]
pub fn release_playback_owner(
    app: AppHandle,
    owner_id: String,
    generation: Option<u64>,
) -> bool {
    let arbiter = app.state::<PlaybackArbiter>();
    arbiter.release(owner_id.trim(), generation)
}

#[cfg(test)]
mod tests {
    use super::PlaybackArbiter;

    #[test]
    fn claiming_displaces_previous_owner_and_bumps_generation() {
        let arbiter = PlaybackArbiter::default();
        let (g1, d1) = arbiter.claim("reader-book-1");
        assert_eq!(g1, 1);
        assert_eq!(d1, None);

        let (g2, d2) = arbiter.claim("quick-read");
        assert_eq!(g2, 2);
        assert_eq!(d2.as_deref(), Some("reader-book-1"));

        // Re-claiming by same owner bumps generation without displacing self
        let (g3, d3) = arbiter.claim("quick-read");
        assert_eq!(g3, 3);
        assert_eq!(d3, None);
    }

    #[test]
    fn stale_owner_cannot_release_active_owner() {
        let arbiter = PlaybackArbiter::default();
        let (g1, _) = arbiter.claim("reader-1");
        let (g2, _) = arbiter.claim("quick-read");

        assert!(!arbiter.release("reader-1", Some(g1)));
        assert!(!arbiter.release("quick-read", Some(g1)));
        assert_eq!(arbiter.current().0.as_deref(), Some("quick-read"));

        assert!(arbiter.release("quick-read", Some(g2)));
        assert_eq!(arbiter.current().0, None);
    }

    #[test]
    fn release_without_generation_matches_owner_id() {
        let arbiter = PlaybackArbiter::default();
        arbiter.claim("quick-read");
        assert!(!arbiter.release("reader-2", None));
        assert!(arbiter.release("quick-read", None));
        assert_eq!(arbiter.current().0, None);
    }
}
