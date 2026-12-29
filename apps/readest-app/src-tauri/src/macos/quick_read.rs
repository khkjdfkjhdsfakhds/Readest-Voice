//! macOS Quick-Read ("随手朗读") bridge between Swift AppKit/AX module and Tauri frontend.
//!
//! Strictly initialized only when `is_voice_app_local_config(app.config())` is true.
//! Manages:
//! - Monotonic `request_id` cancellation tracking
//! - Frontend `quick_read_ready` handshake & pending event queue (prevents cold-start lost triggers)
//! - Forwarding Swift native events (`trigger_requested`, `extracted`, `control`, `select_voice`, `set_rate`, `setting_changed`)
//! - Pushing live state, voice lists, and settings back to Swift `NSPanel` & `NSStatusItem`
//! - Exposing `quick_read_*` Tauri commands

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::future::{poll_fn, Future};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::task::Poll;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio_util::sync::CancellationToken;

use crate::playback_arbiter;

pub const QUICK_READ_TRIGGER_EVENT: &str = "quick-read-trigger";
pub const QUICK_READ_CONTROL_EVENT: &str = "quick-read-control";
pub const QUICK_READ_SELECT_VOICE_EVENT: &str = "quick-read-select-voice";
const QUICK_READ_SETTINGS_NAVIGATION_EVENT: &str = "quick-read-settings-navigation";
const QUICK_READ_REFRESH_VOICES_EVENT: &str = "quick-read-refresh-voices";
pub const QUICK_READ_SET_RATE_EVENT: &str = "quick-read-set-rate";
pub const QUICK_READ_SETTING_EVENT: &str = "quick-read-setting-changed";
pub const QUICK_READ_OWNER_ID: &str = "quick-read";

#[cfg(readest_voice_local)]
#[allow(dead_code)]
mod ffi {
    use std::os::raw::c_char;

    pub type EventCallback = extern "C" fn(*const c_char);
    pub type SystemSpeechCallback = extern "C" fn(*const c_char, *const u8, isize, *const c_char);

