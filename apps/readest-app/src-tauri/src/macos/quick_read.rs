//! macOS Quick-Read ("随手朗读") bridge between Swift AppKit/AX module and Tauri frontend.
//!
//! Strictly initialized only when `is_voice_app_local_config(app.config())` is true.
//! Manages:
//! - Monotonic `request_id` cancellation tracking
//! - Frontend `quick_read_ready` handshake & pending event queue (prevents cold-start lost triggers)
//! - Forwarding Swift native events (`trigger_requested`, `extracted`, `control`, `select_voice`, `set_rate`, `setting_changed`)
//! - Pushing live state, voice lists, and settings back to Swift `NSPanel` & `NSStatusItem`
//! - Exposing `quick_read_*` Tauri commands

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

use crate::playback_arbiter;

pub const QUICK_READ_TRIGGER_EVENT: &str = "quick-read-trigger";
pub const QUICK_READ_CONTROL_EVENT: &str = "quick-read-control";
pub const QUICK_READ_SELECT_VOICE_EVENT: &str = "quick-read-select-voice";
pub const QUICK_READ_SET_RATE_EVENT: &str = "quick-read-set-rate";
pub const QUICK_READ_SETTING_EVENT: &str = "quick-read-setting-changed";
pub const QUICK_READ_OWNER_ID: &str = "quick-read";

#[cfg(readest_voice_local)]
#[allow(dead_code)]
mod ffi {
    use std::os::raw::c_char;

    pub type EventCallback = extern "C" fn(*const c_char);

    extern "C" {
        pub fn qr_mac_init();
        pub fn qr_mac_reveal_orb();
        pub fn qr_mac_ensure_orb_visible();
        pub fn qr_mac_trigger_selection(
            request: *const c_char,
            mode: *const c_char,
            token: *const c_char,
        );
        pub fn qr_mac_set_callback(cb: Option<EventCallback>);
        pub fn qr_mac_trigger(
            request_id: *const c_char,
            mode: *const c_char,
            explicit_text: *const c_char,
        );
        pub fn qr_mac_read_result(request_id: *const c_char, text: *const c_char);
        pub fn qr_mac_extract_next_reply(request_id: *const c_char, next_reply_key: *const c_char);
        pub fn qr_mac_update_state(json: *const c_char);
        pub fn qr_mac_update_settings(json: *const c_char);
        pub fn qr_mac_update_voices(json: *const c_char);
        pub fn qr_mac_is_ax_trusted() -> bool;
        pub fn qr_mac_prompt_ax_permission() -> bool;
        pub fn qr_mac_open_ax_settings();
        pub fn qr_mac_play_earcon(kind: *const c_char);
        pub fn qr_mac_copy_hotkey_status_json() -> *mut c_char;
        pub fn qr_mac_free_string(ptr: *mut c_char);
        pub fn qr_mac_clear_cached_turns();
        pub fn qr_mac_shutdown();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractedBlock {
    pub kind: String,
    pub text: String,
    #[serde(default)]
    pub is_code_block: bool,
    #[serde(default)]
    pub start_utf16: usize,
    #[serde(default)]
    pub end_utf16: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickReadTriggerPayload {
    pub request_id: String,
    pub mode: String,
    pub source_kind: String,
    pub source_bundle_id: String,
    pub source_app_name: String,
    pub extractor_name: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub blocks: Vec<ExtractedBlock>,
    #[serde(default)]
    pub char_count: usize,
    pub clipboard_age_sec: Option<f64>,
    #[serde(default)]
    pub selection_truncated_to_reply_end: bool,
    #[serde(default)]
    pub partial_content_warning: bool,
    #[serde(default)]
    pub has_next_reply: bool,
    pub next_reply_key: Option<String>,
    pub confidence: String,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub candidates: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeEventEnvelope {
    event: String,
    action: Option<String>,
    payload: Option<QuickReadTriggerPayload>,
    setting_key: Option<String>,
    setting_value: Option<String>,
    voice_id: Option<String>,
    engine: Option<String>,
    rate: Option<f64>,
    reason: Option<String>,
    selection_token: Option<String>,
}

#[derive(Debug, Default)]
struct BridgeInner {
    initialized: bool,
    frontend_ready: bool,
    next_seq: u64,
    active_request_id: Option<String>,
    pending_payloads: VecDeque<QuickReadTriggerPayload>,
    pending_navigation: bool,
    pending_settings: std::collections::BTreeMap<String, String>,
}

pub struct QuickReadBridgeState {
    inner: Mutex<BridgeInner>,
}

impl Default for QuickReadBridgeState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(BridgeInner::default()),
        }
    }
}

impl QuickReadBridgeState {
    pub fn allocate_request_id(&self) -> String {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_seq = inner.next_seq.wrapping_add(1);
        let id = format!("qr-{}", inner.next_seq);
        inner.active_request_id = Some(id.clone());
        // Drop any stale buffered cold-start payload so an older request can never replay later.
        inner.pending_payloads.clear();
        id
    }

