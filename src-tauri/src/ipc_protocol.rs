use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{compiler_fence, Ordering};

type HmacSha256 = Hmac<Sha256>;

/// Maximum allowed framed IPC message size (1 MiB) before JSON parsing.
pub const MAX_IPC_MESSAGE_BYTES: usize = 1_048_576;

/// Magic tag written to Win32 `INPUT.ki.dwExtraInfo` / `mi.dwExtraInfo` so Stage 5
/// human takeover monitoring never misclassifies Jarvis's own synthetic input.
pub const JARVIS_SYNTHETIC_MAGIC: usize = 0x4A41_5256; // "JARV"

/// Protocol version agreed between Tauri host, frontend, and local Python worker.
pub const IPC_PROTOCOL_VERSION: u32 = 1;

/// Replay window bounds for signed IPC messages.
pub const IPC_REPLAY_WINDOW_MS: u64 = 60_000;
pub const IPC_FUTURE_SKEW_MS: u64 = 5_000;
pub const IPC_SESSION_TTL_MS: u64 = 3_600_000;
pub const MAX_REPLAY_CACHE_ENTRIES: usize = 1_024;

/// Owner-only + SYSTEM SDDL DACL for Windows named pipes (no Network / Everyone access).
pub const WINDOWS_PIPE_SDDL_OWNER_ONLY: &str = "D:P(A;;GA;;;OW)(A;;GA;;;SY)";

/// Strictly allow-listed desktop command types across IPC.
/// Arbitrary shell/cmd/powershell/eval execution is intentionally excluded.
pub const ALLOWED_IPC_COMMANDS: &[&str] = &[
    "health",
    "session_init",
    "session_reset",
    "action",
    "actions_batch",
    "hybrid_step",
    "capture_screen",
    "cancel",
    "pause",
    "resume",
    "window_info",
    "perception_poll",
    "worker_status",
    "system_diagnostics",
    "worker_start",
    "worker_stop",
    "vault_status",
    "vault_delete",
    "control_plane_request",
    "shutdown",
    "bridge_status",
    "bridge_pair",
    "bridge_unpair",
    "bridge_rotate",
    "bridge_execute",
];

/// Strictly allow-listed action names for compound batches (no denylist bypasses).
/// Includes native Rust actions and delegated UIA/hybrid actions.
pub const ALLOWED_BATCH_ACTIONS: &[&str] = &[
    "wait",
    "move",
    "click",
    "double_click",
    "right_click",
    "drag",
    "scroll",
    "press_key",
    "hotkey",
    "type_text",
    "find_window",
    "focus_window",
    "done",
];

/// Explicitly blocked dangerous key combos (defense-in-depth parity with Python bridge).
pub const BLOCKED_KEY_COMBOS: &[&str] = &[
    "ctrl+alt+del",
    "ctrl+alt+delete",
    "win+l",
    "alt+f4",
    "ctrl+shift+esc",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcEnvelope {
    pub version: u32,
    pub session_id: Option<String>,
    pub request_id: String,
    pub task_id: Option<String>,
    pub command: String,
    pub timestamp_ms: u64,
    pub auth_mac: Option<String>,
    pub approval_token: Option<String>,
    pub payload: Option<Value>,
}

/// Per-call authentication metadata attached by the Tauri frontend adapter.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcCallAuth {
    pub version: u32,
    pub session_id: String,
    pub request_id: String,
    pub timestamp_ms: u64,
    pub auth_mac: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IpcResponseEnvelope {
    pub version: u32,
    pub request_id: String,
    pub task_id: Option<String>,
    pub ok: bool,
    pub code: Option<String>,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub data: Option<Value>,
    pub duration_ms: u64,
}

/// Normalized Stage 5 perception event emitted by the Rust native host.
/// Reuses the exact `UnifiedPerceptionEngine` event schema (no second event engine).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePerceptionEvent {
    pub source: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub timestamp: u64,
    pub window_or_tab_id: Option<String>,
    pub target: Option<String>,
    pub app_context: Option<String>,
    pub confidence: f32,
    pub synthetic: bool,
    pub sensitive_window: bool,
    pub task_id: Option<String>,
}

/// Overwrites sensitive byte slices in memory without compiler dead-store elimination.
pub fn zeroize_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    compiler_fence(Ordering::SeqCst);
}