    extern "C" {
        pub fn qr_mac_init();
        pub fn qr_mac_cache(
            operation: i32,
            epoch: u64,
            key: *const c_char,
            data: *const u8,
            len: isize,
            callback: extern "C" fn(*const u8, isize),
        );
        pub fn qr_mac_update_highlight(json: *const c_char);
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
        pub fn qr_mac_read_result(
            request_id: *const c_char,
            text: *const c_char,
            privacy: *const c_char,
        );
        pub fn qr_mac_extract_next_reply(request_id: *const c_char, next_reply_key: *const c_char);
        pub fn qr_mac_update_state(json: *const c_char);
        pub fn qr_mac_update_settings(json: *const c_char);
        pub fn qr_mac_update_voices(json: *const c_char);
        pub fn qr_mac_voice_feedback(message: *const c_char);
        pub fn qr_mac_is_ax_trusted() -> bool;
        pub fn qr_mac_prompt_ax_permission() -> bool;
        pub fn qr_mac_open_ax_settings();
        pub fn qr_mac_set_request_state(id: *const c_char, seq: u64, lifecycle: *const c_char);
        pub fn qr_mac_play_earcon(kind: *const c_char, id: *const c_char);
        pub fn qr_mac_copy_hotkey_status_json() -> *mut c_char;
        pub fn qr_mac_free_string(ptr: *mut c_char);
        pub fn qr_mac_shutdown();
        pub fn qr_mac_system_voices() -> *mut c_char;
        pub fn qr_mac_system_synthesize(
            id: *const c_char,
            voice: *const c_char,
            text: *const c_char,
            callback: Option<SystemSpeechCallback>,
        );
        pub fn qr_mac_system_cancel(id: *const c_char);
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
    pub block_id: Option<String>,
    #[serde(default)]
    pub source_spans: Vec<QuickReadSourceSpan>,
    pub start_utf16: Option<usize>,
    #[serde(default)]
    pub end_utf16: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickReadSourceSpan {
    block_id: String,
    start_utf16: Option<usize>,
    end_utf16: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    block_offset_utf16: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickReadSourceMap {
    pid: i32,
    window_identity: u32,
    element_identity: String,
    content_revision: String,
    original_range: QuickReadSourceSpan,
    allow_follow_highlight: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickReadTriggerPayload {
    pub request_id: String,
    #[serde(default)]
    pub state_seq: u64,
    #[serde(default)]
    pub lifecycle: RequestLifecycle,
    pub mode: String,
    pub source_kind: String,
    #[serde(flatten)]
    pub source_privacy: SourcePrivacy,
    pub source_bundle_id: String,
    pub source_app_name: String,
    pub extractor_name: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub blocks: Vec<ExtractedBlock>,
    pub source_map: Option<QuickReadSourceMap>,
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

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum SourceOrigin {
    AxSelection,
    AxMainContent,
    Clipboard,
    MacosService,
    DerivedTranslation,
    QuickResult,
    #[default]
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SourcePrivacy {
    source_origin: SourceOrigin,
    origin_chain: Option<Vec<SourceOrigin>>,
    allow_disk_cache: bool,
}

impl SourcePrivacy {
    fn restrict(&mut self) {
        use SourceOrigin::*;
        let chain = self.origin_chain.as_deref().unwrap_or_default();
        let trusted_chain = matches!(chain.first(), Some(&AxSelection | &AxMainContent))
            && chain.iter().all(|origin| {
                matches!(
                    origin,
                    AxSelection | AxMainContent | DerivedTranslation | QuickResult
                )
            });
        self.allow_disk_cache &= match self.source_origin {
            AxSelection | AxMainContent => chain.is_empty() || trusted_chain,
            DerivedTranslation | QuickResult => trusted_chain,
            _ => false,
        };
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeEventEnvelope {
    event: String,
    action: Option<String>,
    payload: Option<QuickReadTriggerPayload>,
    setting_key: Option<String>,
    setting_value: Option<String>,
    voice_selection: Option<VoiceSelection>,
    service_id: Option<String>,
    rate: Option<f64>,
    reason: Option<String>,
    #[cfg_attr(not(readest_voice_local), allow(dead_code))]
    explicit_text: Option<String>,
    request_id: Option<String>,
    #[cfg_attr(not(readest_voice_local), allow(dead_code))]
    selection_token: Option<String>,
    #[cfg_attr(not(readest_voice_local), allow(dead_code))]
    source_privacy: Option<SourcePrivacy>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct VoiceSelection {
    engine: String,
    service_id: String,
    model_id: String,
    voice_id: String,
    catalog_revision: String,
    voice_version: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingsDestination {
    QuickRead,
    CustomTts,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestLifecycle {
    #[default]
    Active,
    Frozen,
    Cancelled,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestState {
    request_id: String,
    state_seq: u64,
    lifecycle: RequestLifecycle,
    actual_dispatched_chars: usize,
}

impl RequestState {
    fn stamp(&self, mut payload: QuickReadTriggerPayload) -> QuickReadTriggerPayload {
        payload.state_seq = self.state_seq;
        payload.lifecycle = self.lifecycle;
        if payload.mode == "clipboard" || payload.source_kind == "clipboard" {
            payload.source_privacy.source_origin = SourceOrigin::Clipboard;
        }
        payload.source_privacy.restrict();
        payload.source_privacy.allow_disk_cache &=
            payload.source_kind != "none" && payload.error_code.is_none();
        payload
    }
}

#[derive(Debug, Default)]
struct BridgeInner {
    initialized: bool,
    frontend_ready: bool,
    frontend_epoch: u64,
    next_seq: u64,
    #[cfg(readest_voice_local)]
    panel_revision: u64,
    request: Option<RequestState>,
    pending_payload: Option<QuickReadTriggerPayload>,
    unacked_payload: Option<QuickReadTriggerPayload>,
    allow_disk_cache: Option<bool>,
    pending_navigation: Option<SettingsDestination>,
    #[cfg(readest_voice_local)]
    system_speech: HashMap<String, CancellationToken>,
    #[cfg(readest_voice_local)]
    cancelled_system_speech: HashSet<String>,
    pending_settings: std::collections::BTreeMap<String, String>,
    billing: HashMap<String, BillingRecord>,
    dispatches: HashMap<String, CancellationToken>,
    cancelled_before_dispatch: HashSet<String>,
    confirmed_key: Option<String>,
}

#[derive(Default)]
pub struct QuickReadBridgeState {
    inner: Arc<Mutex<BridgeInner>>,
}

impl QuickReadBridgeState {
    fn allocate(&self) -> RequestState {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_seq += 1;
        let state = RequestState {
            request_id: format!("qr-{}", inner.next_seq),
            state_seq: inner.next_seq,
            lifecycle: RequestLifecycle::Active,
            actual_dispatched_chars: 0,
        };
        #[cfg(readest_voice_local)]
        inner.cancel_system_speech();
        inner.request = Some(state.clone());
        inner.allow_disk_cache = None;
        inner.confirmed_key = None;
        inner.cancelled_before_dispatch.clear();
        inner.pending_payload = None;
        inner.unacked_payload = None;
        state
    }

    fn current(&self, id: Option<&str>) -> Option<RequestState> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .request
            .clone()
            .filter(|s| id.is_none_or(|id| id == s.request_id))
    }

    fn transition(
        &self,
        id: Option<&str>,
        expected_seq: Option<u64>,
        lifecycle: RequestLifecycle,
    ) -> Option<RequestState> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let before = inner.request.as_ref()?;
        if id.is_some_and(|id| id != before.request_id)
            || expected_seq.is_some_and(|seq| seq != before.state_seq)
            || before.lifecycle == RequestLifecycle::Cancelled
        {
            return None;
        }
        if before.lifecycle == lifecycle && lifecycle != RequestLifecycle::Frozen {
            return Some(before.clone());
        }
        let request_id = before.request_id.clone();
        let actual_dispatched_chars = before.actual_dispatched_chars;
        inner.next_seq += 1;
        let after = RequestState {
            request_id,
            state_seq: inner.next_seq,
            lifecycle,
            actual_dispatched_chars,
        };
        inner.request = Some(after.clone());
        if lifecycle == RequestLifecycle::Frozen {
            inner.confirmed_key = None;
        } else if lifecycle == RequestLifecycle::Cancelled {
            #[cfg(readest_voice_local)]
            inner.cancel_system_speech();
            inner.pending_payload = None;
            inner.unacked_payload = None;
        }
        Some(after)
    }

    pub fn enqueue_or_deliver(
        &self,
        payload: QuickReadTriggerPayload,
    ) -> Option<QuickReadTriggerPayload> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let request = inner.request.as_ref()?;
        if request.request_id != payload.request_id
            || request.lifecycle == RequestLifecycle::Cancelled
        {
            return None;
        }
        let mut payload = request.stamp(payload);
        payload.source_privacy.allow_disk_cache &= inner.allow_disk_cache != Some(false);
        inner.allow_disk_cache = Some(payload.source_privacy.allow_disk_cache);
        inner.unacked_payload = Some(payload.clone());
        if inner.frontend_ready {
            Some(payload)
        } else {
            inner.pending_payload = Some(payload);
            None
        }
    }

    #[cfg(test)]
    pub fn mark_ready_and_drain(&self) -> Vec<QuickReadTriggerPayload> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.frontend_ready = true;
        let pending = inner.pending_payload.take();
        match (inner.request.as_ref(), pending) {
            (Some(state), Some(payload))
                if state.request_id == payload.request_id
                    && state.lifecycle != RequestLifecycle::Cancelled =>
            {
                vec![state.stamp(payload)]
            }
            _ => Vec::new(),
        }
    }

    pub fn mark_ready_next(&self) -> (u64, Vec<QuickReadTriggerPayload>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.frontend_epoch = inner.frontend_epoch.saturating_add(1);
        let epoch = inner.frontend_epoch;
        inner.frontend_ready = true;
        let drained = self.drain_ready_locked(&mut inner);
        (epoch, drained)
    }

    pub fn mark_ready_with_epoch(
        &self,
        mount_epoch: Option<u64>,
    ) -> Option<Vec<QuickReadTriggerPayload>> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if mount_epoch.map_or(inner.frontend_epoch > 0, |ep| ep < inner.frontend_epoch) {
            return None;
        }
        if let Some(ep) = mount_epoch {
            inner.frontend_epoch = ep;
        }
        inner.frontend_ready = true;
        Some(self.drain_ready_locked(&mut inner))
    }

    fn drain_ready_locked(
        &self,
        inner: &mut BridgeInner,
    ) -> Vec<QuickReadTriggerPayload> {
        let candidate = inner
            .pending_payload
            .take()
            .or_else(|| inner.unacked_payload.clone());
        match (inner.request.as_ref(), candidate) {
            (Some(state), Some(payload))
                if state.request_id == payload.request_id
                    && state.lifecycle != RequestLifecycle::Cancelled =>
            {
                vec![state.stamp(payload)]
            }
            _ => Vec::new(),
        }
    }

    pub fn mark_unready(&self, mount_epoch: Option<u64>) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if mount_epoch.map_or(inner.frontend_epoch == 0, |ep| ep == inner.frontend_epoch) {
            inner.frontend_ready = false;
        }
    }

    pub fn ack_trigger(&self, request_id: &str, mount_epoch: Option<u64>) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if mount_epoch.map_or(inner.frontend_epoch > 0, |ep| ep != inner.frontend_epoch) {
            return false;
        }
        if inner
            .unacked_payload
            .as_ref()
            .is_some_and(|payload| payload.request_id == request_id)
        {
            inner.unacked_payload = None;
            true
        } else {
            false
        }
    }

    fn queue_navigation(&self, destination: SettingsDestination) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.pending_navigation = Some(destination);
        inner.frontend_ready
    }

    fn take_navigation(&self) -> Option<SettingsDestination> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pending_navigation
            .take()
    }

    #[cfg(test)]
    fn allocate_request_id(&self) -> String {
        self.allocate().request_id
    }

    #[cfg(test)]
    fn clear_active_request(&self) {
        self.transition(None, None, RequestLifecycle::Cancelled);
    }
}

fn emit_control(app: &AppHandle, action: &str, reason: Option<&str>, state: Option<RequestState>) {
    let _ = app.emit_to(
        "main",
        QUICK_READ_CONTROL_EVENT,
        serde_json::json!({
            "action": action,
            "reason": reason,
            "request": state,
        }),
    );
}

fn publish_request_state(state: &RequestState) {
    #[cfg(readest_voice_local)]
    {
        use std::ffi::CString;
        let id = CString::new(state.request_id.as_str()).expect("generated request ID");
        let lifecycle = match state.lifecycle {
            RequestLifecycle::Active => c"active",
            RequestLifecycle::Frozen => c"frozen",
            RequestLifecycle::Cancelled => c"cancelled",
        };
        unsafe { ffi::qr_mac_set_request_state(id.as_ptr(), state.state_seq, lifecycle.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = state;
}

fn begin_request(app: &AppHandle) -> String {
    let state = app.state::<QuickReadBridgeState>().allocate();
    let id = state.request_id.clone();
    publish_request_state(&state);
    emit_control(app, "begin_extract", None, Some(state));
    id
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
            let request_id = begin_request(app);
            #[cfg(readest_voice_local)]
            {
                use std::ffi::CString;
                let c_id = CString::new(request_id).unwrap();
                let c_mode = CString::new(mode).unwrap();
                let c_text = evt
                    .explicit_text
                    .as_deref()
                    .and_then(|s| CString::new(s).ok());
                if mode == "result_read" {
                    if let Some(text) = c_text {
                        let mut privacy = evt.source_privacy.unwrap_or_default();
                        privacy.restrict();
                        let json = serde_json::to_string(&privacy)
                            .ok()
                            .and_then(|s| CString::new(s).ok());
                        unsafe {
                            ffi::qr_mac_read_result(
                                c_id.as_ptr(),
                                text.as_ptr(),
                                json.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                            )
                        };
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
                // Targeted delivery to `main` window only (prevents duplicate synthesis in detached readers).
                let _ = app.emit_to("main", QUICK_READ_TRIGGER_EVENT, ready_payload);
            }
        }
        "control" => {
            let action = evt.action.as_deref().unwrap_or("");
            let request = match action {
                "stop" | "auto_pause" => {
                    let lifecycle = if action == "stop" {
                        RequestLifecycle::Cancelled
                    } else {
                        RequestLifecycle::Frozen
                    };
                    let Some(request) =
                        state.transition(evt.request_id.as_deref(), None, lifecycle)
                    else {
                        return;
                    };
                    publish_request_state(&request);
                    Some(request)
                }
                "open_main_window" => {
                    show_main_window(app);
                    return;
                }
                "open_quick_read_settings" | "open_custom_tts" => {
                    let destination = if action == "open_custom_tts" {
                        SettingsDestination::CustomTts
                    } else {
                        SettingsDestination::QuickRead
                    };
                    queue_settings_navigation(app, &state, destination);
                    return;
                }
                _ => {
                    let current = state.current(evt.request_id.as_deref());
                    if evt.request_id.is_some() && current.is_none() {
                        return;
                    }
                    current
                }
            };
            let reason = evt
                .reason
                .as_deref()
                .filter(|reason| matches!(*reason, "audio_route_changed" | "system_sleep"));
            emit_control(app, action, reason, request);
        }
        "select_voice" => {
            if let Some(selection) = evt.voice_selection {
                let _ = app.emit_to("main", QUICK_READ_SELECT_VOICE_EVENT, selection);
            }
        }
        "refresh_local_voices" => {
            if let Some(id) = evt.service_id {
                let _ = app.emit_to("main", QUICK_READ_REFRESH_VOICES_EVENT, id);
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

fn queue_settings_navigation(
    app: &AppHandle,
    bridge: &QuickReadBridgeState,
    destination: SettingsDestination,
) {
    let ready = bridge.queue_navigation(destination);
    show_main_window(app);
    if ready {
        let _ = app.emit_to("main", QUICK_READ_SETTINGS_NAVIGATION_EVENT, ());
    }
}

#[tauri::command]
pub fn quick_read_settings_navigation(
    app: AppHandle,
    window: tauri::WebviewWindow,
    destination: Option<SettingsDestination>,
) -> Option<SettingsDestination> {
    if window.label() != "main" || !is_voice_bundle(&app) {
        return None;
    }
    let bridge = app.state::<QuickReadBridgeState>();
    if let Some(destination) = destination {
        queue_settings_navigation(&app, &bridge, destination);
        return None;
    }
    bridge.take_navigation()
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

pub fn shutdown() {
    #[cfg(readest_voice_local)]
    unsafe {
        ffi::qr_mac_shutdown();
    }
}

// MARK: - Tauri Commands (registered in lib.rs, build.rs, capabilities/default.json)

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickReadReadyResponse {
    pub mount_epoch: u64,
    pub pending: Vec<QuickReadTriggerPayload>,
}

#[tauri::command]
pub fn quick_read_ready(
    app: AppHandle,
    mount_epoch: Option<u64>,
    unready: Option<bool>,
) -> Result<QuickReadReadyResponse, String> {
    let state = app.state::<QuickReadBridgeState>();
    if unready == Some(true) {
        state.mark_unready(mount_epoch);
        return Ok(QuickReadReadyResponse {
            mount_epoch: mount_epoch.unwrap_or(0),
            pending: Vec::new(),
        });
    }
    let (assigned_epoch, pending) = match mount_epoch {
        Some(ep) => {
            let Some(pending) = state.mark_ready_with_epoch(Some(ep)) else {
                return Ok(QuickReadReadyResponse {
                    mount_epoch: 0,
                    pending: Vec::new(),
                });
            };
            (ep, pending)
        }
        None => state.mark_ready_next(),
    };
    let (navigation, settings) = {
        let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
        (
            inner.pending_navigation.is_some(),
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
        let _ = app.emit_to("main", QUICK_READ_SETTINGS_NAVIGATION_EVENT, ());
    }
    if let Some(request) = state.current(None) {
        if request.lifecycle != RequestLifecycle::Cancelled {
            emit_control(&app, "begin_extract", None, Some(request));
        }
    }
    Ok(QuickReadReadyResponse {
        mount_epoch: assigned_epoch,
        pending,
    })
}

#[tauri::command]
pub fn quick_read_request_state(
    app: AppHandle,
    request_id: String,
    action: Option<String>,
    state_seq: Option<u64>,
    mount_epoch: Option<u64>,
) -> Option<RequestState> {
    let bridge = app.state::<QuickReadBridgeState>();
    match action.as_deref() {
        Some("stop") => {
            let state = bridge.transition(Some(&request_id), None, RequestLifecycle::Cancelled)?;
            publish_request_state(&state);
            emit_control(&app, "stop", None, Some(state.clone()));
            Some(state)
        }
        Some("resume") => {
            let state = bridge.transition(
                Some(&request_id),
                Some(state_seq?),
                RequestLifecycle::Active,
            )?;
            publish_request_state(&state);
            Some(state)
        }
        Some("pause") => {
            let state = bridge.transition(
                Some(&request_id),
                Some(state_seq?),
                RequestLifecycle::Frozen,
            )?;
            publish_request_state(&state);
            Some(state)
        }
        Some("ack") => {
            if bridge.ack_trigger(&request_id, mount_epoch) {
                bridge.current(Some(&request_id))
            } else {
                None
            }
        }
        None => bridge.current(Some(&request_id)),
        _ => None,
    }
}

#[tauri::command]
pub fn quick_read_claim_playback(app: AppHandle, request_id: String) -> Option<u64> {
    let bridge = app.state::<QuickReadBridgeState>();
    let inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
    let request = inner.request.as_ref()?;
    if request.request_id != request_id || request.lifecycle != RequestLifecycle::Active {
        return None;
    }
    Some(playback_arbiter::claim_and_broadcast(
        &app,
        QUICK_READ_OWNER_ID,
    ))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BillingState {
    #[default]
    NotSent,
    InFlight,
    Succeeded,
    DefinitiveError,
    UncertainBilling,
    SucceededButDecodeFailed,
}

#[derive(Debug)]
struct BillingRecord {
    state: BillingState,
    attempt_id: String,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchGate {
    request_id: String,
    state_seq: u64,
    key: String,
    attempt_id: String,
    chars: usize,
    estimated_chars: usize,
    confirm_threshold: usize,
    confirmation_key: String,
    confirmed_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SpeechTransport {
    Http {
        url: String,
        headers: HashMap<String, String>,
        body: String,
    },
    Edge {
        url: String,
        headers: HashMap<String, String>,
        config: String,
        content: String,
    },
}

impl BridgeInner {
    fn is_active(&self, request_id: &str, state_seq: u64) -> bool {
        self.request.as_ref().is_some_and(|request| {
            request.request_id == request_id
                && request.state_seq == state_seq
                && request.lifecycle == RequestLifecycle::Active
        })
    }

    fn authorize_dispatch(&self, gate: &DispatchGate) -> Result<(), &'static str> {
        if !self.is_active(&gate.request_id, gate.state_seq)
            || self.cancelled_before_dispatch.contains(&gate.attempt_id)
            || self
                .dispatches
                .get(&gate.attempt_id)
                .is_some_and(CancellationToken::is_cancelled)
        {
            return Err("dispatch_cancelled");
        }
        if gate.chars == 0 || gate.chars > gate.estimated_chars {
            return Err("invalid_dispatch_size");
        }
        if gate.estimated_chars > gate.confirm_threshold.min(2000)
            && (gate.confirmed_key.as_deref() != Some(&gate.confirmation_key)
                || self.confirmed_key.as_deref() != Some(&gate.confirmation_key))
        {
            return Err("cloud_confirmation_required");
        }
        match self.billing.get(&gate.key).map(|entry| entry.state) {
            Some(BillingState::InFlight) => Err("in_flight"),
            Some(BillingState::UncertainBilling) => Err("uncertain_billing"),
            Some(BillingState::SucceededButDecodeFailed) => Err("succeeded_but_decode_failed"),
            _ => Ok(()),
        }
    }
}

struct DispatchAttempt<'a> {
    bridge: &'a QuickReadBridgeState,
    gate: DispatchGate,
    cancel: CancellationToken,
    submitted: tauri::ipc::Channel<usize>,
    committed: Arc<AtomicBool>,
}

impl DispatchAttempt<'_> {
    fn authorize_preflight(&self) -> Result<(), &'static str> {
        let inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.authorize_dispatch(&self.gate)
    }

    fn commit_on_body_write(
        inner: &Arc<Mutex<BridgeInner>>,
        gate: &DispatchGate,
        cancel: &CancellationToken,
        submitted: &tauri::ipc::Channel<usize>,
        committed: &AtomicBool,
    ) -> Result<(), &'static str> {
        if cancel.is_cancelled() {
            return Err("dispatch_cancelled");
        }
        let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.authorize_dispatch(gate)?;
        guard.billing.insert(
            gate.key.clone(),
            BillingRecord {
                state: BillingState::InFlight,
                attempt_id: gate.attempt_id.clone(),
            },
        );
        if let Some(state) = guard.request.as_mut() {
            state.actual_dispatched_chars += gate.chars;
        }
        committed.store(true, Ordering::SeqCst);
        drop(guard);
        let _ = submitted.send(gate.chars);
        Ok(())
    }

    fn body_stream(
        &self,
        body: Vec<u8>,
        rejection: Arc<Mutex<Option<&'static str>>>,
    ) -> impl futures_util::Stream<Item = Result<Vec<u8>, std::io::Error>> + Send + 'static {
        let mut payload = Some(body);
        let inner = self.bridge.inner.clone();
        let gate = self.gate.clone();
        let cancel = self.cancel.clone();
        let submitted = self.submitted.clone();
        let committed = self.committed.clone();
        futures_util::stream::poll_fn(move |_| {
            let Some(bytes) = payload.take() else {
                return Poll::Ready(None);
            };
            match Self::commit_on_body_write(&inner, &gate, &cancel, &submitted, &committed) {
                Ok(()) => Poll::Ready(Some(Ok(bytes))),
                Err(code) => {
                    *rejection.lock().unwrap_or_else(|e| e.into_inner()) = Some(code);
                    Poll::Ready(Some(Err(std::io::Error::other(code))))
                }
            }
        })
    }

    // The lifecycle, billing state and first transport poll share the same lock.
    // Later polls perform I/O without blocking lifecycle transitions.
    async fn send<F: Future>(
        &self,
        transport: F,
        carries_text: bool,
    ) -> Result<F::Output, &'static str> {
        let mut transport = std::pin::pin!(transport);
        let mut checked = false;
        poll_fn(|cx| {
            if checked {
                return transport.as_mut().poll(cx).map(Ok);
            }
            let mut inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(code) = inner.authorize_dispatch(&self.gate) {
                return Poll::Ready(Err(code));
            }
            if carries_text {
                inner.billing.insert(
                    self.gate.key.clone(),
                    BillingRecord {
                        state: BillingState::InFlight,
                        attempt_id: self.gate.attempt_id.clone(),
                    },
                );
                if let Some(state) = inner.request.as_mut() {
                    state.actual_dispatched_chars += self.gate.chars;
                }
                self.committed.store(true, Ordering::SeqCst);
            }
            checked = true;
            let result = transport.as_mut().poll(cx);
            drop(inner);
            if carries_text {
                let _ = self.submitted.send(self.gate.chars);
            }
            result.map(Ok)
        })
        .await
    }

    fn finish(&self, state: BillingState) {
        let mut inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.billing.get_mut(&self.gate.key) {
            if entry.attempt_id == self.gate.attempt_id && entry.state == BillingState::InFlight {
                entry.state = state;
            }
        }
    }
}

impl Drop for DispatchAttempt<'_> {
    fn drop(&mut self) {
        self.finish(BillingState::UncertainBilling);
        let mut inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.dispatches.remove(&self.gate.attempt_id);
    }
}

#[tauri::command]
pub fn quick_read_get_billing_state(app: AppHandle, key: String) -> BillingState {
    let bridge = app.state::<QuickReadBridgeState>();
    let inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
    inner
        .billing
        .get(&key)
        .map(|entry| entry.state)
        .unwrap_or_default()
}

#[tauri::command]
pub fn quick_read_confirm_cloud(
    app: AppHandle,
    request_id: String,
    state_seq: u64,
    key: String,
) -> bool {
    let bridge = app.state::<QuickReadBridgeState>();
    let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
    if !inner.is_active(&request_id, state_seq) {
        return false;
    }
    inner.confirmed_key = Some(key);
    true
}

#[tauri::command]
pub fn quick_read_set_billing_state(
    app: AppHandle,
    key: String,
    attempt_id: String,
    state: BillingState,
) {
    let bridge = app.state::<QuickReadBridgeState>();
    let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(entry) = inner.billing.get_mut(&key) {
        if entry.attempt_id == attempt_id
            && entry.state == BillingState::SucceededButDecodeFailed
            && matches!(
                state,
                BillingState::Succeeded
                    | BillingState::DefinitiveError
                    | BillingState::UncertainBilling
            )
        {
            entry.state = state;
        }
    }
}

#[tauri::command]
pub fn quick_read_clear_billing_state(
    app: AppHandle,
    request_id: String,
    state_seq: u64,
    key: String,
) -> bool {
    let bridge = app.state::<QuickReadBridgeState>();
    let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
    if !inner.is_active(&request_id, state_seq)
        || !inner.billing.get(&key).is_some_and(|entry| {
            matches!(
                entry.state,
                BillingState::UncertainBilling | BillingState::SucceededButDecodeFailed
            )
        })
    {
        return false;
    }
    inner.billing.remove(&key);
    true
}

#[tauri::command]
pub fn quick_read_cancel_dispatch(
    app: AppHandle,
    request_id: String,
    attempt_id: String,
    key: String,
    pending_only: bool,
) {
    let bridge = app.state::<QuickReadBridgeState>();
    let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
    if pending_only
        && inner
            .billing
            .get(&key)
            .is_some_and(|entry| entry.attempt_id == attempt_id)
    {
        return;
    }
    if let Some(token) = inner.dispatches.get(&attempt_id) {
        token.cancel();
    } else if inner
        .request
        .as_ref()
        .is_some_and(|state| state.request_id == request_id)
    {
        inner.cancelled_before_dispatch.insert(attempt_id);
    }
}

#[tauri::command]
pub async fn quick_read_dispatch(
    app: AppHandle,
    window: tauri::WebviewWindow,
    gate: DispatchGate,
    transport: SpeechTransport,
    submitted: tauri::ipc::Channel<usize>,
) -> Result<tauri::ipc::Response, &'static str> {
    if window.label() != "main" || !crate::is_voice_app_local_config(app.config()) {
        return Err("dispatch_cancelled");
    }
    let bridge = app.state::<QuickReadBridgeState>();
    let cancel = CancellationToken::new();
    {
        let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        if inner.cancelled_before_dispatch.remove(&gate.attempt_id)
            || inner.dispatches.contains_key(&gate.attempt_id)
        {
            return Err("dispatch_cancelled");
        }
        inner.authorize_dispatch(&gate)?;
        inner
            .dispatches
            .insert(gate.attempt_id.clone(), cancel.clone());
    }
    let attempt = DispatchAttempt {
        bridge: &bridge,
        gate,
        cancel,
        submitted,
        committed: Arc::new(AtomicBool::new(false)),
    };
    let response = tokio::time::timeout(Duration::from_secs(90), async {
        tokio::select! {
            _ = attempt.cancel.cancelled() => Err("dispatch_cancelled"),
            result = async {
                match transport {
                    SpeechTransport::Http { url, headers, body } => dispatch_http(&attempt, url, headers, body).await,
                    SpeechTransport::Edge { url, headers, config, content } => dispatch_edge(&attempt, url, headers, config, content).await,
                }
            } => result,
        }
    }).await.map_err(|_| "speech_transport_failed")??;
    Ok(tauri::ipc::Response::new(response))
}

async fn dispatch_http(
    attempt: &DispatchAttempt<'_>,
    url: String,
    headers: HashMap<String, String>,
    body: String,
) -> Result<Vec<u8>, &'static str> {
    static CLIENT: OnceLock<Option<reqwest::Client>> = OnceLock::new();
    let client = CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .ok()
        })
        .as_ref()
        .ok_or("speech_transport_failed")?;
    let url = reqwest::Url::parse(&url).map_err(|_| "speech_transport_failed")?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("speech_transport_failed");
    }
    attempt.authorize_preflight()?;
    let body_bytes = body.into_bytes();
    let body_len = body_bytes.len();
    let rejection = Arc::new(Mutex::new(None));
    let mut request = client
        .post(url)
        .header(reqwest::header::CONTENT_LENGTH, body_len)
        .body(reqwest::Body::wrap_stream(
            attempt.body_stream(body_bytes, rejection.clone()),
        ));
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let request = request.build().map_err(|_| "speech_transport_failed")?;
    let response = tokio::select! {
        biased;
        _ = attempt.cancel.cancelled() => {
            return Err(if attempt.committed.load(Ordering::SeqCst) {
                "in_flight"
            } else {
                "dispatch_cancelled"
            });
        }
        result = client.execute(request) => match result {
            Ok(response) => response,
            Err(_) => {
                if let Some(code) = *rejection.lock().unwrap_or_else(|e| e.into_inner()) {
                    return Err(code);
                }
                if attempt.cancel.is_cancelled() && !attempt.committed.load(Ordering::SeqCst) {
                    return Err("dispatch_cancelled");
                }
                return Err("speech_transport_failed");
            }
        }
    };
    let status = response.status();
    if matches!(
        status.as_u16(),
        400 | 401 | 403 | 404 | 405 | 413 | 415 | 422
    ) {
        attempt.finish(BillingState::DefinitiveError);
    } else if !status.is_success() {
        attempt.finish(BillingState::UncertainBilling);
    }
    let bytes = response
        .bytes()
        .await
        .map_err(|_| "speech_transport_failed")?;
    if status.is_success() {
        // Audio has been charged. Keep the guard until the renderer confirms decode.
        attempt.finish(BillingState::SucceededButDecodeFailed);
    }
    let mut packet = Vec::with_capacity(2 + bytes.len());
    packet.extend(status.as_u16().to_be_bytes());
    packet.extend(bytes);
    Ok(packet)
}

async fn dispatch_edge(
    attempt: &DispatchAttempt<'_>,
    url: String,
    headers: HashMap<String, String>,
    config: String,
    content: String,
) -> Result<Vec<u8>, &'static str> {
    use tokio_tungstenite::tungstenite::{client::IntoClientRequest, http, Message};
    let parsed = reqwest::Url::parse(&url).map_err(|_| "speech_transport_failed")?;
    if parsed.scheme() != "wss"
        || parsed.host_str() != Some("api.msedgeservices.com")
        || parsed.port().is_some()
        || parsed.path() != "/tts/cognitiveservices/websocket/v1"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err("speech_transport_failed");
    }
    let mut request = url
        .into_client_request()
        .map_err(|_| "speech_transport_failed")?;
    for (name, value) in headers {
        let name = http::HeaderName::try_from(name).map_err(|_| "speech_transport_failed")?;
        let value = http::HeaderValue::try_from(value).map_err(|_| "speech_transport_failed")?;
        request.headers_mut().insert(name, value);
    }
    let (mut socket, _) = attempt
        .send(tokio_tungstenite::connect_async(request), false)
        .await?
        .map_err(|_| "speech_transport_failed")?;
    socket
        .send(Message::Text(config.into()))
        .await
        .map_err(|_| "speech_transport_failed")?;
    attempt
        .send(socket.send(Message::Text(content.into())), true)
        .await?
        .map_err(|_| "speech_transport_failed")?;
    let mut audio = Vec::new();
    let timeout = Duration::from_secs(15);
    while let Some(frame) = tokio::time::timeout(timeout, socket.next())
        .await
        .map_err(|_| "speech_transport_failed")?
    {
        match frame.map_err(|_| "speech_transport_failed")? {
            Message::Binary(frame) if frame.len() >= 2 => {
                let header_size = u16::from_be_bytes([frame[0], frame[1]]) as usize;
                if let Some(data) = frame.get(header_size + 2..) {
                    audio.extend_from_slice(data);
                }
            }
            Message::Text(frame)
                if frame
                    .lines()
                    .take_while(|line| !line.trim().is_empty())
                    .any(|line| {
                        line.split_once(':').is_some_and(|(name, value)| {
                            name == "Path" && value.trim() == "turn.end"
                        })
                    }) =>
            {
                attempt.finish(BillingState::SucceededButDecodeFailed);
                return Ok(audio);
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    Err("speech_transport_failed")
}

#[cfg(readest_voice_local)]
mod disk_cache {
    use super::*;
    use std::{cell::RefCell, ffi::CString, ptr};

    pub(super) const CAPACITY: usize = 100_000_000;
    thread_local! {
        static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    extern "C" fn receive(data: *const u8, len: isize) {
        if !data.is_null() && len > 0 && len as usize <= CAPACITY + 8 {
            RESULT.with(|result| {
                *result.borrow_mut() =
                    unsafe { std::slice::from_raw_parts(data, len as usize).to_vec() }
            });
        }
    }

    pub(super) fn valid_key(key: &str) -> bool {
        key.len() == 64
            && key
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    }

    pub(super) fn allowed(app: &AppHandle, request_id: &str) -> bool {
        let bridge = app.state::<QuickReadBridgeState>();
        let inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.allow_disk_cache == Some(true)
            && inner.request.as_ref().is_some_and(|request| {
                request.request_id == request_id && request.lifecycle != RequestLifecycle::Cancelled
            })
    }

    pub(super) fn run(operation: i32, epoch: u64, key: Option<&str>, audio: &[u8]) -> Vec<u8> {
        let key = key.and_then(|key| CString::new(key).ok());
        unsafe {
            ffi::qr_mac_cache(
                operation,
                epoch,
                key.as_ref().map_or(ptr::null(), |key| key.as_ptr()),
                audio.as_ptr(),
                audio.len() as isize,
                receive,
            );
        }
        RESULT.with(|result| std::mem::take(&mut *result.borrow_mut()))
    }
}

#[tauri::command]
pub async fn quick_read_cache_control(
    app: AppHandle,
    window: tauri::WebviewWindow,
    action: String,
) -> Result<serde_json::Value, &'static str> {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) {
        let operation = match action.as_str() {
            "enable" => 0,
            "disable" => 1,
            "clear" => 2,
            "status" => 3,
            _ => return Err("invalid_cache_action"),
        };
        return tauri::async_runtime::spawn_blocking(move || {
            serde_json::from_slice(&disk_cache::run(operation, 0, None, &[]))
                .map_err(|_| "cache_unavailable")
        })
        .await
        .map_err(|_| "cache_unavailable")?;
    }
    let _ = (app, window, action);
    Err("cache_unavailable")
}

#[tauri::command]
pub async fn quick_read_cache_read(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request_id: String,
    key: String,
    clear_epoch: u64,
    discard: bool,
) -> tauri::ipc::Response {
    #[cfg(readest_voice_local)]
    if window.label() == "main"
        && is_voice_bundle(&app)
        && disk_cache::valid_key(&key)
        && disk_cache::allowed(&app, &request_id)
    {
        let bytes = tauri::async_runtime::spawn_blocking(move || {
            if !disk_cache::allowed(&app, &request_id) {
                return Vec::new();
            }
            let data = disk_cache::run(if discard { 6 } else { 4 }, clear_epoch, Some(&key), &[]);
            if disk_cache::allowed(&app, &request_id) {
                data
            } else {
                Vec::new()
            }
        })
        .await
        .unwrap_or_default();
        return tauri::ipc::Response::new(bytes);
    }
    let _ = (app, window, request_id, key, clear_epoch, discard);
    tauri::ipc::Response::new(Vec::<u8>::new())
}

#[tauri::command]
pub async fn quick_read_cache_write(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request: tauri::ipc::Request<'_>,
) -> Result<serde_json::Value, &'static str> {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) {
        let header = |name| {
            request
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        let id = header("x-quick-read-request").ok_or("invalid_cache_request")?;
        let key = header("x-quick-read-key")
            .filter(|key| disk_cache::valid_key(key))
            .ok_or("invalid_cache_request")?;
        let epoch = header("x-quick-read-epoch")
            .and_then(|epoch| epoch.parse::<u64>().ok())
            .ok_or("invalid_cache_request")?;
        if let tauri::ipc::InvokeBody::Raw(audio) = request.body() {
            if audio.len() <= disk_cache::CAPACITY && disk_cache::allowed(&app, id) {
                let (id, key, audio) = (id.to_owned(), key.to_owned(), audio.clone());
                return tauri::async_runtime::spawn_blocking(move || {
                    if !disk_cache::allowed(&app, &id) {
                        return Err("cache_unavailable");
                    }
                    serde_json::from_slice(&disk_cache::run(5, epoch, Some(&key), &audio))
                        .map_err(|_| "cache_unavailable")
                })
                .await
                .map_err(|_| "cache_unavailable")?;
            }
        }
    }
    let _ = (app, window, request);
    Err("cache_unavailable")
}

#[tauri::command]
pub fn quick_read_sync_highlight(app: AppHandle, window: tauri::WebviewWindow, update: String) {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) && update.len() <= 32_768 {
        if let Ok(update) = std::ffi::CString::new(update.as_str()) {
            unsafe { ffi::qr_mac_update_highlight(update.as_ptr()) };
        }
    }
    let _ = (app, window, update);
}

