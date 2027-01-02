use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::control_plane_broker::{
    execute_control_plane_request, parse_and_validate_api_base_url, send_winhttp_request,
    ControlPlaneBrokerRequest, ControlPlaneBrokerResponse, ParsedApiOrigin,
};
use crate::device_vault::{
    delete_bridge_pairing_token, delete_device_credential, get_bridge_vault_status,
    get_vault_status, load_bridge_pairing_token, store_bridge_pairing_token,
    validate_pairing_token, BridgeVaultStatusResponse, VaultStatusResponse,
};
use crate::ipc_protocol::{
    validate_action_batch, verify_ipc_mac_v2, IpcCallAuth, IpcSessionAuth, NativePerceptionEvent,
    ReplayGuard, ALLOWED_IPC_COMMANDS, IPC_PROTOCOL_VERSION, IPC_REPLAY_WINDOW_MS,
    MAX_IPC_MESSAGE_BYTES, WINDOWS_PIPE_SDDL_OWNER_ONLY,
};
use crate::win_native::{
    dispatch_native_click, dispatch_native_wait, get_active_window_info, NativeWindowInfo,
};
use crate::worker_lifecycle::{
    diagnose_prerequisites, SystemDiagnosticsSnapshot, WorkerStatusSnapshot, WorkerSupervisor,
};
use tauri::Manager;

const MAX_PERCEPTION_EVENTS: usize = 256;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug)]
pub struct DesktopHostState {
    pub halted: Mutex<bool>,
    pub halt_reason: Mutex<Option<String>>,
    pub cancel_flag: AtomicBool,
    pub session: Mutex<IpcSessionAuth>,
    pub replay_guard: Mutex<ReplayGuard>,
    pub worker: WorkerSupervisor,
    pub perception_queue: Mutex<VecDeque<NativePerceptionEvent>>,
}

impl Default for DesktopHostState {
    fn default() -> Self {
        Self {
            halted: Mutex::new(false),
            halt_reason: Mutex::new(None),
            cancel_flag: AtomicBool::new(false),
            session: Mutex::new(IpcSessionAuth::inactive()),
            replay_guard: Mutex::new(ReplayGuard::default()),
            worker: WorkerSupervisor::default(),
            perception_queue: Mutex::new(VecDeque::with_capacity(64)),
        }
    }
}

impl DesktopHostState {
    pub fn push_perception(&self, ev: NativePerceptionEvent) {
        let mut q = self.perception_queue.lock().unwrap_or_else(|e| e.into_inner());
        if q.len() >= MAX_PERCEPTION_EVENTS {
            q.pop_front();
        }
        q.push_back(ev);
    }

    /// Fail-closed verification of session state, timestamp window, nonce replay guard, and HMAC-SHA256.
    pub fn verify_authenticated_call(
        &self,
        command: &str,
        auth: Option<&IpcCallAuth>,
        payload_canonical: &str,
    ) -> Result<(), String> {
        let auth = auth.ok_or_else(|| "Missing authenticated IPC session header.".to_string())?;
        if auth.version != IPC_PROTOCOL_VERSION {
            return Err(format!("Unsupported IPC protocol version: {}.", auth.version));
        }
        let now = now_ms();
        let session = self.session.lock().unwrap_or_else(|e| e.into_inner());
        if !session.is_valid_at(&auth.session_id, now) {
            return Err("IPC session is inactive, mismatched, or expired.".to_string());
        }
        let mac_ok = verify_ipc_mac_v2(
            session.secret(),
            auth.version,
            &auth.session_id,
            &auth.request_id,
            command,
            auth.timestamp_ms,
            payload_canonical,
            &auth.auth_mac,
        );
        drop(session);
        if !mac_ok {
            return Err("IPC HMAC-SHA256 authentication failed.".to_string());
        }
        let mut replay = self.replay_guard.lock().unwrap_or_else(|e| e.into_inner());
        replay.check_and_record(&auth.request_id, auth.timestamp_ms, now)?;
        Ok(())
    }