/// Ephemeral authenticated IPC session bound to a single Tauri window lifecycle.
/// Debug intentionally redacts secret bytes so credentials never appear in logs.
pub struct IpcSessionAuth {
    pub session_id: String,
    secret: [u8; 32],
    pub established_at_ms: u64,
    pub expires_at_ms: u64,
    pub active: bool,
}

impl std::fmt::Debug for IpcSessionAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IpcSessionAuth")
            .field("session_id", &self.session_id)
            .field("secret", &"[REDACTED]")
            .field("established_at_ms", &self.established_at_ms)
            .field("expires_at_ms", &self.expires_at_ms)
            .field("active", &self.active)
            .finish()
    }
}

impl IpcSessionAuth {
    pub fn inactive() -> Self {
        Self {
            session_id: String::new(),
            secret: [0u8; 32],
            established_at_ms: 0,
            expires_at_ms: 0,
            active: false,
        }
    }

    pub fn establish(now_ms: u64) -> (Self, String) {
        let secret = generate_session_secret();
        let id_bytes = generate_session_secret();
        let session_id = format!("sess_{}", hex::encode(&id_bytes[..16]));
        let secret_hex = hex::encode(secret);
        let session = Self {
            session_id,
            secret,
            established_at_ms: now_ms,
            expires_at_ms: now_ms.saturating_add(IPC_SESSION_TTL_MS),
            active: true,
        };
        (session, secret_hex)
    }

    pub fn is_valid_at(&self, session_id: &str, now_ms: u64) -> bool {
        self.active
            && !self.session_id.is_empty()
            && self.session_id == session_id
            && now_ms >= self.established_at_ms.saturating_sub(IPC_FUTURE_SKEW_MS)
            && now_ms <= self.expires_at_ms
    }

    pub fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

    pub fn clear(&mut self) {
        zeroize_bytes(&mut self.secret);
        self.session_id.clear();
        self.established_at_ms = 0;
        self.expires_at_ms = 0;
        self.active = false;
    }
}

impl Drop for IpcSessionAuth {
    fn drop(&mut self) {
        self.clear();
    }
}

/// Bounded nonce/requestId replay cache enforcing timestamp freshness and uniqueness.
#[derive(Debug, Default)]
pub struct ReplayGuard {
    order: VecDeque<(String, u64)>,
    seen: HashSet<String>,
}

impl ReplayGuard {
    pub fn clear(&mut self) {
        self.order.clear();
        self.seen.clear();
    }

    fn prune(&mut self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(IPC_REPLAY_WINDOW_MS);
        while let Some((id, ts)) = self.order.front() {
            if *ts < cutoff || self.order.len() > MAX_REPLAY_CACHE_ENTRIES {
                let id_owned = id.clone();
                self.order.pop_front();
                self.seen.remove(&id_owned);
            } else {
                break;
            }
        }
    }

    pub fn check_and_record(&mut self, request_id: &str, timestamp_ms: u64, now_ms: u64) -> Result<(), String> {
        let trimmed = request_id.trim();
        if trimmed.is_empty() || trimmed.len() > 128 {
            return Err("IPC requestId is missing or invalid.".to_string());
        }
        if timestamp_ms > now_ms.saturating_add(IPC_FUTURE_SKEW_MS) {
            return Err("IPC timestamp is too far in the future.".to_string());
        }
        if now_ms.saturating_sub(timestamp_ms) > IPC_REPLAY_WINDOW_MS {
            return Err("IPC message timestamp expired (replay window exceeded).".to_string());
        }
        self.prune(now_ms);
        if self.seen.contains(trimmed) {
            return Err("Replayed IPC requestId rejected.".to_string());
        }
        if self.order.len() >= MAX_REPLAY_CACHE_ENTRIES {
            if let Some((oldest, _)) = self.order.pop_front() {
                self.seen.remove(&oldest);
            }
        }
        self.seen.insert(trimmed.to_string());
        self.order.push_back((trimmed.to_string(), timestamp_ms));
        Ok(())
    }
}