#[tauri::command]
pub fn quick_read_sync_state(app: AppHandle, state_json: String) -> Result<(), String> {
    #[cfg(readest_voice_local)]
    {
        let mut snapshot: serde_json::Value =
            serde_json::from_str(&state_json).map_err(|_| "invalid_panel_state")?;
        let bridge = app.state::<QuickReadBridgeState>();
        let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        let id = snapshot.get("requestId").and_then(|value| value.as_str());
        let seq = snapshot
            .get("stateSeq")
            .and_then(|value| value.as_u64())
            .unwrap_or_default();
        if let Some(current) = &inner.request {
            if id != Some(current.request_id.as_str()) || seq != current.state_seq {
                return Ok(());
            }
        }
        let snapshot = snapshot.as_object_mut().ok_or("invalid_panel_state")?;
        inner.panel_revision += 1;
        snapshot.insert("stateRevision".into(), inner.panel_revision.into());
        let c = std::ffi::CString::new(
            serde_json::to_string(snapshot).map_err(|_| "invalid_panel_state")?,
        )
        .map_err(|_| "invalid_panel_state")?;
        unsafe { ffi::qr_mac_update_state(c.as_ptr()) };
    }
    #[cfg(not(readest_voice_local))]
    let _ = (app, state_json);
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
    let request_id = begin_request(&app);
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
    let request_id = begin_request(&app);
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
pub fn quick_read_play_earcon(app: AppHandle, kind: String, request_id: String) {
    let state = app.state::<QuickReadBridgeState>();
    let inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
    if !inner
        .request
        .as_ref()
        .is_some_and(|s| s.request_id == request_id && s.lifecycle == RequestLifecycle::Active)
    {
        return;
    }
    #[cfg(readest_voice_local)]
    if let (Ok(kind), Ok(id)) = (
        std::ffi::CString::new(kind),
        std::ffi::CString::new(request_id),
    ) {
        unsafe { ffi::qr_mac_play_earcon(kind.as_ptr(), id.as_ptr()) };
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

#[tauri::command]
pub fn quick_read_voice_feedback(app: AppHandle, window: tauri::WebviewWindow, code: String) {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) {
        let message = match code.as_str() {
            "stale_catalog" => c"音色目录已变化，请重新打开菜单并选择音色。",
            "local_catalog_busy" => c"另一项本地音色正在刷新，请稍候。",
            "invalid_local_catalog" => c"本地服务已停用或地址有误，请在语音模型设置检查。",
            "local_catalog_refresh_failed" => c"刷新失败，已保留上次可用目录。请检查本地语音服务。",
            "cache_protection_failed" => c"无法保护随手朗读磁盘缓存，本次运行仅在内存中播放。",
            "save_voice_failed" => c"无法保存随手朗读音色，请检查应用的本地存储。",
            _ => c"所选音色已不可用，请检查语音服务并重新选择。",
        };
        unsafe { ffi::qr_mac_voice_feedback(message.as_ptr()) };
    }
    let _ = (app, window, code);
}

fn local_voice_catalog_url(service_id: &str, raw: &str) -> Result<reqwest::Url, &'static str> {
    let route = match service_id {
        "local-voxcpm2" => "/engines/voxcpm2/v1/audio/voices",
        "local-qwen3" => "/engines/qwen3/v1/audio/voices",
        _ => return Err("invalid_local_catalog"),
    };
    let url = reqwest::Url::parse(raw).map_err(|_| "invalid_local_catalog")?;
    if url.as_str() != raw
        || !matches!(url.scheme(), "http" | "https")
        || !matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
        || url.port() == Some(0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.path() != route
        || url.query() != Some("refresh=1")
    {
        return Err("invalid_local_catalog");
    }
    Ok(url)
}

async fn fetch_local_voice_catalog(url: reqwest::Url) -> Result<serde_json::Value, &'static str> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .resolve_to_addrs(
            "localhost",
            &["127.0.0.1:0".parse().unwrap(), "[::1]:0".parse().unwrap()],
        )
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(|_| "local_catalog_refresh_failed")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "local_catalog_refresh_failed")?;
    if !response.status().is_success() {
        return Err("local_catalog_refresh_failed");
    }
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "local_catalog_refresh_failed")?
    {
        if data.len() + chunk.len() > 1024 * 1024 {
            return Err("local_catalog_refresh_failed");
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| "local_catalog_refresh_failed")
}

