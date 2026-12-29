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
use std::sync::{Mutex, OnceLock};
use std::task::Poll;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tokio_util::sync::CancellationToken;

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
        pub fn qr_mac_is_ax_trusted() -> bool;
        pub fn qr_mac_prompt_ax_permission() -> bool;
        pub fn qr_mac_open_ax_settings();
        pub fn qr_mac_set_request_state(id: *const c_char, seq: u64, lifecycle: *const c_char);
        pub fn qr_mac_play_earcon(kind: *const c_char, id: *const c_char);
        pub fn qr_mac_copy_hotkey_status_json() -> *mut c_char;
        pub fn qr_mac_free_string(ptr: *mut c_char);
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
    voice_id: Option<String>,
    engine: Option<String>,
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
    next_seq: u64,
    #[cfg(readest_voice_local)]
    panel_revision: u64,
    request: Option<RequestState>,
    pending_payload: Option<QuickReadTriggerPayload>,
    pending_navigation: bool,
    pending_settings: std::collections::BTreeMap<String, String>,
    billing: HashMap<String, BillingRecord>,
    dispatches: HashMap<String, CancellationToken>,
    cancelled_before_dispatch: HashSet<String>,
    confirmed_key: Option<String>,
}

#[derive(Default)]
pub struct QuickReadBridgeState {
    inner: Mutex<BridgeInner>,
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
        inner.request = Some(state.clone());
        inner.confirmed_key = None;
        inner.cancelled_before_dispatch.clear();
        inner.pending_payload = None;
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
        if lifecycle == RequestLifecycle::Cancelled {
            inner.pending_payload = None;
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
        if inner.frontend_ready {
            Some(request.stamp(payload))
        } else {
            inner.pending_payload = Some(payload);
            None
        }
    }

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
                "open_quick_read_settings" => {
                    show_main_window(app);
                    let mut inner = state.inner.lock().unwrap_or_else(|e| e.into_inner());
                    if !inner.frontend_ready {
                        inner.pending_navigation = true;
                        return;
                    }
                    None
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
    if let Some(request) = state.current(None) {
        if request.lifecycle != RequestLifecycle::Cancelled {
            emit_control(&app, "begin_extract", None, Some(request));
        }
    }
    for payload in pending {
        let _ = app.emit_to("main", QUICK_READ_TRIGGER_EVENT, payload);
    }
    Ok(())
}

#[tauri::command]
pub fn quick_read_request_state(
    app: AppHandle,
    request_id: String,
    action: Option<String>,
    state_seq: Option<u64>,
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

#[derive(Deserialize)]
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
}

impl DispatchAttempt<'_> {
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
    let mut request = client.post(url).body(body);
    for (name, value) in headers {
        request = request.header(name.as_str(), value.as_str());
    }
    let request = request.build().map_err(|_| "speech_transport_failed")?;
    let response = attempt
        .send(async { client.execute(request).await }, true)
        .await?
        .map_err(|_| "speech_transport_failed")?;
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

#[cfg(test)]
mod tests {
    use super::*;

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
}