/// Validates a local Windows named-pipe path.
/// Rejects remote server pipes (`\\otherhost\pipe\...`), traversal, or unexpected prefixes.
pub fn validate_local_pipe_name(pipe_name: &str) -> bool {
    const PREFIX: &str = r"\\.\pipe\jarvis-hands-";
    if !pipe_name.starts_with(PREFIX) {
        return false;
    }
    let suffix = &pipe_name[PREFIX.len()..];
    if suffix.is_empty() || suffix.len() > 80 {
        return false;
    }
    if suffix.contains("..") || suffix.contains('\\') || suffix.contains('/') {
        return false;
    }
    suffix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Returns true if a window title indicates sensitive content (password managers, banking, private browsing).
pub fn is_sensitive_window_title(title: &str) -> bool {
    let lower = title.to_ascii_lowercase();
    const MARKERS: &[&str] = &[
        "1password",
        "bitwarden",
        "keepass",
        "lastpass",
        "keychain",
        "password manager",
        "credential",
        "bank",
        "paypal",
        "checkout",
        "incognito",
        "inprivate",
    ];
    MARKERS.iter().any(|m| lower.contains(m))
}

/// Masks sensitive window titles and truncates control characters.
pub fn sanitize_window_title(raw: &str) -> (String, bool) {
    let cleaned: String = raw
        .chars()
        .filter(|c| *c != '\0' && !c.is_control())
        .take(140)
        .collect();
    let trimmed = cleaned.trim();
    if !trimmed.is_empty() && is_sensitive_window_title(trimmed) {
        return ("[SENSITIVE_WINDOW]".to_string(), true);
    }
    (trimmed.to_string(), false)
}

/// Checks whether a value string resembles a secret/token that must never be logged or forwarded.
pub fn redact_sensitive_text(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("sk-")
        || lower.contains("aiza")
        || lower.contains("ghp_")
        || lower.contains("bearer ")
        || lower.contains("password=")
        || lower.contains("password:")
        || lower.contains("api_key=")
        || lower.contains("auth_token=")
        || lower.contains("cookie=")
        || lower.contains("sessionkey")
    {
        return "[REDACTED_SENSITIVE]".to_string();
    }
    raw.chars().filter(|c| *c != '\0').take(160).collect()
}

/// Normalizes key aliases so blocked-combo checks cannot be bypassed via `control` / `delete` / `escape` / `meta`.
pub fn normalize_hotkey_combo(keys: &[String]) -> String {
    keys.iter()
        .map(|k| match k.trim().to_ascii_lowercase().as_str() {
            "control" => "ctrl".to_string(),
            "delete" => "del".to_string(),
            "escape" => "esc".to_string(),
            "super" | "meta" | "windows" | "command" | "cmd" => "win".to_string(),
            other => other.to_string(),
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// Validates framing size and envelope schema before dispatching any IPC command.
pub fn validate_raw_ipc_message(raw: &[u8]) -> Result<IpcEnvelope, String> {
    if raw.is_empty() {
        return Err("Empty IPC message rejected.".to_string());
    }
    if raw.len() > MAX_IPC_MESSAGE_BYTES {
        return Err(format!(
            "IPC message exceeds {} byte limit.",
            MAX_IPC_MESSAGE_BYTES
        ));
    }
    let env: IpcEnvelope =
        serde_json::from_slice(raw).map_err(|_| "Malformed IPC JSON envelope.".to_string())?;
    if env.version != IPC_PROTOCOL_VERSION {
        return Err(format!(
            "Unsupported IPC protocol version: {}.",
            env.version
        ));
    }
    if env.request_id.trim().is_empty() || env.request_id.len() > 128 {
        return Err("IPC requestId is missing or invalid.".to_string());
    }
    if !ALLOWED_IPC_COMMANDS.contains(&env.command.as_str()) {
        return Err("Command is not permitted by the native IPC allow-list.".to_string());
    }
    Ok(env)
}

/// Computes HMAC-SHA256 hex digest over canonical v1 fields (kept for protocol helper parity).
#[allow(dead_code)]
pub fn compute_ipc_mac(
    secret: &[u8],
    version: u32,
    request_id: &str,
    command: &str,
    timestamp_ms: u64,
    payload_canonical: &str,
) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key size");
    mac.update(version.to_string().as_bytes());
    mac.update(b"|");
    mac.update(request_id.as_bytes());
    mac.update(b"|");
    mac.update(command.as_bytes());
    mac.update(b"|");
    mac.update(timestamp_ms.to_string().as_bytes());
    mac.update(b"|");
    mac.update(payload_canonical.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// Computes session-bound HMAC-SHA256 hex digest (`v|sessionId|requestId|command|timestampMs|payload`).
pub fn compute_ipc_mac_v2(
    secret: &[u8],
    version: u32,
    session_id: &str,
    request_id: &str,
    command: &str,
    timestamp_ms: u64,
    payload_canonical: &str,
) -> String {
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key size");
    mac.update(version.to_string().as_bytes());
    mac.update(b"|");
    mac.update(session_id.as_bytes());
    mac.update(b"|");
    mac.update(request_id.as_bytes());
    mac.update(b"|");
    mac.update(command.as_bytes());
    mac.update(b"|");
    mac.update(timestamp_ms.to_string().as_bytes());
    mac.update(b"|");
    mac.update(payload_canonical.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// Constant-time verification of a session-bound IPC MAC.
pub fn verify_ipc_mac_v2(
    secret: &[u8],
    version: u32,
    session_id: &str,
    request_id: &str,
    command: &str,
    timestamp_ms: u64,
    payload_canonical: &str,
    provided_hex: &str,
) -> bool {
    let Ok(provided_bytes) = hex::decode(provided_hex.trim()) else {
        return false;
    };
    if provided_bytes.len() != 32 {
        return false;
    }
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key size");
    mac.update(version.to_string().as_bytes());
    mac.update(b"|");
    mac.update(session_id.as_bytes());
    mac.update(b"|");
    mac.update(request_id.as_bytes());
    mac.update(b"|");
    mac.update(command.as_bytes());
    mac.update(b"|");
    mac.update(timestamp_ms.to_string().as_bytes());
    mac.update(b"|");
    mac.update(payload_canonical.as_bytes());
    mac.verify_slice(&provided_bytes).is_ok()
}

/// Constant-time verification of a v1 IPC envelope MAC (kept for compatibility tests).
#[allow(dead_code)]
pub fn verify_ipc_mac(
    secret: &[u8],
    env: &IpcEnvelope,
    payload_canonical: &str,
) -> bool {
    let Some(provided_hex) = env.auth_mac.as_deref() else {
        return false;
    };
    let Ok(provided_bytes) = hex::decode(provided_hex.trim()) else {
        return false;
    };
    if provided_bytes.len() != 32 {
        return false;
    }
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC accepts any key size");
    mac.update(env.version.to_string().as_bytes());
    mac.update(b"|");
    mac.update(env.request_id.as_bytes());
    mac.update(b"|");
    mac.update(env.command.as_bytes());
    mac.update(b"|");
    mac.update(env.timestamp_ms.to_string().as_bytes());
    mac.update(b"|");
    mac.update(payload_canonical.as_bytes());
    mac.verify_slice(&provided_bytes).is_ok()
}

/// Validates a complete compound batch BEFORE step 1 runs (strict allow-list, no partial dispatch).
pub fn validate_action_batch(steps: &[Value]) -> Result<(), String> {
    if steps.is_empty() {
        return Err("Action batch is empty.".to_string());
    }
    if steps.len() > 64 {
        return Err("Action batch exceeds 64-step limit.".to_string());
    }
    for (idx, step) in steps.iter().enumerate() {
        let obj = step
            .as_object()
            .ok_or_else(|| format!("Batch step #{} must be an object.", idx + 1))?;
        let action = obj
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        if action.is_empty() {
            return Err(format!("Batch step #{} missing action.", idx + 1));
        }
        if !ALLOWED_BATCH_ACTIONS.contains(&action.as_str()) {
            return Err(format!(
                "Batch step #{} action '{}' is not permitted by native allow-list.",
                idx + 1,
                action
            ));
        }
        if action == "hotkey" {
            if let Some(keys) = obj.get("keys").and_then(Value::as_array) {
                let raw_keys: Vec<String> = keys
                    .iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.to_string())
                    .collect();
                let combo = normalize_hotkey_combo(&raw_keys);
                if BLOCKED_KEY_COMBOS.contains(&combo.as_str()) {
                    return Err(format!(
                        "Batch step #{} hotkey '{}' is blocked by safety policy.",
                        idx + 1,
                        combo
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Generates a random 256-bit session secret for IPC authentication.
pub fn generate_session_secret() -> [u8; 32] {
    let mut buf = [0u8; 32];
    getrandom::fill(&mut buf).expect("OS CSPRNG unavailable");
    buf
}

#[cfg(windows)]
struct OwnedWinHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl Drop for OwnedWinHandle {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// Creates a local-only Windows named pipe enforcing `WINDOWS_PIPE_SDDL_OWNER_ONLY`,
/// `FILE_FLAG_FIRST_PIPE_INSTANCE`, non-inheritable handle, and `PIPE_REJECT_REMOTE_CLIENTS`.
#[cfg(windows)]
pub fn create_owner_only_named_pipe(
    pipe_name: &str,
) -> Result<windows_sys::Win32::Foundation::HANDLE, String> {
    use windows_sys::Win32::Foundation::{LocalFree, FALSE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    if !validate_local_pipe_name(pipe_name) {
        return Err("Refusing to create invalid or non-local named pipe.".to_string());
    }

    let sddl_wide = to_wide_null(WINDOWS_PIPE_SDDL_OWNER_ONLY);
    let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 || sd.is_null() {
        return Err("Failed to construct owner-only security descriptor for named pipe.".to_string());
    }

    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd,
        bInheritHandle: FALSE,
    };
    let pipe_wide = to_wide_null(pipe_name);
    let handle = unsafe {
        CreateNamedPipeW(
            pipe_wide.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65_536,
            65_536,
            5_000,
            &sa,
        )
    };

    unsafe {
        LocalFree(sd as _);
    }

    if handle == INVALID_HANDLE_VALUE || handle.is_null() {
        return Err("CreateNamedPipeW failed with owner-only DACL.".to_string());
    }
    Ok(handle)
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn create_owner_only_named_pipe(_pipe_name: &str) -> Result<isize, String> {
    Err("Windows named-pipe creation is only available on Windows 10/11.".to_string())
}

#[cfg(windows)]
fn get_token_user_sid(
    token: windows_sys::Win32::Foundation::HANDLE,
) -> Result<Vec<u8>, String> {
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_USER};

    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 || needed > 65_536 {
        return Err("Failed to query TokenUser size.".to_string());
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            buf.as_mut_ptr() as _,
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return Err("GetTokenInformation(TokenUser) failed.".to_string());
    }
    let user_ptr = buf.as_ptr() as *const TOKEN_USER;
    let sid_ptr = unsafe { (*user_ptr).User.Sid };
    if sid_ptr.is_null() {
        return Err("TokenUser SID was null.".to_string());
    }
    // Keep the backing buffer alive and return exact offset info by validating via EqualSid helper
    Ok(buf)
}

/// Verifies a connected Windows named-pipe client process matches the current process User SID.
/// Never fakes success: rejects mismatched SIDs, inaccessible tokens, or zero PIDs.
#[cfg(windows)]
pub fn verify_windows_pipe_peer(pipe_handle: isize) -> Result<u32, String> {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Security::{EqualSid, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pipe_handle == 0 || pipe_handle == -1 {
        return Err("Invalid pipe handle.".to_string());
    }
    let mut client_pid: u32 = 0;
    let got_pid = unsafe { GetNamedPipeClientProcessId(pipe_handle as HANDLE, &mut client_pid) };
    if got_pid == 0 || client_pid == 0 {
        return Err("GetNamedPipeClientProcessId failed to identify peer.".to_string());
    }

    let client_proc = OwnedWinHandle(unsafe {
        OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, client_pid)
    });
    if client_proc.0.is_null() {
        return Err("Unable to open peer process for SID verification.".to_string());
    }

    let mut client_token_raw: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(client_proc.0, TOKEN_QUERY, &mut client_token_raw) } == 0 {
        return Err("Unable to open peer process token.".to_string());
    }
    let client_token = OwnedWinHandle(client_token_raw);

    let mut self_token_raw: HANDLE = std::ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut self_token_raw) } == 0 {
        return Err("Unable to open host process token.".to_string());
    }
    let self_token = OwnedWinHandle(self_token_raw);

    let client_buf = get_token_user_sid(client_token.0)?;
    let self_buf = get_token_user_sid(self_token.0)?;
    let client_sid = unsafe { (*(client_buf.as_ptr() as *const TOKEN_USER)).User.Sid };
    let self_sid = unsafe { (*(self_buf.as_ptr() as *const TOKEN_USER)).User.Sid };

    if unsafe { EqualSid(client_sid, self_sid) } == 0 {
        return Err("Named-pipe peer User SID does not match host owner SID.".to_string());
    }

    Ok(client_pid)
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn verify_windows_pipe_peer(_pipe_handle: isize) -> Result<u32, String> {
    Err("Windows named-pipe peer verification is only available on Windows.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_local_pipe_names_only() {
        assert!(validate_local_pipe_name(r"\\.\pipe\jarvis-hands-session_1"));
        assert!(!validate_local_pipe_name(r"\\otherhost\pipe\jarvis-hands-1"));
        assert!(!validate_local_pipe_name(r"\\.\pipe\other-app"));
        assert!(!validate_local_pipe_name(r"\\.\pipe\jarvis-hands-..\evil"));
        assert!(!validate_local_pipe_name(r"\\.\pipe\jarvis-hands-bad name"));
    }

    #[test]
    fn rejects_oversized_and_disallowed_messages() {
        let big = vec![b'a'; MAX_IPC_MESSAGE_BYTES + 1];
        assert!(validate_raw_ipc_message(&big).is_err());

        let bad_cmd = serde_json::json!({
            "version": IPC_PROTOCOL_VERSION,
            "requestId": "req-1",
            "command": "run_shell",
            "timestampMs": 100
        });
        assert!(validate_raw_ipc_message(bad_cmd.to_string().as_bytes()).is_err());
    }

    #[test]
    fn verifies_hmac_v2_and_blocks_tampering_and_replay() {
        let now = 1_700_000_000_000u64;
        let (mut session, secret_hex) = IpcSessionAuth::establish(now);
        let secret = hex::decode(secret_hex).unwrap();
        let mac = compute_ipc_mac_v2(
            &secret,
            IPC_PROTOCOL_VERSION,
            &session.session_id,
            "req-42",
            "execute",
            now,
            "{}",
        );
        assert!(verify_ipc_mac_v2(
            session.secret(),
            IPC_PROTOCOL_VERSION,
            &session.session_id,
            "req-42",
            "execute",
            now,
            "{}",
            &mac
        ));
        assert!(!verify_ipc_mac_v2(
            session.secret(),
            IPC_PROTOCOL_VERSION,
            &session.session_id,
            "req-42",
            "execute",
            now,
            "{\"tampered\":true}",
            &mac
        ));

        let mut replay = ReplayGuard::default();
        assert!(replay.check_and_record("req-42", now, now).is_ok());
        assert!(replay.check_and_record("req-42", now, now).is_err());
        assert!(replay
            .check_and_record("req-stale", now - IPC_REPLAY_WINDOW_MS - 1, now)
            .is_err());
        assert!(replay
            .check_and_record("req-future", now + IPC_FUTURE_SKEW_MS + 100, now)
            .is_err());

        session.clear();
        assert!(!session.is_valid_at("sess", now));
        assert_eq!(session.secret(), &[0u8; 32]);
    }

    #[test]
    fn enforces_strict_batch_allowlist_and_hotkey_aliases() {
        assert!(validate_action_batch(&[serde_json::json!({ "action": "spawn_process" })]).is_err());
        assert!(validate_action_batch(&[serde_json::json!({ "action": "registry_write" })]).is_err());
        assert!(validate_action_batch(&[
            serde_json::json!({ "action": "hotkey", "keys": ["control", "alt", "delete"] })
        ])
        .is_err());
        assert!(validate_action_batch(&[
            serde_json::json!({ "action": "hotkey", "keys": ["meta", "l"] })
        ])
        .is_err());
        assert!(validate_action_batch(&[serde_json::json!({ "action": "wait", "waitMs": 5 })]).is_ok());
    }

    #[test]
    fn redacts_sensitive_windows_and_secrets() {
        let (title, sensitive) = sanitize_window_title("1Password - Vault");
        assert!(sensitive);
        assert_eq!(title, "[SENSITIVE_WINDOW]");
        assert_eq!(redact_sensitive_text("sessionKey=abc"), "[REDACTED_SENSITIVE]");
    }
}