#[tauri::command]
pub async fn quick_read_refresh_local_voices(
    app: AppHandle,
    window: tauri::WebviewWindow,
    service_id: String,
    url: String,
) -> Result<serde_json::Value, &'static str> {
    if window.label() != "main" || !is_voice_bundle(&app) {
        return Err("invalid_local_catalog");
    }
    fetch_local_voice_catalog(local_voice_catalog_url(&service_id, &url)?).await
}

#[tauri::command]
pub async fn quick_read_system_voices(app: AppHandle, window: tauri::WebviewWindow) -> String {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) {
        unsafe {
            let raw = ffi::qr_mac_system_voices();
            if !raw.is_null() {
                let json = std::ffi::CStr::from_ptr(raw).to_string_lossy().into_owned();
                ffi::qr_mac_free_string(raw);
                return json;
            }
        }
    }
    let _ = (app, window);
    "[]".into()
}

#[cfg(readest_voice_local)]
mod system_speech {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::os::raw::c_char;
    use tokio::sync::oneshot;

    type Output = Result<Vec<u8>, &'static str>;
    type Callbacks = Mutex<HashMap<String, oneshot::Sender<Output>>>;
    static CALLBACKS: OnceLock<Callbacks> = OnceLock::new();

    fn callbacks() -> &'static Callbacks {
        CALLBACKS.get_or_init(Callbacks::default)
    }

    pub(super) fn valid_id(id: &str) -> bool {
        uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id)
    }

    extern "C" fn completed(id: *const c_char, data: *const u8, len: isize, error: *const c_char) {
        if id.is_null() {
            return;
        }
        let Ok(id) = (unsafe { CStr::from_ptr(id) }).to_str() else {
            return;
        };
        let sender = callbacks()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(id);
        let Some(sender) = sender else { return };
        let result = if !error.is_null() {
            Err(match unsafe { CStr::from_ptr(error) }.to_bytes() {
                b"system_voice_cancelled" => "system_voice_cancelled",
                b"system_voice_timeout" => "system_voice_timeout",
                b"system_voice_format" => "system_voice_format",
                _ => "system_voice_unavailable",
            })
        } else if !data.is_null() && (44..=64 * 1024 * 1024 + 44).contains(&len) {
            Ok(unsafe { std::slice::from_raw_parts(data, len as usize) }.to_vec())
        } else {
            Err("system_voice_unavailable")
        };
        let _ = sender.send(result);
    }

    struct Attempt<'a> {
        bridge: &'a QuickReadBridgeState,
        id: String,
        native_id: CString,
    }

    impl Drop for Attempt<'_> {
        fn drop(&mut self) {
            let mut inner = self.bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
            let mut callbacks = callbacks().lock().unwrap_or_else(|e| e.into_inner());
            if callbacks.remove(&self.id).is_some() {
                unsafe { ffi::qr_mac_system_cancel(self.native_id.as_ptr()) };
            }
            inner.system_speech.remove(&self.id);
        }
    }

    pub(super) async fn synthesize(
        bridge: &QuickReadBridgeState,
        request_id: &str,
        seq: u64,
        id: String,
        voice: String,
        text: String,
    ) -> Output {
        if !valid_id(&id)
            || voice.is_empty()
            || voice.len() > 512
            || text.is_empty()
            || text.len() > 64 * 1024
        {
            return Err("system_voice_unavailable");
        }
        let native_id = CString::new(id.as_str()).map_err(|_| "system_voice_unavailable")?;
        let voice = CString::new(voice).map_err(|_| "system_voice_unavailable")?;
        let text = CString::new(text).map_err(|_| "system_voice_unavailable")?;
        let cancel = CancellationToken::new();
        let (sender, receiver) = oneshot::channel();
        {
            let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !inner.is_active(request_id, seq)
                || inner.cancelled_system_speech.remove(&id)
                || inner.system_speech.contains_key(&id)
            {
                return Err("system_voice_cancelled");
            }
            callbacks()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.clone(), sender);
            inner.system_speech.insert(id.clone(), cancel.clone());
            unsafe {
                ffi::qr_mac_system_synthesize(
                    native_id.as_ptr(),
                    voice.as_ptr(),
                    text.as_ptr(),
                    Some(completed),
                )
            };
        }
        let _attempt = Attempt {
            bridge,
            id,
            native_id,
        };
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Err("system_voice_cancelled"),
            response = tokio::time::timeout(Duration::from_secs(50), receiver) => {
                response.map_err(|_| "system_voice_timeout")?.map_err(|_| "system_voice_unavailable")?
            }
        }
    }
}