    pub fn clear_active_request(&self) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.active_request_id = None;
        inner.pending_payloads.clear();
    }

    pub fn enqueue_or_deliver(
        &self,
        payload: QuickReadTriggerPayload,
    ) -> Option<QuickReadTriggerPayload> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.active_request_id.as_deref() != Some(payload.request_id.as_str()) {
            // Superseded by a newer trigger or stopped while AX extraction was in flight.
            return None;
        }
        if inner.frontend_ready {
            Some(payload)
        } else {
            // Keep only the latest pending cold-start trigger (never stack stale requests).
            inner.pending_payloads.clear();
            inner.pending_payloads.push_back(payload);
            None
        }
    }

    pub fn mark_ready_and_drain(&self) -> Vec<QuickReadTriggerPayload> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.frontend_ready = true;
        let active_id = inner.active_request_id.clone();
        inner
            .pending_payloads
            .drain(..)
            .filter(|p| active_id.as_deref() == Some(p.request_id.as_str()))
            .collect()
    }
}

static GLOBAL_APP_HANDLE: OnceLock<AppHandle> = OnceLock::new();

#[cfg(readest_voice_local)]
extern "C" fn on_native_event(json_ptr: *const std::os::raw::c_char) {
    if json_ptr.is_null() {
        return;
    }
    let raw = unsafe { std::ffi::CStr::from_ptr(json_ptr) }
        .to_string_lossy()
        .into_owned();
    let Some(app) = GLOBAL_APP_HANDLE.get().cloned() else {
        return;
    };
    handle_native_event(&app, &raw);
}