    pub fn reset_session(&self) {
        let mut session = self.session.lock().unwrap_or_else(|e| e.into_inner());
        session.clear();
        drop(session);
        let mut replay = self.replay_guard.lock().unwrap_or_else(|e| e.into_inner());
        replay.clear();
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSessionInitResponse {
    pub ok: bool,
    pub protocol_version: u32,
    pub session_id: String,
    pub session_key_hex: String,
    pub expires_at_ms: u64,
    pub replay_window_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCapabilities {
    pub batch: bool,
    pub hybrid: bool,
    pub websocket: bool,
    pub recording: bool,
    pub global_esc: bool,
    pub token_rotation: bool,
    pub screen_capture: bool,
    pub named_pipe_ipc: bool,
    pub native_window_info: bool,
    pub native_input_tagged: bool,
    pub python_uia_fallback: bool,
    pub offline_capable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeHealthResponse {
    pub ready: bool,
    pub authorized: bool,
    pub session_required: bool,
    pub session_established: bool,
    pub replay_window_ms: u64,
    pub pipe_security_verified: bool,
    pub platform: String,
    pub version: String,
    pub halted: bool,
    pub halt_reason: Option<String>,
    pub pipe_name: String,
    pub pipe_sddl: String,
    pub max_message_bytes: usize,
    pub worker_heartbeat_age_ms: u64,
    pub capabilities: NativeCapabilities,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeExecuteRequest {
    #[serde(rename = "type")]
    pub command_type: String,
    pub task_id: Option<String>,
    pub run_id: Option<String>,
    pub approval_token: Option<String>,
    pub payload: Option<Value>,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeExecuteResponse {
    pub ok: bool,
    pub command_type: String,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub halted: bool,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeControlRequest {
    pub task_id: String,
    pub reason: Option<String>,
    pub run_id: Option<String>,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeControlResponse {
    pub ok: bool,
    pub state: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfflineCapabilitiesResponse {
    pub offline_supported: Vec<String>,
    pub cloud_required: Vec<String>,
    pub python_uia_fallback_retained: bool,
}

/// Strictly allow-listed desktop command types matching `DesktopCommand` in TypeScript.
/// Unrestricted shell execution is intentionally NOT supported.
const ALLOWED_COMMAND_TYPES: &[&str] = &[
    "action",
    "actions_batch",
    "hybrid_step",
    "capture_screen",
];

/// Establishes an ephemeral per-window authenticated IPC session (in-memory only, never logged).
#[tauri::command]
pub fn jarvis_desktop_session_init(
    state: tauri::State<'_, DesktopHostState>,
) -> NativeSessionInitResponse {
    let now = now_ms();
    let (next_session, secret_hex) = IpcSessionAuth::establish(now);
    let session_id = next_session.session_id.clone();
    let expires_at_ms = next_session.expires_at_ms;
    {
        let mut guard = state.session.lock().unwrap_or_else(|e| e.into_inner());
        guard.clear();
        *guard = next_session;
    }
    state.replay_guard.lock().unwrap_or_else(|e| e.into_inner()).clear();
    NativeSessionInitResponse {
        ok: true,
        protocol_version: IPC_PROTOCOL_VERSION,
        session_id,
        session_key_hex: secret_hex,
        expires_at_ms,
        replay_window_ms: IPC_REPLAY_WINDOW_MS,
    }
}

/// Zeroizes session credentials and clears replay state on disconnect.
#[tauri::command]
pub fn jarvis_desktop_session_reset(
    state: tauri::State<'_, DesktopHostState>,
) -> NativeControlResponse {
    state.reset_session();
    NativeControlResponse {
        ok: true,
        state: "session_cleared".to_string(),
        error: None,
    }
}

/// Stage 6.1 fail-closed health handler.
/// Reports `ready: false, authorized: false` whenever the named-pipe Python worker
/// or Windows native runtime is not yet verified/attached in the current host.
#[tauri::command]
pub fn jarvis_desktop_health(state: tauri::State<'_, DesktopHostState>) -> NativeHealthResponse {
    let halted = *state.halted.lock().unwrap_or_else(|e| e.into_inner());
    let halt_reason = state
        .halt_reason
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let session_established = state
        .session
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .active;
    let is_windows = cfg!(windows);
    let worker_snap = state.worker.poll_health();
    let _ = ALLOWED_IPC_COMMANDS.len();

    if !is_windows {
        return NativeHealthResponse {
            ready: false,
            authorized: false,
            session_required: true,
            session_established,
            replay_window_ms: IPC_REPLAY_WINDOW_MS,
            pipe_security_verified: false,
            platform: std::env::consts::OS.to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            halted,
            halt_reason,
            pipe_name: state.worker.pipe_name().to_string(),
            pipe_sddl: WINDOWS_PIPE_SDDL_OWNER_ONLY.to_string(),
            max_message_bytes: MAX_IPC_MESSAGE_BYTES,
            worker_heartbeat_age_ms: worker_snap.heartbeat_age_ms,
            capabilities: NativeCapabilities {
                batch: false,
                hybrid: false,
                websocket: false,
                recording: false,
                global_esc: false,
                token_rotation: false,
                screen_capture: false,
                named_pipe_ipc: false,
                native_window_info: false,
                native_input_tagged: false,
                python_uia_fallback: false,
                offline_capable: true,
            },
            error: Some(
                "Native Windows named-pipe host requires Windows 10/11. Use Web Bridge mode on this platform."
                    .to_string(),
            ),
        };
    }

    // Fail-closed until peer ACL verification and worker attach succeed on Windows 10/11.
    NativeHealthResponse {
        ready: false,
        authorized: false,
        session_required: true,
        session_established,
        replay_window_ms: IPC_REPLAY_WINDOW_MS,
        pipe_security_verified: false,
        platform: "win32".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        halted,
        halt_reason,
        pipe_name: state.worker.pipe_name().to_string(),
        pipe_sddl: WINDOWS_PIPE_SDDL_OWNER_ONLY.to_string(),
        max_message_bytes: MAX_IPC_MESSAGE_BYTES,
        worker_heartbeat_age_ms: worker_snap.heartbeat_age_ms,
        capabilities: NativeCapabilities {
            batch: true,
            hybrid: true,
            websocket: false,
            recording: false,
            global_esc: true,
            token_rotation: false,
            screen_capture: false,
            named_pipe_ipc: true,
            native_window_info: true,
            native_input_tagged: true,
            python_uia_fallback: true,
            offline_capable: true,
        },
        error: Some(
            "Windows native host compiled. Attach authenticated Python UIA worker over named pipe to report ready=true."
                .to_string(),
        ),
    }
}

fn canonical_execute_digest(req: &NativeExecuteRequest) -> String {
    format!(
        "{}|{}|{}",
        req.command_type,
        req.task_id.as_deref().unwrap_or(""),
        req.run_id.as_deref().unwrap_or("")
    )
}

fn canonical_control_digest(req: &NativeControlRequest) -> String {
    format!(
        "{}|{}",
        req.task_id,
        req.run_id.as_deref().unwrap_or("")
    )
}

#[tauri::command]
pub fn jarvis_desktop_execute(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeExecuteRequest,
) -> NativeExecuteResponse {
    let start = Instant::now();
    let digest = canonical_execute_digest(&request);
    if let Err(auth_err) = state.verify_authenticated_call("execute", request.auth.as_ref(), &digest)
    {
        return NativeExecuteResponse {
            ok: false,
            command_type: request.command_type,
            summary: None,
            error: Some(auth_err),
            halted: false,
            duration_ms: 0,
        };
    }

    if !ALLOWED_COMMAND_TYPES.contains(&request.command_type.as_str()) {
        return NativeExecuteResponse {
            ok: false,
            command_type: request.command_type,
            summary: None,
            error: Some("Command type is not permitted by the native IPC allow-list.".to_string()),
            halted: false,
            duration_ms: 0,
        };
    }

    if state.cancel_flag.load(Ordering::SeqCst)
        || *state.halted.lock().unwrap_or_else(|e| e.into_inner())
    {
        return NativeExecuteResponse {
            ok: false,
            command_type: request.command_type,
            summary: None,
            error: Some("Native execution is halted/cancelled.".to_string()),
            halted: true,
            duration_ms: start.elapsed().as_millis() as u64,
        };
    }

    // Validate complete batch BEFORE executing step 1
    if request.command_type == "actions_batch" {
        let actions = request
            .payload
            .as_ref()
            .and_then(|p| p.get("actions"))
            .and_then(Value::as_array);
        let Some(steps) = actions else {
            return NativeExecuteResponse {
                ok: false,
                command_type: request.command_type,
                summary: None,
                error: Some("actions_batch requires a valid actions array.".to_string()),
                halted: false,
                duration_ms: start.elapsed().as_millis() as u64,
            };
        };
        if let Err(msg) = validate_action_batch(steps) {
            return NativeExecuteResponse {
                ok: false,
                command_type: request.command_type,
                summary: None,
                error: Some(msg),
                halted: false,
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }
        let mut completed = 0usize;
        for step in steps {
            if state.cancel_flag.load(Ordering::SeqCst) {
                return NativeExecuteResponse {
                    ok: false,
                    command_type: request.command_type,
                    summary: Some(format!("Cancelled after {} step(s).", completed)),
                    error: Some("Batch cancelled between actions.".to_string()),
                    halted: true,
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
            let act = step.get("action").and_then(Value::as_str).unwrap_or("");
            if act == "wait" {
                let ms = step.get("waitMs").and_then(Value::as_u64).unwrap_or(0);
                let r = dispatch_native_wait(ms, &state.cancel_flag);
                if !r.ok {
                    return NativeExecuteResponse {
                        ok: false,
                        command_type: request.command_type,
                        summary: Some(format!("Stopped after {} step(s).", completed)),
                        error: r.error,
                        halted: r.cancelled,
                        duration_ms: start.elapsed().as_millis() as u64,
                    };
                }
                completed += 1;
            } else if act == "click" || act == "double_click" {
                let x = step.get("x").and_then(Value::as_i64).unwrap_or(0) as i32;
                let y = step.get("y").and_then(Value::as_i64).unwrap_or(0) as i32;
                let r = dispatch_native_click(x, y, act == "double_click", &state.cancel_flag);
                if !r.ok {
                    return NativeExecuteResponse {
                        ok: false,
                        command_type: request.command_type,
                        summary: Some(format!("Stopped after {} step(s).", completed)),
                        error: r.error,
                        halted: r.cancelled,
                        duration_ms: start.elapsed().as_millis() as u64,
                    };
                }
                completed += 1;
            } else {
                return NativeExecuteResponse {
                    ok: false,
                    command_type: request.command_type,
                    summary: Some(format!("Delegated after {} native step(s).", completed)),
                    error: Some(format!(
                        "Action '{}' requires attached Python UIA/hybrid worker over named pipe.",
                        act
                    )),
                    halted: false,
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
        }
        return NativeExecuteResponse {
            ok: true,
            command_type: request.command_type,
            summary: Some(format!("Executed {} native step(s).", completed)),
            error: None,
            halted: false,
            duration_ms: start.elapsed().as_millis() as u64,
        };
    }

    if request.command_type == "action" {
        if let Some(act_obj) = request
            .payload
            .as_ref()
            .and_then(|p| p.get("action"))
            .and_then(Value::as_object)
        {
            let act = act_obj.get("action").and_then(Value::as_str).unwrap_or("");
            if act == "wait" {
                let ms = act_obj.get("waitMs").and_then(Value::as_u64).unwrap_or(0);
                let r = dispatch_native_wait(ms, &state.cancel_flag);
                return NativeExecuteResponse {
                    ok: r.ok,
                    command_type: request.command_type,
                    summary: r.summary,
                    error: r.error,
                    halted: r.cancelled,
                    duration_ms: r.duration_ms,
                };
            }
            if act == "click" || act == "double_click" {
                let x = act_obj.get("x").and_then(Value::as_i64).unwrap_or(0) as i32;
                let y = act_obj.get("y").and_then(Value::as_i64).unwrap_or(0) as i32;
                let r = dispatch_native_click(x, y, act == "double_click", &state.cancel_flag);
                return NativeExecuteResponse {
                    ok: r.ok,
                    command_type: request.command_type,
                    summary: r.summary,
                    error: r.error,
                    halted: r.cancelled,
                    duration_ms: r.duration_ms,
                };
            }
        }
    }

    // Fail-closed fallback message for actions requiring attached Python UIA/Browser worker.
    NativeExecuteResponse {
        ok: false,
        command_type: request.command_type,
        summary: None,
        error: Some(
            "Native Windows named-pipe worker is required for this command (fail-closed)."
                .to_string(),
        ),
        halted: false,
        duration_ms: start.elapsed().as_millis() as u64,
    }
}

#[tauri::command]
pub fn jarvis_desktop_cancel(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeControlRequest,
) -> NativeControlResponse {
    // Safety-critical cancel requires auth when a session is active, otherwise still halts fail-safe
    let digest = canonical_control_digest(&request);
    let session_active = state.session.lock().unwrap_or_else(|e| e.into_inner()).active;
    if session_active {
        if let Err(auth_err) =
            state.verify_authenticated_call("cancel", request.auth.as_ref(), &digest)
        {
            return NativeControlResponse {
                ok: false,
                state: "cancel_failed".to_string(),
                error: Some(auth_err),
            };
        }
    }

    let reason = request
        .reason
        .unwrap_or_else(|| "Cancelled by user.".to_string());
    state.cancel_flag.store(true, Ordering::SeqCst);
    *state.halted.lock().unwrap_or_else(|e| e.into_inner()) = true;
    *state.halt_reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason);
    state.push_perception(NativePerceptionEvent {
        source: "system".to_string(),
        event_type: "observation_invalidated".to_string(),
        timestamp: now_ms(),
        window_or_tab_id: None,
        target: Some("native_cancel".to_string()),
        app_context: Some("desktop".to_string()),
        confidence: 1.0,
        synthetic: true,
        sensitive_window: false,
        task_id: Some(request.task_id),
    });

    NativeControlResponse {
        ok: true,
        state: "cancelled".to_string(),
        error: None,
    }
}

#[tauri::command]
pub fn jarvis_desktop_pause(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeControlRequest,
) -> NativeControlResponse {
    let digest = canonical_control_digest(&request);
    if let Err(auth_err) = state.verify_authenticated_call("pause", request.auth.as_ref(), &digest) {
        return NativeControlResponse {
            ok: false,
            state: "unavailable".to_string(),
            error: Some(auth_err),
        };
    }

    state.cancel_flag.store(true, Ordering::SeqCst);
    *state.halted.lock().unwrap_or_else(|e| e.into_inner()) = true;
    *state.halt_reason.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(request.reason.unwrap_or_else(|| "Paused.".to_string()));
    NativeControlResponse {
        ok: true,
        state: "paused".to_string(),
        error: None,
    }
}

#[tauri::command]
pub fn jarvis_desktop_resume(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeControlRequest,
) -> NativeControlResponse {
    let digest = canonical_control_digest(&request);
    if let Err(auth_err) = state.verify_authenticated_call("resume", request.auth.as_ref(), &digest)
    {
        return NativeControlResponse {
            ok: false,
            state: "unavailable".to_string(),
            error: Some(auth_err),
        };
    }

    state.cancel_flag.store(false, Ordering::SeqCst);
    *state.halted.lock().unwrap_or_else(|e| e.into_inner()) = false;
    *state.halt_reason.lock().unwrap_or_else(|e| e.into_inner()) = None;
    let drifted = state.worker.record_heartbeat();
    if drifted {
        state.worker.clear_sleep_resume();
    }

    NativeControlResponse {
        ok: true,
        state: "resumed".to_string(),
        error: None,
    }
}

#[tauri::command]
pub fn jarvis_desktop_window_info(
    state: tauri::State<'_, DesktopHostState>,
) -> Result<NativeWindowInfo, String> {
    let info = get_active_window_info()?;
    state.push_perception(NativePerceptionEvent {
        source: "windows_uia".to_string(),
        event_type: "window_focused".to_string(),
        timestamp: now_ms(),
        window_or_tab_id: Some(format!("hwnd-{}", info.hwnd)),
        target: Some(info.title.clone()),
        app_context: Some(info.platform.clone()),
        confidence: 0.98,
        synthetic: false,
        sensitive_window: info.sensitive_window,
        task_id: None,
    });
    Ok(info)
}

#[tauri::command]
pub fn jarvis_desktop_perception_events(
    state: tauri::State<'_, DesktopHostState>,
    limit: Option<usize>,
) -> Vec<NativePerceptionEvent> {
    let cap = limit.unwrap_or(40).min(MAX_PERCEPTION_EVENTS);
    let mut q = state.perception_queue.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = Vec::with_capacity(q.len().min(cap));
    while out.len() < cap {
        if let Some(ev) = q.pop_front() {
            out.push(ev);
        } else {
            break;
        }
    }
    out
}

#[tauri::command]
pub fn jarvis_desktop_worker_status(
    state: tauri::State<'_, DesktopHostState>,
) -> WorkerStatusSnapshot {
    state.worker.record_heartbeat();
    state.worker.poll_health()
}

#[tauri::command]
pub fn jarvis_desktop_offline_capabilities() -> OfflineCapabilitiesResponse {
    OfflineCapabilitiesResponse {
        offline_supported: vec![
            "open_local_applications".to_string(),
            "approved_learned_skills".to_string(),
            "local_folder_navigation".to_string(),
            "authorized_native_input".to_string(),
            "local_window_metadata".to_string(),
            "local_sqlite_skill_registry".to_string(),
        ],
        cloud_required: vec![
            "cloud_ai_planning_and_generation".to_string(),
            "firestore_cloud_sync".to_string(),
            "web_search_and_workspace_oauth".to_string(),
        ],
        python_uia_fallback_retained: true,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVaultRequest {
    pub device_id: String,
    pub auth: Option<IpcCallAuth>,
}

/// Returns whether a DPAPI-protected credential exists for `deviceId` WITHOUT ever returning the secret.
#[tauri::command]
pub fn jarvis_desktop_vault_status(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeVaultRequest,
) -> VaultStatusResponse {
    let digest = format!("vault_status|{}", request.device_id.trim());
    if let Err(auth_err) =
        state.verify_authenticated_call("vault_status", request.auth.as_ref(), &digest)
    {
        return VaultStatusResponse {
            available: false,
            backend: "unavailable".to_string(),
            has_credential: false,
            device_id: request.device_id,
            error: Some(auth_err),
        };
    }
    get_vault_status(&request.device_id)
}

/// Deletes the DPAPI-protected credential blob for `deviceId` (e.g., on revoke or explicit unpair).
#[tauri::command]
pub fn jarvis_desktop_vault_delete(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeVaultRequest,
) -> NativeControlResponse {
    let digest = format!("vault_delete|{}", request.device_id.trim());
    if let Err(auth_err) =
        state.verify_authenticated_call("vault_delete", request.auth.as_ref(), &digest)
    {
        return NativeControlResponse {
            ok: false,
            state: "unavailable".to_string(),
            error: Some(auth_err),
        };
    }
    match delete_device_credential(&request.device_id) {
        Ok(deleted) => NativeControlResponse {
            ok: true,
            state: if deleted { "deleted" } else { "absent" }.to_string(),
            error: None,
        },
        Err(err) => NativeControlResponse {
            ok: false,
            state: "unavailable".to_string(),
            error: Some(err),
        },
    }
}

/// Routes allow-listed control-plane requests through the native Windows DPAPI/WinHTTP boundary.
/// Raw device credentials never enter or leave JavaScript.
#[tauri::command]
pub fn jarvis_desktop_control_plane_request(
    state: tauri::State<'_, DesktopHostState>,
    request: ControlPlaneBrokerRequest,
) -> ControlPlaneBrokerResponse {
    let digest = format!(
        "{}|{}|{}",
        request.operation.trim(),
        request.device_id.trim(),
        request.task_id.as_deref().unwrap_or("").trim()
    );
    if let Err(auth_err) = state.verify_authenticated_call(
        "control_plane_request",
        request.auth.as_ref(),
        &digest,
    ) {
        return ControlPlaneBrokerResponse {
            ok: false,
            status: 401,
            stored_in_vault: false,
            vault_deleted: false,
            error_code: Some("IPC_UNAUTHORIZED".to_string()),
            error: Some(auth_err),
            data: None,
        };
    }
    execute_control_plane_request(request)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDiagnosticsRequest {
    pub device_id: Option<String>,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWorkerStartRequest {
    pub manual_repair: Option<bool>,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWorkerStopRequest {
    pub auth: Option<IpcCallAuth>,
}

/// Returns honest prerequisite & runtime diagnostics (Python runtime, bundled helper script,
/// DPAPI vault readiness, WebView2, worker health). Never exposes stored credentials.
#[tauri::command]
pub fn jarvis_desktop_system_diagnostics(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopHostState>,
    request: NativeDiagnosticsRequest,
) -> Result<SystemDiagnosticsSnapshot, String> {
    let device_id = request.device_id.as_deref().unwrap_or("").trim();
    let digest = format!("system_diagnostics|{}", device_id);
    state.verify_authenticated_call("system_diagnostics", request.auth.as_ref(), &digest)?;
    let resource_dir = app.path().resource_dir().ok();
    let (vault_available, vault_has_credential) = if !device_id.is_empty() {
        let v = get_vault_status(device_id);
        (v.available, v.has_credential)
    } else {
        (cfg!(windows), false)
    };
    Ok(diagnose_prerequisites(
        &state.worker,
        resource_dir.as_deref(),
        vault_available,
        vault_has_credential,
    ))
}

/// Starts Jarvis's managed local Python UIA/desktop worker over an owner-only named pipe.
/// Enforces HMAC session verification, Job Object orphan prevention, and bounded restarts.
#[tauri::command]
pub fn jarvis_desktop_worker_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, DesktopHostState>,
    request: NativeWorkerStartRequest,
) -> Result<WorkerStatusSnapshot, String> {
    let manual_repair = request.manual_repair.unwrap_or(false);
    let digest = format!(
        "worker_start|{}",
        if manual_repair { "repair" } else { "start" }
    );
    state.verify_authenticated_call("worker_start", request.auth.as_ref(), &digest)?;
    let resource_dir = app.path().resource_dir().ok();
    state
        .worker
        .start_managed_worker(resource_dir.as_deref(), manual_repair)
}

/// Stops only Jarvis's managed child Python worker process cleanly.
#[tauri::command]
pub fn jarvis_desktop_worker_stop(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeWorkerStopRequest,
) -> Result<WorkerStatusSnapshot, String> {
    state.verify_authenticated_call("worker_stop", request.auth.as_ref(), "worker_stop|")?;
    Ok(state.worker.stop_managed_worker())
}

/// Strictly validates local Desktop Hands bridge URL.
/// Must be loopback (127.0.0.1 or localhost), HTTP, port 1024..=65535, with no path traversal.
pub fn validate_bridge_url(raw: &str) -> Result<ParsedApiOrigin, String> {
    let origin = parse_and_validate_api_base_url(raw)?;
    if origin.scheme_https {
        return Err("Bridge URL must use local HTTP loopback (http://127.0.0.1:<port>).".to_string());
    }
    let lower_host = origin.host.to_ascii_lowercase();
    if lower_host != "127.0.0.1" && lower_host != "localhost" && lower_host != "[::1]" {
        return Err("Bridge URL host must be 127.0.0.1 or localhost.".to_string());
    }
    if origin.port < 1024 {
        return Err("Bridge port must be in range 1024-65535.".to_string());
    }
    Ok(origin)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeStatusRequest {
    pub bridge_url: Option<String>,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeStatusResponse {
    pub vault_available: bool,
    pub has_token: bool,
    pub connected: bool,
    pub bridge_url: Option<String>,
    pub bridge_version: Option<String>,
    pub os: Option<String>,
    pub platform: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgePairRequest {
    pub bridge_url: String,
    pub token: String,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgePairResponse {
    pub success: bool,
    pub bridge_url: String,
    pub bridge_version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeUnpairRequest {
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeUnpairResponse {
    pub success: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeRotateRequest {
    pub bridge_url: String,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeRotateResponse {
    pub success: bool,
    pub previous_token_valid_until: Option<f64>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeExecuteRequest {
    pub bridge_url: String,
    pub endpoint: String,
    pub payload: Option<Value>,
    pub auth: Option<IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeBridgeExecuteResponse {
    pub ok: bool,
    pub status: u16,
    pub data: Option<Value>,
    pub error: Option<String>,
}

#[tauri::command]
pub fn jarvis_desktop_bridge_status(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeBridgeStatusRequest,
) -> Result<NativeBridgeStatusResponse, String> {
    let bridge_url_norm = request.bridge_url.as_deref().unwrap_or("").trim();
    let digest = format!("bridge_status|{}", bridge_url_norm);
    state.verify_authenticated_call("bridge_status", request.auth.as_ref(), &digest)?;

    let vault_status = get_bridge_vault_status();
    if !vault_status.has_token || bridge_url_norm.is_empty() {
        return Ok(NativeBridgeStatusResponse {
            vault_available: vault_status.available,
            has_token: vault_status.has_token,
            connected: false,
            bridge_url: if bridge_url_norm.is_empty() {
                None
            } else {
                Some(bridge_url_norm.to_string())
            },
            bridge_version: None,
            os: None,
            platform: None,
            error: vault_status.error,
        });
    }

    let origin = match validate_bridge_url(bridge_url_norm) {
        Ok(o) => o,
        Err(e) => {
            return Ok(NativeBridgeStatusResponse {
                vault_available: vault_status.available,
                has_token: true,
                connected: false,
                bridge_url: Some(bridge_url_norm.to_string()),
                bridge_version: None,
                os: None,
                platform: None,
                error: Some(e),
            });
        }
    };

    let token = match load_bridge_pairing_token() {
        Ok(t) => t,
        Err(e) => {
            return Ok(NativeBridgeStatusResponse {
                vault_available: vault_status.available,
                has_token: false,
                connected: false,
                bridge_url: Some(bridge_url_norm.to_string()),
                bridge_version: None,
                os: None,
                platform: None,
                error: Some(e),
            });
        }
    };

    let headers = format!(
        "Authorization: Bearer {}\r\nAccept: application/json\r\nOrigin: http://127.0.0.1\r\n",
        token.as_str()
    );
    drop(token);

    match send_winhttp_request(&origin, "GET", "/health", &headers, None) {
        Ok((status, body)) if status == 200 => {
            let json_val: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let version = json_val
                .get("version")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let os = json_val
                .get("os")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let platform = json_val
                .get("platform")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            Ok(NativeBridgeStatusResponse {
                vault_available: true,
                has_token: true,
                connected: true,
                bridge_url: Some(bridge_url_norm.to_string()),
                bridge_version: version,
                os,
                platform,
                error: None,
            })
        }
        Ok((status, _)) => Ok(NativeBridgeStatusResponse {
            vault_available: true,
            has_token: true,
            connected: false,
            bridge_url: Some(bridge_url_norm.to_string()),
            bridge_version: None,
            os: None,
            platform: None,
            error: Some(format!("Bridge health probe returned HTTP status {}.", status)),
        }),
        Err(err) => Ok(NativeBridgeStatusResponse {
            vault_available: true,
            has_token: true,
            connected: false,
            bridge_url: Some(bridge_url_norm.to_string()),
            bridge_version: None,
            os: None,
            platform: None,
            error: Some(err),
        }),
    }
}

#[tauri::command]
pub fn jarvis_desktop_bridge_pair(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeBridgePairRequest,
) -> Result<NativeBridgePairResponse, String> {
    let bridge_url_norm = request.bridge_url.trim();
    let digest = format!("bridge_pair|{}", bridge_url_norm);
    state.verify_authenticated_call("bridge_pair", request.auth.as_ref(), &digest)?;

    let origin = validate_bridge_url(bridge_url_norm)?;
    validate_pairing_token(&request.token)?;

    // Verify pairing against bridge /health
    let headers = format!(
        "Authorization: Bearer {}\r\nAccept: application/json\r\nOrigin: http://127.0.0.1\r\n",
        request.token.trim()
    );
    let (status, body) = send_winhttp_request(&origin, "GET", "/health", &headers, None)
        .map_err(|e| format!("Failed to connect to local Desktop Hands bridge: {}", e))?;
    if status != 200 {
        return Err(format!(
            "Desktop Hands bridge pairing rejected (HTTP status {}). Check token.",
            status
        ));
    }

    let json_val: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    let version = json_val
        .get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    store_bridge_pairing_token(&request.token)?;

    Ok(NativeBridgePairResponse {
        success: true,
        bridge_url: bridge_url_norm.to_string(),
        bridge_version: version,
        error: None,
    })
}

#[tauri::command]
pub fn jarvis_desktop_bridge_unpair(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeBridgeUnpairRequest,
) -> Result<NativeBridgeUnpairResponse, String> {
    state.verify_authenticated_call("bridge_unpair", request.auth.as_ref(), "bridge_unpair|")?;
    match delete_bridge_pairing_token() {
        Ok(_) => Ok(NativeBridgeUnpairResponse {
            success: true,
            error: None,
        }),
        Err(e) => Ok(NativeBridgeUnpairResponse {
            success: false,
            error: Some(e),
        }),
    }
}

#[tauri::command]
pub fn jarvis_desktop_bridge_rotate(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeBridgeRotateRequest,
) -> Result<NativeBridgeRotateResponse, String> {
    let bridge_url_norm = request.bridge_url.trim();
    let digest = format!("bridge_rotate|{}", bridge_url_norm);
    state.verify_authenticated_call("bridge_rotate", request.auth.as_ref(), &digest)?;

    let origin = validate_bridge_url(bridge_url_norm)?;
    let current_token = load_bridge_pairing_token()?;

    let headers = format!(
        "Authorization: Bearer {}\r\nAccept: application/json\r\nContent-Type: application/json\r\nOrigin: http://127.0.0.1\r\n",
        current_token.as_str()
    );
    drop(current_token);

    let (status, body) = send_winhttp_request(
        &origin,
        "POST",
        "/api/token/rotate",
        &headers,
        Some(b"{}"),
    )
    .map_err(|e| format!("Desktop Hands token rotation call failed: {}", e))?;
    if status != 200 {
        return Err(format!(
            "Desktop Hands token rotation rejected by bridge (HTTP {}).",
            status
        ));
    }

    let val: Value = serde_json::from_str(&body)
        .map_err(|_| "Invalid JSON received from bridge token rotation.".to_string())?;
    let new_token = val
        .get("token")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Bridge response missing rotated token field.".to_string())?;

    store_bridge_pairing_token(new_token)?;
    let previous_until = val.get("previousTokenValidUntil").and_then(|v| v.as_f64());

    Ok(NativeBridgeRotateResponse {
        success: true,
        previous_token_valid_until: previous_until,
        error: None,
    })
}

#[tauri::command]
pub fn jarvis_desktop_bridge_execute(
    state: tauri::State<'_, DesktopHostState>,
    request: NativeBridgeExecuteRequest,
) -> Result<NativeBridgeExecuteResponse, String> {
    if *state.halted.lock().unwrap_or_else(|e| e.into_inner()) {
        return Err("Desktop host execution is halted by emergency kill switch.".to_string());
    }

    let bridge_url_norm = request.bridge_url.trim();
    let endpoint_norm = request.endpoint.trim();
    let digest = format!("bridge_execute|{}|{}", bridge_url_norm, endpoint_norm);
    state.verify_authenticated_call("bridge_execute", request.auth.as_ref(), &digest)?;

    let origin = validate_bridge_url(bridge_url_norm)?;

    // Endpoint allowlist
    let allowed_endpoints = [
        "/action",
        "/actions_batch",
        "/capture_screen",
        "/health",
        "/window_info",
    ];
    if !allowed_endpoints.contains(&endpoint_norm) {
        return Err(format!(
            "Bridge endpoint '{}' is not allow-listed.",
            endpoint_norm
        ));
    }

    if endpoint_norm == "/actions_batch" {
        if let Some(payload) = &request.payload {
            if let Some(actions) = payload.get("actions").and_then(|a| a.as_array()) {
                validate_action_batch(actions)?;
            }
        }
    }

    let token = load_bridge_pairing_token()?;
    let headers = format!(
        "Authorization: Bearer {}\r\nAccept: application/json\r\nContent-Type: application/json\r\nOrigin: http://127.0.0.1\r\n",
        token.as_str()
    );
    drop(token);

    let body_bytes = request
        .payload
        .as_ref()
        .map(|p| serde_json::to_vec(p).unwrap_or_default());

    let (status, resp_body) = send_winhttp_request(
        &origin,
        if endpoint_norm == "/health" {
            "GET"
        } else {
            "POST"
        },
        endpoint_norm,
        &headers,
        body_bytes.as_deref(),
    )
    .map_err(|e| format!("Bridge broker call failed: {}", e))?;

    let parsed: Option<Value> = serde_json::from_str(&resp_body).ok();

    Ok(NativeBridgeExecuteResponse {
        ok: status >= 200 && status < 300,
        status,
        data: parsed,
        error: if status >= 200 && status < 300 {
            None
        } else {
            Some(format!("Bridge returned HTTP error {}.", status))
        },
    })
}