#[cfg(readest_voice_local)]
impl BridgeInner {
    fn cancel_system_speech(&mut self) {
        for token in self.system_speech.values() {
            token.cancel();
        }
        self.cancelled_system_speech.clear();
    }
}

#[tauri::command]
pub async fn quick_read_synthesize_system_speech(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request_id: String,
    state_seq: u64,
    synthesis_id: String,
    voice_id: String,
    text: String,
) -> Result<tauri::ipc::Response, &'static str> {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) {
        let bridge = app.state::<QuickReadBridgeState>();
        return system_speech::synthesize(
            &bridge,
            &request_id,
            state_seq,
            synthesis_id,
            voice_id,
            text,
        )
        .await
        .map(tauri::ipc::Response::new);
    }
    let _ = (
        app,
        window,
        request_id,
        state_seq,
        synthesis_id,
        voice_id,
        text,
    );
    Err("system_voice_unavailable")
}

#[tauri::command]
pub fn quick_read_cancel_system_speech(
    app: AppHandle,
    window: tauri::WebviewWindow,
    request_id: String,
    synthesis_id: String,
) {
    #[cfg(readest_voice_local)]
    if window.label() == "main" && is_voice_bundle(&app) && system_speech::valid_id(&synthesis_id) {
        let bridge = app.state::<QuickReadBridgeState>();
        let mut inner = bridge.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cancel) = inner.system_speech.get(&synthesis_id) {
            cancel.cancel();
        } else if inner.request.as_ref().is_some_and(|state| {
            state.request_id == request_id && state.lifecycle != RequestLifecycle::Cancelled
        }) {
            inner.cancelled_system_speech.insert(synthesis_id);
        }
        return;
    }
    let _ = (app, window, request_id, synthesis_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_navigation_keeps_only_latest_destination_until_taken() {
        let bridge = QuickReadBridgeState::default();
        assert!(!bridge.queue_navigation(SettingsDestination::QuickRead));
        assert!(!bridge.queue_navigation(SettingsDestination::CustomTts));
        bridge.mark_ready_and_drain();
        assert_eq!(
            bridge.take_navigation(),
            Some(SettingsDestination::CustomTts)
        );
        assert_eq!(bridge.take_navigation(), None);
        assert!(bridge.queue_navigation(SettingsDestination::QuickRead));
        assert_eq!(
            bridge.take_navigation(),
            Some(SettingsDestination::QuickRead)
        );
        assert_eq!(bridge.take_navigation(), None);
    }

    #[test]
    fn local_catalog_accepts_only_literal_loopback_on_the_matching_route() {
        let qwen = "/engines/qwen3/v1/audio/voices?refresh=1";
        for host in ["127.0.0.1", "localhost", "[::1]"] {
            assert!(
                local_voice_catalog_url("local-qwen3", &format!("http://{host}:18765{qwen}"))
                    .is_ok()
            );
        }
        for host in [
            "127.1",
            "2130706433",
            "localhost.invalid",
            "user@127.0.0.1",
            "127.0.0.2",
        ] {
            assert!(
                local_voice_catalog_url("local-qwen3", &format!("http://{host}:18765{qwen}"))
                    .is_err()
            );
        }
        let minimax = "http://127.0.0.1:18765/engines/minimax-turbo/v1/audio/voices?refresh=1";
        assert!(local_voice_catalog_url("local-qwen3", minimax).is_err());
        assert!(local_voice_catalog_url("cloud-minimax-turbo", minimax).is_err());
    }

    #[tokio::test]
    async fn local_catalog_blocks_http_redirects_on_the_wire() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let source = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let destination = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let url = format!(
            "http://{}/engines/qwen3/v1/audio/voices?refresh=1",
            source.local_addr().unwrap()
        );
        let redirect = format!(
            "HTTP/1.1 302 Found\r\nLocation: http://{}/blocked\r\nContent-Length: 0\r\n\r\n",
            destination.local_addr().unwrap()
        );
        let response = tokio::spawn(async move {
            let (mut stream, _) = source.accept().await.unwrap();
            let mut request = [0; 1024];
            let bytes = stream.read(&mut request).await.unwrap();
            assert!(request[..bytes].starts_with(b"GET /engines/qwen3/v1/audio/voices?refresh=1 "));
            stream.write_all(redirect.as_bytes()).await.unwrap();
        });
        assert_eq!(
            fetch_local_voice_catalog(local_voice_catalog_url("local-qwen3", &url).unwrap()).await,
            Err("local_catalog_refresh_failed")
        );
        response.await.unwrap();
        assert!(
            tokio::time::timeout(Duration::from_millis(100), destination.accept())
                .await
                .is_err()
        );
    }

    fn make_gate(state: &RequestState, chars: usize) -> DispatchGate {
        DispatchGate {
            request_id: state.request_id.clone(),
            state_seq: state.state_seq,
            key: "a".repeat(64),
            attempt_id: "test-attempt".into(),
            chars,
            estimated_chars: chars,
            confirm_threshold: 2000,
            confirmation_key: "b".repeat(64),
            confirmed_key: None,
        }
    }

    #[tokio::test]
    async fn quick_read_gate_reserves_billing_and_chars_in_the_first_transport_poll() {
        let bridge = QuickReadBridgeState::default();
        let active = bridge.allocate();
        let gate = make_gate(&active, 2000);
        let attempt = DispatchAttempt {
            bridge: &bridge,
            gate,
            cancel: CancellationToken::new(),
            submitted: tauri::ipc::Channel::new(|_| Ok(())),
            committed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        assert_eq!(
            attempt
                .send(
                    async {
                        assert!(bridge.inner.try_lock().is_err());
                        42
                    },
                    true
                )
                .await,
            Ok(42)
        );
        assert_eq!(bridge.current(None).unwrap().actual_dispatched_chars, 2000);
        assert_eq!(
            attempt
                .send(async { panic!("duplicate transport poll") }, true)
                .await,
            Err("in_flight")
        );
        drop(attempt);

        let replacement = bridge.allocate();
        let mut resumed = make_gate(&replacement, 2001);
        resumed.confirmed_key = Some(resumed.confirmation_key.clone());
        {
            let mut inner = bridge.inner.lock().unwrap();
            assert_eq!(
                inner.authorize_dispatch(&resumed),
                Err("cloud_confirmation_required")
            );
            inner.confirmed_key = resumed.confirmed_key.clone();
            assert_eq!(inner.authorize_dispatch(&resumed), Err("uncertain_billing"));
            inner.billing.get_mut(&resumed.key).unwrap().state =
                BillingState::SucceededButDecodeFailed;
            assert_eq!(
                inner.authorize_dispatch(&resumed),
                Err("succeeded_but_decode_failed")
            );
        }
        let frozen = bridge
            .transition(None, None, RequestLifecycle::Frozen)
            .unwrap();
        resumed.state_seq = frozen.state_seq;
        let attempt = DispatchAttempt {
            bridge: &bridge,
            gate: resumed,
            cancel: CancellationToken::new(),
            submitted: tauri::ipc::Channel::new(|_| Ok(())),
            committed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        assert_eq!(
            attempt
                .send(async { panic!("frozen transport poll") }, true)
                .await,
            Err("dispatch_cancelled")
        );
        assert_eq!(bridge.current(None).unwrap().actual_dispatched_chars, 0);
    }

    #[test]
    fn quick_read_payload_defaults_and_restricts_derivations() {
        let bridge = QuickReadBridgeState::default();
        let active = bridge.allocate();
        let mut payload = make_payload(&active.request_id, "🌙é");
        let mut legacy = serde_json::to_value(&payload).unwrap();
        let object = legacy.as_object_mut().unwrap();
        object.remove("sourceOrigin");
        object.remove("originChain");
        object.remove("allowDiskCache");
        let legacy: QuickReadTriggerPayload = serde_json::from_value(legacy).unwrap();
        assert!(!active.stamp(legacy).source_privacy.allow_disk_cache);
        payload.source_privacy = SourcePrivacy {
            source_origin: SourceOrigin::QuickResult,
            origin_chain: Some(vec![
                SourceOrigin::Clipboard,
                SourceOrigin::DerivedTranslation,
            ]),
            allow_disk_cache: true,
        };
        assert!(
            !active
                .stamp(payload.clone())
                .source_privacy
                .allow_disk_cache
        );
        payload.source_privacy.origin_chain = Some(vec![
            SourceOrigin::AxSelection,
            SourceOrigin::DerivedTranslation,
        ]);
        assert!(active.stamp(payload).source_privacy.allow_disk_cache);
    }

    fn make_payload(id: &str, text: &str) -> QuickReadTriggerPayload {
        QuickReadTriggerPayload {
            request_id: id.to_owned(),
            state_seq: 0,
            lifecycle: super::RequestLifecycle::Active,
            mode: "selection".into(),
            source_kind: "selection".into(),
            source_privacy: super::SourcePrivacy::default(),
            source_bundle_id: "com.google.antigravity".into(),
            source_app_name: "Antigravity".into(),
            extractor_name: "selection_exact".into(),
            text: text.into(),
            blocks: vec![],
            source_map: None,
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
    fn queued_payload_uses_latest_frozen_state_and_cannot_revive_after_stop() {
        let bridge = QuickReadBridgeState::default();
        let id = bridge.allocate_request_id();
        assert!(bridge
            .enqueue_or_deliver(make_payload(&id, "queued"))
            .is_none());
        let frozen = bridge
            .transition(None, None, super::RequestLifecycle::Frozen)
            .unwrap();
        let payloads = bridge.mark_ready_and_drain();
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0].state_seq, frozen.state_seq);
        assert_eq!(payloads[0].lifecycle, super::RequestLifecycle::Frozen);
        bridge.clear_active_request();
        assert!(bridge
            .enqueue_or_deliver(make_payload(&id, "late"))
            .is_none());
    }

    #[test]
    fn stale_stop_and_resume_cannot_change_the_current_request() {
        let bridge = QuickReadBridgeState::default();
        let first = bridge.allocate();
        let frozen = bridge
            .transition(
                Some(&first.request_id),
                None,
                super::RequestLifecycle::Frozen,
            )
            .unwrap();
        assert!(bridge
            .transition(
                Some(&first.request_id),
                Some(first.state_seq),
                super::RequestLifecycle::Active
            )
            .is_none());
        let current = bridge.allocate();
        assert!(current.state_seq > frozen.state_seq);
        assert!(bridge
            .transition(
                Some(&first.request_id),
                None,
                super::RequestLifecycle::Cancelled
            )
            .is_none());
        assert_eq!(bridge.current(None).unwrap().request_id, current.request_id);
    }

    #[test]
    fn native_selection_events_accept_one_time_tokens_and_explicit_service_text() {
        let selection: NativeEventEnvelope = serde_json::from_value(serde_json::json!({
            "event": "trigger_requested", "action": "from_here", "selectionToken": "snapshot-123"
        }))
        .unwrap();
        assert_eq!(selection.selection_token.as_deref(), Some("snapshot-123"));
        assert!(selection.reason.is_none());
        let service: NativeEventEnvelope = serde_json::from_value(serde_json::json!({
            "event": "trigger_requested", "action": "selection", "explicitText": "service selection"
        }))
        .unwrap();
        assert!(service.selection_token.is_none());
        assert_eq!(service.explicit_text.as_deref(), Some("service selection"));
    }

    #[test]
    fn result_read_event_carries_the_translated_text_without_a_selection_token() {
        let event: NativeEventEnvelope = serde_json::from_value(serde_json::json!({
            "event": "trigger_requested", "action": "result_read", "explicitText": "译文"
        }))
        .unwrap();
        assert_eq!(event.action.as_deref(), Some("result_read"));
        assert_eq!(event.explicit_text.as_deref(), Some("译文"));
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

    #[test]
    fn reload_recovers_unacked_trigger_and_ack_clears_it() {
        let state = QuickReadBridgeState::default();
        let req = state.allocate();
        let (ep1, initial) = state.mark_ready_next();
        assert_eq!(ep1, 1);
        assert!(initial.is_empty());
        assert!(state
            .enqueue_or_deliver(make_payload(&req.request_id, "during-reload"))
            .is_some());
        state.mark_unready(Some(ep1));
        let (ep2, recovered) = state.mark_ready_next();
        assert_eq!(ep2, 2);
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].request_id, req.request_id);
        assert_eq!(recovered[0].text, "during-reload");
        // Stale mount epochs cannot clear unacked triggers or roll back frontend_epoch.
        assert!(!state.ack_trigger(&req.request_id, Some(ep1)));
        assert!(!state.ack_trigger(&req.request_id, None));
        assert!(state.mark_ready_with_epoch(Some(ep1)).is_none());
        assert!(state.mark_ready_with_epoch(None).is_none());
        assert!(state.ack_trigger(&req.request_id, Some(ep2)));
        let (ep3, drained_after_ack) = state.mark_ready_next();
        assert_eq!(ep3, 3);
        assert!(drained_after_ack.is_empty());
    }

    #[test]
    fn transition_to_frozen_clears_cloud_confirmation_key() {
        let state = QuickReadBridgeState::default();
        let req = state.allocate();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.confirmed_key = Some("confirm-key".into());
        }
        assert!(state
            .transition(
                Some(&req.request_id),
                Some(req.state_seq),
                super::RequestLifecycle::Frozen,
            )
            .is_some());
        assert!(state.inner.lock().unwrap().confirmed_key.is_none());
    }

    #[tokio::test]
    async fn dispatch_http_cancel_before_connect_sends_zero_body_bytes_and_no_billing() {
        use futures_util::StreamExt;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        // Stall TLS handshake after authorize_preflight() passes so cancel fires deterministically
        // mid-transport before reqwest can poll body_stream() / commit_on_body_write().
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel::<()>();
        let (hold_tx, hold_rx) = tokio::sync::oneshot::channel::<()>();
        let received_bytes = std::sync::Arc::new(std::sync::Mutex::new(Vec::<u8>::new()));
        let received_clone = received_bytes.clone();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            if let Ok(n) = sock.read(&mut buf).await {
                received_clone.lock().unwrap().extend_from_slice(&buf[..n]);
            }
            let _ = accepted_tx.send(());
            let _ = hold_rx.await;
            let _ = sock.shutdown().await;
        });

        let bridge = QuickReadBridgeState::default();
        let active = bridge.allocate();
        let gate = make_gate(&active, 200);
        let cancel = CancellationToken::new();
        let submitted_chars = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sc = submitted_chars.clone();
        let attempt = DispatchAttempt {
            bridge: &bridge,
            gate: gate.clone(),
            cancel: cancel.clone(),
            submitted: tauri::ipc::Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                    if let Ok(n) = s.trim().parse::<usize>() {
                        sc.fetch_add(n, Ordering::SeqCst);
                    }
                }
                Ok(())
            }),
            committed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };

        let url = format!("https://{}/v1/audio/speech", addr);
        let gate_key = gate.key.clone();
        let (res, _) = tokio::join!(
            super::dispatch_http(&attempt, url, HashMap::new(), "secret-text".into()),
            async {
                accepted_rx.await.unwrap();
                assert!(!attempt.committed.load(Ordering::SeqCst));
                assert!(bridge.inner.lock().unwrap().billing.get(&gate_key).is_none());
                cancel.cancel();
            }
        );
        drop(hold_tx);
        let _ = server.await;
        assert_eq!(res, Err("dispatch_cancelled"));
        assert!(!attempt.committed.load(Ordering::SeqCst));
        assert!(!received_bytes
            .lock()
            .unwrap()
            .windows(b"secret-text".len())
            .any(|w| w == b"secret-text"));
        assert_eq!(submitted_chars.load(Ordering::SeqCst), 0);
        assert_eq!(bridge.current(None).unwrap().actual_dispatched_chars, 0);
        assert!(bridge.inner.lock().unwrap().billing.get(&gate.key).is_none());
        drop(attempt);
        assert!(bridge.inner.lock().unwrap().billing.get(&gate.key).is_none());

        // Also verify Freezing lifecycle after authorize_preflight() rejects body_stream before commit.
        let active2 = bridge.allocate();
        let gate2 = make_gate(&active2, 15);
        let attempt2 = DispatchAttempt {
            bridge: &bridge,
            gate: gate2.clone(),
            cancel: CancellationToken::new(),
            submitted: tauri::ipc::Channel::new(|_| Ok(())),
            committed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        assert!(attempt2.authorize_preflight().is_ok());
        let rejection = std::sync::Arc::new(std::sync::Mutex::new(None));
        let mut stream = Box::pin(attempt2.body_stream(b"never-sent-body".to_vec(), rejection.clone()));
        assert!(bridge
            .transition(
                Some(&active2.request_id),
                Some(active2.state_seq),
                super::RequestLifecycle::Frozen,
            )
            .is_some());
        let chunk = stream.next().await;
        assert!(matches!(chunk, Some(Err(_))));
        assert_eq!(*rejection.lock().unwrap(), Some("dispatch_cancelled"));
        assert!(!attempt2.committed.load(Ordering::SeqCst));
        assert!(bridge.inner.lock().unwrap().billing.get(&gate2.key).is_none());
    }

    #[tokio::test]
    async fn dispatch_http_normal_path_delivers_body_and_marks_decode_guard() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut req = Vec::new();
            let mut buf = [0u8; 1024];
            loop {
                let n = sock.read(&mut buf).await.unwrap();
                if n == 0 {
                    break;
                }
                req.extend_from_slice(&buf[..n]);
                if req.windows(b"hello-tts".len()).any(|w| w == b"hello-tts") {
                    break;
                }
            }
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nRIFF")
                .await;
            let _ = sock.shutdown().await;
            String::from_utf8_lossy(&req).to_string()
        });

        let bridge = QuickReadBridgeState::default();
        let active = bridge.allocate();
        let gate = make_gate(&active, 9);
        let submitted_chars = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let sc = submitted_chars.clone();
        let attempt = DispatchAttempt {
            bridge: &bridge,
            gate: gate.clone(),
            cancel: CancellationToken::new(),
            submitted: tauri::ipc::Channel::new(move |body| {
                if let tauri::ipc::InvokeResponseBody::Json(s) = body {
                    if let Ok(n) = s.trim().parse::<usize>() {
                        sc.fetch_add(n, Ordering::SeqCst);
                    }
                }
                Ok(())
            }),
            committed: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };

        let url = format!("http://{}/v1/audio/speech", addr);
        let pkt = super::dispatch_http(&attempt, url, HashMap::new(), "hello-tts".into())
            .await
            .unwrap();
        let raw_req = server.await.unwrap();
        assert!(raw_req.contains("hello-tts"));
        assert_eq!(&pkt[..2], &200u16.to_be_bytes());
        assert_eq!(&pkt[2..], b"RIFF");
        assert_eq!(submitted_chars.load(Ordering::SeqCst), 9);
        assert_eq!(bridge.current(None).unwrap().actual_dispatched_chars, 9);
        assert_eq!(
            bridge.inner.lock().unwrap().billing.get(&gate.key).unwrap().state,
            super::BillingState::SucceededButDecodeFailed
        );
    }
}