#[allow(dead_code)]
fn handle_native_event(app: &AppHandle, raw_json: &str) {
    let Ok(evt) = serde_json::from_str::<NativeEventEnvelope>(raw_json) else {
        log::warn!("[quick_read] failed to parse native event JSON");
        return;
    };
    let state = app.state::<QuickReadBridgeState>();

    match evt.event.as_str() {
        "trigger_requested" => {
            let mode = evt.action.as_deref().unwrap_or("selection");
            let request_id = state.allocate_request_id();
            #[cfg(readest_voice_local)]
            {
                use std::ffi::CString;
                let c_id = CString::new(request_id).unwrap();
                let c_mode = CString::new(mode).unwrap();
                let c_text = evt.reason.as_deref().and_then(|s| CString::new(s).ok());
                if mode == "result_read" {
                    if let Some(text) = c_text {
                        unsafe { ffi::qr_mac_read_result(c_id.as_ptr(), text.as_ptr()) };
                    }
                    return;
                }
                if let Some(token) = evt.selection_token {
                    if matches!(mode, "selection" | "from_here") {
                        if let Ok(token) = CString::new(token) {
                            unsafe {
                                ffi::qr_mac_trigger_selection(
                                    c_id.as_ptr(),
                                    c_mode.as_ptr(),
                                    token.as_ptr(),
                                )
                            };
                        }
                    }
                    return;
                }
                unsafe {
                    ffi::qr_mac_trigger(
                        c_id.as_ptr(),
                        c_mode.as_ptr(),
                        c_text.as_ref().map_or(std::ptr::null(), |c| c.as_ptr()),
                    );
                }
            }
            #[cfg(not(readest_voice_local))]
            {
                let _ = (request_id, mode);
            }
        }
        "extracted" => {
            let Some(payload) = evt.payload else { return };
            // Do not log `payload.text` (privacy rule: never log AI conversation text).
            if let Some(ready_payload) = state.enqueue_or_deliver(payload) {
                if !ready_payload.text.is_empty() && ready_payload.error_code.is_none() {
                    playback_arbiter::claim_and_broadcast(app, QUICK_READ_OWNER_ID);
                }
                // Targeted delivery to `main` window only (prevents duplicate synthesis in detached readers).
                let _ = app.emit_to("main", QUICK_READ_TRIGGER_EVENT, ready_payload);
            }
        }
        "control" => {
            let action = evt.action.as_deref().unwrap_or("");
            if action == "stop" {
                state.clear_active_request();
                #[cfg(readest_voice_local)]
                unsafe {
                    ffi::qr_mac_clear_cached_turns();
                }
            } else if action == "open_main_window" {
                show_main_window(app);
                return;
            } else if action == "open_quick_read_settings" {
                show_main_window(app);
                let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                if !inner.frontend_ready {
                    inner.pending_navigation = true;
                    return;
                }
            }
            let _ = app.emit_to(
                "main",
                QUICK_READ_CONTROL_EVENT,
                serde_json::json!({
                    "action": action,
                    "reason": evt.reason,
                }),
            );
        }
        "select_voice" => {
            if let Some(voice_id) = evt.voice_id {
                let _ = app.emit_to(
                    "main",
                    QUICK_READ_SELECT_VOICE_EVENT,
                    serde_json::json!({ "voiceId": voice_id, "engine": evt.engine }),
                );
            }
        }
        "set_rate" => {
            if let Some(rate) = evt.rate {
                let _ = app.emit_to(
                    "main",
                    QUICK_READ_SET_RATE_EVENT,
                    serde_json::json!({ "rate": rate }),
                );
            }
        }
        "setting_changed" => {
            if let (Some(key), Some(val)) = (evt.setting_key, evt.setting_value) {
                {
                    let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if !inner.frontend_ready {
                        inner.pending_settings.insert(key, val);
                        return;
                    }
                }
                let _ = app.emit_to(
                    "main",
                    QUICK_READ_SETTING_EVENT,
                    serde_json::json!({ "key": key, "value": val }),
                );
            }
        }
        _ => {}
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        super::window::restore_main_window_frame(&window);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub fn init_if_voice_local(app: &AppHandle, voice_app_local: bool) {
    if !voice_app_local || !is_voice_bundle(app) {
        return;
    }
    let _ = GLOBAL_APP_HANDLE.set(app.clone());
    let state = app.state::<QuickReadBridgeState>();
    let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    if inner.initialized {
        return;
    }
    inner.initialized = true;
    drop(inner);

    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_set_callback(Some(on_native_event));
        ffi::qr_mac_init();
    }
    log::info!("[quick_read] macOS native quick-read initialized");
}

pub fn is_voice_bundle(app: &AppHandle) -> bool {
    cfg!(readest_voice_local) && app.config().identifier == "com.readest.voice.local"
}

pub fn ensure_orb_visible(app: &AppHandle) {
    if !is_voice_bundle(app) {
        return;
    }
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_ensure_orb_visible()
    };
}

#[tauri::command]
pub fn quick_read_reveal_orb(app: AppHandle) -> Result<(), String> {
    if !is_voice_bundle(&app) {
        return Err("随手朗读仅适用于 Readest Voice".into());
    }
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_reveal_orb()
    };
    Ok(())
}

pub fn shutdown() {
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_shutdown();
    }
}

// MARK: - Tauri Commands (registered in lib.rs, build.rs, capabilities/default.json)

#[tauri::command]
pub fn quick_read_ready(app: AppHandle) -> Result<(), String> {
    let state = app.state::<QuickReadBridgeState>();
    let pending = state.mark_ready_and_drain();
    let (navigation, settings) = {
        let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            std::mem::take(&mut inner.pending_navigation),
            std::mem::take(&mut inner.pending_settings),
        )
    };
    for (key, value) in settings {
        let _ = app.emit_to(
            "main",
            QUICK_READ_SETTING_EVENT,
            serde_json::json!({ "key": key, "value": value }),
        );
    }
    if navigation {
        let _ = app.emit_to(
            "main",
            QUICK_READ_CONTROL_EVENT,
            serde_json::json!({ "action": "open_quick_read_settings" }),
        );
    }
    for payload in pending {
        if !payload.text.is_empty() && payload.error_code.is_none() {
            playback_arbiter::claim_and_broadcast(&app, QUICK_READ_OWNER_ID);
        }
        let _ = app.emit_to("main", QUICK_READ_TRIGGER_EVENT, payload);
    }
    Ok(())
}

#[tauri::command]
pub fn quick_read_sync_state(state_json: String) -> Result<(), String> {
    #[cfg(readest_voice_local)]
    {
        let c = std::ffi::CString::new(state_json).map_err(|e| e.to_string())?;
        unsafe { ffi::qr_mac_update_state(c.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = state_json;
    Ok(())
}

#[tauri::command]
pub fn quick_read_sync_settings(settings_json: String) -> Result<(), String> {
    #[cfg(readest_voice_local)]
    {
        let c = std::ffi::CString::new(settings_json).map_err(|e| e.to_string())?;
        unsafe { ffi::qr_mac_update_settings(c.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = settings_json;
    Ok(())
}

#[tauri::command]
pub fn quick_read_sync_voices(voices_json: String) -> Result<(), String> {
    #[cfg(readest_voice_local)]
    {
        let c = std::ffi::CString::new(voices_json).map_err(|e| e.to_string())?;
        unsafe { ffi::qr_mac_update_voices(c.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = voices_json;
    Ok(())
}

#[tauri::command]
pub fn quick_read_trigger(app: AppHandle, mode: String) -> Result<String, String> {
    let state = app.state::<QuickReadBridgeState>();
    let request_id = state.allocate_request_id();
    #[cfg(readest_voice_local)]
    {
        let c_id = std::ffi::CString::new(request_id.clone()).map_err(|e| e.to_string())?;
        let c_mode = std::ffi::CString::new(mode).map_err(|e| e.to_string())?;
        unsafe { ffi::qr_mac_trigger(c_id.as_ptr(), c_mode.as_ptr(), std::ptr::null()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = mode;
    Ok(request_id)
}

#[tauri::command]
pub fn quick_read_extract_next_reply(
    app: AppHandle,
    next_reply_key: String,
) -> Result<String, String> {
    let state = app.state::<QuickReadBridgeState>();
    let request_id = state.allocate_request_id();
    #[cfg(readest_voice_local)]
    {
        let c_id = std::ffi::CString::new(request_id.clone()).map_err(|e| e.to_string())?;
        let c_key = std::ffi::CString::new(next_reply_key).map_err(|e| e.to_string())?;
        unsafe { ffi::qr_mac_extract_next_reply(c_id.as_ptr(), c_key.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = next_reply_key;
    Ok(request_id)
}

#[tauri::command]
pub fn quick_read_get_ax_status() -> bool {
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_is_ax_trusted()
    }
    #[cfg(not(readest_voice_local))]
    {
        false
    }
}

#[tauri::command]
pub fn quick_read_prompt_ax_permission() -> bool {
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_prompt_ax_permission()
    }
    #[cfg(not(readest_voice_local))]
    {
        false
    }
}

#[tauri::command]
pub fn quick_read_open_ax_settings() {
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_open_ax_settings();
    }
}

#[tauri::command]
pub fn quick_read_play_earcon(kind: String) {
    #[cfg(readest_voice_local)]
    if let Ok(c) = std::ffi::CString::new(kind) {
        unsafe { ffi::qr_mac_play_earcon(c.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = kind;
}

#[tauri::command]
pub fn quick_read_get_hotkey_status() -> String {
    #[cfg(readest_voice_local)]
    unsafe {
        let ptr = ffi::qr_mac_copy_hotkey_status_json();
        if ptr.is_null() {
            return "[]".into();
        }
        let s = std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned();
        ffi::qr_mac_free_string(ptr);
        s
    }
    #[cfg(not(readest_voice_local))]
    {
        "[]".into()
    }
}

#[tauri::command]
pub fn quick_read_open_main_window(app: AppHandle) {
    show_main_window(&app);
}

#[cfg(test)]
mod tests {
    use super::{NativeEventEnvelope, QuickReadBridgeState, QuickReadTriggerPayload};

    fn make_payload(id: &str, text: &str) -> QuickReadTriggerPayload {
        QuickReadTriggerPayload {
            request_id: id.to_owned(),
            mode: "selection".into(),
            source_kind: "selection".into(),
            source_bundle_id: "com.google.antigravity".into(),
            source_app_name: "Antigravity".into(),
            extractor_name: "selection_exact".into(),
            text: text.into(),
            blocks: vec![],
            char_count: text.chars().count(),
            clipboard_age_sec: None,
            selection_truncated_to_reply_end: false,
            partial_content_warning: false,
            has_next_reply: false,
            next_reply_key: None,
            confidence: "high".into(),
            error_code: None,
            error_message: None,
            candidates: None,
        }
    }

    #[test]
    fn native_selection_events_accept_one_time_tokens_and_legacy_service_text() {
        let selection: NativeEventEnvelope = serde_json::from_value(serde_json::json!({
            "event": "trigger_requested", "action": "from_here", "selectionToken": "snapshot-123"
        }))
        .unwrap();
        assert_eq!(selection.selection_token.as_deref(), Some("snapshot-123"));
        assert!(selection.reason.is_none());
        let service: NativeEventEnvelope = serde_json::from_value(serde_json::json!({
            "event": "trigger_requested", "action": "selection", "reason": "service selection"
        }))
        .unwrap();
        assert!(service.selection_token.is_none());
        assert_eq!(service.reason.as_deref(), Some("service selection"));
    }

    #[test]
    fn result_read_event_carries_the_translated_text_without_a_selection_token() {
        let event: NativeEventEnvelope = serde_json::from_value(serde_json::json!({
            "event": "trigger_requested", "action": "result_read", "reason": "译文"
        }))
        .unwrap();
        assert_eq!(event.action.as_deref(), Some("result_read"));
        assert_eq!(event.reason.as_deref(), Some("译文"));
        assert!(event.selection_token.is_none());
    }

    #[test]
    fn superseded_extraction_is_dropped() {
        let state = QuickReadBridgeState::default();
        let id1 = state.allocate_request_id();
        let id2 = state.allocate_request_id();
        assert!(state
            .enqueue_or_deliver(make_payload(&id1, "old"))
            .is_none());
        let drained = state.mark_ready_and_drain();
        assert!(drained.is_empty());

        let delivered = state.enqueue_or_deliver(make_payload(&id2, "new"));
        assert_eq!(delivered.unwrap().text, "new");
    }

    #[test]
    fn cold_start_buffers_only_latest_trigger_until_ready() {
        let state = QuickReadBridgeState::default();
        let id1 = state.allocate_request_id();
        assert!(state
            .enqueue_or_deliver(make_payload(&id1, "first"))
            .is_none());

        let id2 = state.allocate_request_id();
        assert!(state
            .enqueue_or_deliver(make_payload(&id2, "second"))
            .is_none());

        let drained = state.mark_ready_and_drain();
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].text, "second");
    }

    #[test]
    fn stop_after_buffering_clears_cold_start_queue() {
        let state = QuickReadBridgeState::default();
        let id1 = state.allocate_request_id();
        assert!(state
            .enqueue_or_deliver(make_payload(&id1, "buffered"))
            .is_none());
        state.clear_active_request();
        let drained = state.mark_ready_and_drain();
        assert!(drained.is_empty());
    }

    #[test]
    fn stop_clears_active_request_so_late_extraction_is_discarded() {
        let state = QuickReadBridgeState::default();
        let id1 = state.allocate_request_id();
        state.mark_ready_and_drain();
        state.clear_active_request();
        assert!(state
            .enqueue_or_deliver(make_payload(&id1, "late"))
            .is_none());
    }
}
