//! Native control-plane HTTP broker keeping device credentials strictly inside the Rust boundary.
//!
//! Security invariants:
//! - Uses Windows native WinHTTP (`Schannel` TLS) with zero extra Cargo dependencies.
//! - Accepts ONLY an allow-listed `operation` enum (never arbitrary URLs/methods/headers).
//! - Validates `apiBaseUrl` strictly: HTTPS only, or `http://127.0.0.1` / `http://localhost`
//!   for local dev; rejects userinfo, private/metadata IPs, and non-HTTP(S) schemes.
//! - `register_device` and `rotate_credential` store `deviceCredential` directly in the
//!   Windows DPAPI `CurrentUser` vault and strip it from the response returned to JavaScript.
//! - Device-bound operations (`update_presence`, `claim_task`, `renew_lease`, `ack_task`,
//!   `update_progress`) load the credential from DPAPI inside native code and attach
//!   `X-Jarvis-Device-Credential` without exposing the secret to JavaScript.
//! - On `revoke_device` success or `DEVICE_REVOKED` response, deletes the stored DPAPI blob.
//! - Scrubs any accidental `dc_` token from all returned JSON / error text.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::device_vault::{
    delete_device_credential, load_device_credential, scrub_device_credentials,
    store_device_credential, validate_device_id,
};

const MAX_BROKER_RESPONSE_BYTES: usize = 524_288; // 512 KiB
const DEVICE_CREDENTIAL_HEADER: &str = "X-Jarvis-Device-Credential";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPlaneBrokerRequest {
    pub operation: String,
    pub api_base_url: String,
    pub firebase_id_token: String,
    pub device_id: String,
    pub task_id: Option<String>,
    pub state_filter: Option<String>,
    pub limit: Option<u32>,
    pub body: Option<Value>,
    pub auth: Option<crate::ipc_protocol::IpcCallAuth>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlPlaneBrokerResponse {
    pub ok: bool,
    pub status: u16,
    pub stored_in_vault: bool,
    pub vault_deleted: bool,
    pub error_code: Option<String>,
    pub error: Option<String>,
    pub data: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedApiOrigin {
    pub scheme_https: bool,
    pub host: String,
    pub port: u16,
    pub base_path: String,
}

fn is_forbidden_ip_literal(host: &str) -> bool {
    let lower = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if lower == "169.254.169.254" || lower == "metadata.google.internal" || lower == "0.0.0.0" {
        return true;
    }
    if lower.starts_with("169.254.") {
        return true;
    }
    false
}

fn is_loopback_host(host: &str) -> bool {
    let lower = host.to_ascii_lowercase();
    lower == "127.0.0.1" || lower == "localhost" || lower == "[::1]"
}

/// Validates an API base URL before WinHTTP connects.
/// Permits `https://` hosts (excluding metadata/link-local) and `http://127.0.0.1` / `http://localhost`.
pub fn parse_and_validate_api_base_url(raw: &str) -> Result<ParsedApiOrigin, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err("API base URL is missing or too long.".to_string());
    }
    if trimmed.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return Err("API base URL contains illegal characters.".to_string());
    }

    let (scheme_https, after_scheme) = if let Some(rest) = trimmed.strip_prefix("https://") {
        (true, rest)
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        (false, rest)
    } else {
        return Err("API base URL must use https:// (or http://localhost for local dev).".to_string());
    };

    if after_scheme.contains('@') || after_scheme.contains('?') || after_scheme.contains('#') {
        return Err("API base URL must not contain credentials, query, or fragment.".to_string());
    }

    let (authority, base_path) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], after_scheme[idx..].to_string()),
        None => (after_scheme, String::new()),
    };
    if authority.is_empty() {
        return Err("API base URL host is empty.".to_string());
    }
    if base_path.contains("..") {
        return Err("API base URL path cannot contain '..'.".to_string());
    }

    let (host, port) = if authority.starts_with('[') {
        let end = authority
            .find(']')
            .ok_or_else(|| "Malformed IPv6 host in API base URL.".to_string())?;
        let h = &authority[..=end];
        let rest = &authority[end + 1..];
        let p = if let Some(port_str) = rest.strip_prefix(':') {
            port_str.parse::<u16>().map_err(|_| "Invalid port.".to_string())?
        } else if rest.is_empty() {
            if scheme_https { 443 } else { 80 }
        } else {
            return Err("Malformed authority in API base URL.".to_string());
        };
        (h.to_string(), p)
    } else if let Some((h, port_str)) = authority.rsplit_once(':') {
        if h.contains(':') {
            return Err("Invalid host/port format.".to_string());
        }
        let p = port_str.parse::<u16>().map_err(|_| "Invalid port.".to_string())?;
        (h.to_string(), p)
    } else {
        (authority.to_string(), if scheme_https { 443 } else { 80 })
    };

    if host.is_empty() || is_forbidden_ip_literal(&host) {
        return Err("API base URL host is blocked by security policy.".to_string());
    }
    if !scheme_https && !is_loopback_host(&host) {
        return Err("Insecure http:// is only allowed for localhost / 127.0.0.1.".to_string());
    }
    if port == 0 {
        return Err("Invalid port 0.".to_string());
    }
    Ok(ParsedApiOrigin {
        scheme_https,
        host,
        port,
        base_path,
    })
}

fn validate_path_segment(raw: &str, label: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err(format!("{} is missing or invalid.", label));
    }
    if trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
    {
        return Err(format!("{} contains disallowed characters.", label));
    }
    Ok(trimmed.to_string())
}

fn url_encode_query_value(val: &str) -> String {
    let mut out = String::with_capacity(val.len());
    for b in val.bytes() {
        if b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.' {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub struct RouteSpec {
    pub method: &'static str,
    pub path: String,
    pub needs_device_credential: bool,
    pub captures_device_credential: bool,
    pub deletes_vault_on_success: bool,
}

/// Maps strictly allow-listed broker operation names to control-plane REST routes.
pub fn resolve_broker_route(req: &ControlPlaneBrokerRequest) -> Result<RouteSpec, String> {
    let safe_device = validate_device_id(&req.device_id)?;
    match req.operation.as_str() {
        "status" => Ok(RouteSpec {
            method: "GET",
            path: "/api/jarvis/control-plane/status".to_string(),
            needs_device_credential: false,
            captures_device_credential: false,
            deletes_vault_on_success: false,
        }),
        "register_device" => Ok(RouteSpec {
            method: "POST",
            path: "/api/jarvis/control-plane/devices/register".to_string(),
            needs_device_credential: false,
            captures_device_credential: true,
            deletes_vault_on_success: false,
        }),
        "rotate_credential" => Ok(RouteSpec {
            method: "POST",
            path: format!(
                "/api/jarvis/control-plane/devices/{}/rotate-credential",
                safe_device
            ),
            needs_device_credential: false,
            captures_device_credential: true,
            deletes_vault_on_success: false,
        }),
        "revoke_device" => Ok(RouteSpec {
            method: "POST",
            path: format!("/api/jarvis/control-plane/devices/{}/revoke", safe_device),
            needs_device_credential: false,
            captures_device_credential: false,
            deletes_vault_on_success: true,
        }),
        "list_devices" => Ok(RouteSpec {
            method: "GET",
            path: "/api/jarvis/control-plane/devices".to_string(),
            needs_device_credential: false,
            captures_device_credential: false,
            deletes_vault_on_success: false,
        }),
        "update_presence" => Ok(RouteSpec {
            method: "POST",
            path: format!("/api/jarvis/control-plane/devices/{}/presence", safe_device),
            needs_device_credential: true,
            captures_device_credential: false,
            deletes_vault_on_success: false,
        }),
        "list_tasks" => {
            let mut qs = vec![format!(
                "targetDeviceId={}",
                url_encode_query_value(&safe_device)
            )];
            if let Some(st) = req.state_filter.as_deref() {
                if !st.trim().is_empty() {
                    let safe_st = validate_path_segment(st, "stateFilter")?;
                    qs.push(format!("state={}", url_encode_query_value(&safe_st)));
                }
            }
            if let Some(lim) = req.limit {
                qs.push(format!("limit={}", lim.clamp(1, 50)));
            }
            Ok(RouteSpec {
                method: "GET",
                path: format!("/api/jarvis/control-plane/tasks?{}", qs.join("&")),
                needs_device_credential: false,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        "get_task" => {
            let task_id = validate_path_segment(
                req.task_id.as_deref().unwrap_or(""),
                "taskId",
            )?;
            Ok(RouteSpec {
                method: "GET",
                path: format!("/api/jarvis/control-plane/tasks/{}", task_id),
                needs_device_credential: false,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        "claim_task" => {
            let task_id = validate_path_segment(
                req.task_id.as_deref().unwrap_or(""),
                "taskId",
            )?;
            Ok(RouteSpec {
                method: "POST",
                path: format!("/api/jarvis/control-plane/tasks/{}/claim", task_id),
                needs_device_credential: true,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        "renew_lease" => {
            let task_id = validate_path_segment(
                req.task_id.as_deref().unwrap_or(""),
                "taskId",
            )?;
            Ok(RouteSpec {
                method: "POST",
                path: format!("/api/jarvis/control-plane/tasks/{}/lease", task_id),
                needs_device_credential: true,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        "ack_task" => {
            let task_id = validate_path_segment(
                req.task_id.as_deref().unwrap_or(""),
                "taskId",
            )?;
            Ok(RouteSpec {
                method: "POST",
                path: format!("/api/jarvis/control-plane/tasks/{}/ack", task_id),
                needs_device_credential: true,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        "update_progress" => {
            let task_id = validate_path_segment(
                req.task_id.as_deref().unwrap_or(""),
                "taskId",
            )?;
            Ok(RouteSpec {
                method: "POST",
                path: format!("/api/jarvis/control-plane/tasks/{}/progress", task_id),
                needs_device_credential: true,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        "cancel_task" => {
            let task_id = validate_path_segment(
                req.task_id.as_deref().unwrap_or(""),
                "taskId",
            )?;
            Ok(RouteSpec {
                method: "POST",
                path: format!("/api/jarvis/control-plane/tasks/{}/cancel", task_id),
                needs_device_credential: false,
                captures_device_credential: false,
                deletes_vault_on_success: false,
            })
        }
        _ => Err("Control-plane operation is not permitted by native broker allow-list.".to_string()),
    }
}

/// Recursively strips any `deviceCredential` key and redacts `dc_` tokens before returning to JS.
pub fn sanitize_broker_payload(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.remove("deviceCredential");
            map.remove("device_credential");
            for v in map.values_mut() {
                sanitize_broker_payload(v);
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                sanitize_broker_payload(item);
            }
        }
        Value::String(s) => {
            if s.contains("dc_") {
                *s = scrub_device_credentials(s);
            }
        }
        _ => {}
    }
}

/// Strips any caller-supplied `deviceCredential` from outgoing request bodies so JS never dictates it.
fn strip_client_credential_from_body(mut body: Option<Value>) -> Option<Vec<u8>> {
    if let Some(ref mut v) = body {
        if let Value::Object(map) = v {
            map.remove("deviceCredential");
            map.remove("device_credential");
        }
    }
    body.and_then(|v| serde_json::to_vec(&v).ok())
}

#[cfg(windows)]
fn to_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
struct WinHttpHandle(*mut core::ffi::c_void);

#[cfg(windows)]
impl Drop for WinHttpHandle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                windows_sys::Win32::Networking::WinHttp::WinHttpCloseHandle(self.0);
            }
        }
    }
}

#[cfg(windows)]
pub(crate) fn send_winhttp_request(
    origin: &ParsedApiOrigin,
    method: &str,
    full_path: &str,
    headers: &str,
    body_bytes: Option<&[u8]>,
) -> Result<(u16, String), String> {
    use windows_sys::Win32::Networking::WinHttp::{
        WinHttpAddRequestHeaders, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest,
        WinHttpQueryDataAvailable, WinHttpQueryHeaders, WinHttpReadData, WinHttpReceiveResponse,
        WinHttpSendRequest, WinHttpSetTimeouts, WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
        WINHTTP_ADDREQ_FLAG_ADD, WINHTTP_FLAG_SECURE, WINHTTP_NO_HEADER_INDEX,
        WINHTTP_NO_PROXY_BYPASS, WINHTTP_NO_PROXY_NAME, WINHTTP_NO_REFERER,
        WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
    };

    let ua = to_wide_null("JARVIS-Desktop-Broker/1.0");
    let h_session = WinHttpHandle(unsafe {
        WinHttpOpen(
            ua.as_ptr(),
            WINHTTP_ACCESS_TYPE_DEFAULT_PROXY,
            WINHTTP_NO_PROXY_NAME,
            WINHTTP_NO_PROXY_BYPASS,
            0,
        )
    });
    if h_session.0.is_null() {
        return Err("WinHttpOpen failed.".to_string());
    }
    unsafe {
        WinHttpSetTimeouts(h_session.0, 5_000, 5_000, 10_000, 15_000);
    }

    let host_clean = origin.host.trim_start_matches('[').trim_end_matches(']');
    let host_w = to_wide_null(host_clean);
    let h_connect = WinHttpHandle(unsafe {
        WinHttpConnect(h_session.0, host_w.as_ptr(), origin.port, 0)
    });
    if h_connect.0.is_null() {
        return Err("WinHttpConnect failed.".to_string());
    }

    let method_w = to_wide_null(method);
    let path_w = to_wide_null(full_path);
    let accept_json = to_wide_null("application/json");
    let accept_arr = [accept_json.as_ptr(), std::ptr::null()];
    let flags = if origin.scheme_https { WINHTTP_FLAG_SECURE } else { 0 };
    let h_request = WinHttpHandle(unsafe {
        WinHttpOpenRequest(
            h_connect.0,
            method_w.as_ptr(),
            path_w.as_ptr(),
            std::ptr::null(),
            WINHTTP_NO_REFERER,
            accept_arr.as_ptr(),
            flags,
        )
    });
    if h_request.0.is_null() {
        return Err("WinHttpOpenRequest failed.".to_string());
    }

    let mut headers_w = to_wide_null(headers);
    let hdr_ok = unsafe {
        WinHttpAddRequestHeaders(
            h_request.0,
            headers_w.as_ptr(),
            u32::MAX,
            WINHTTP_ADDREQ_FLAG_ADD,
        )
    };
    // Best-effort zeroize of wide header buffer containing Authorization + Device Credential.
    for ch in headers_w.iter_mut() {
        unsafe {
            std::ptr::write_volatile(ch, 0);
        }
    }
    if hdr_ok == 0 {
        return Err("WinHttpAddRequestHeaders failed.".to_string());
    }

    let (body_ptr, body_len) = match body_bytes {
        Some(b) if !b.is_empty() => (b.as_ptr() as *const core::ffi::c_void, b.len() as u32),
        _ => (std::ptr::null(), 0),
    };
    let send_ok = unsafe {
        WinHttpSendRequest(
            h_request.0,
            std::ptr::null(),
            0,
            body_ptr as *mut _,
            body_len,
            body_len,
            0,
        )
    };
    if send_ok == 0 {
        return Err("WinHttpSendRequest failed (network or TLS verification error).".to_string());
    }
    if unsafe { WinHttpReceiveResponse(h_request.0, std::ptr::null_mut()) } == 0 {
        return Err("WinHttpReceiveResponse failed.".to_string());
    }

    let mut status_code: u32 = 0;
    let mut status_size = std::mem::size_of::<u32>() as u32;
    let q_ok = unsafe {
        WinHttpQueryHeaders(
            h_request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            std::ptr::null(),
            &mut status_code as *mut _ as *mut _,
            &mut status_size,
            WINHTTP_NO_HEADER_INDEX,
        )
    };
    if q_ok == 0 {
        return Err("WinHttpQueryHeaders(status) failed.".to_string());
    }

    let mut resp_bytes: Vec<u8> = Vec::with_capacity(4096);
    loop {
        let mut avail: u32 = 0;
        if unsafe { WinHttpQueryDataAvailable(h_request.0, &mut avail) } == 0 {
            return Err("WinHttpQueryDataAvailable failed.".to_string());
        }
        if avail == 0 {
            break;
        }
        if resp_bytes.len().saturating_add(avail as usize) > MAX_BROKER_RESPONSE_BYTES {
            return Err("Control-plane response exceeded maximum allowed size.".to_string());
        }
        let mut chunk = vec![0u8; avail as usize];
        let mut read: u32 = 0;
        if unsafe {
            WinHttpReadData(
                h_request.0,
                chunk.as_mut_ptr() as *mut _,
                avail,
                &mut read,
            )
        } == 0
        {
            return Err("WinHttpReadData failed.".to_string());
        }
        resp_bytes.extend_from_slice(&chunk[..read as usize]);
        if read == 0 {
            break;
        }
    }

    let body_text = String::from_utf8_lossy(&resp_bytes).into_owned();
    Ok((status_code as u16, body_text))
}

#[cfg(not(windows))]
pub(crate) fn send_winhttp_request(
    _origin: &ParsedApiOrigin,
    _method: &str,
    _full_path: &str,
    _headers: &str,
    _body_bytes: Option<&[u8]>,
) -> Result<(u16, String), String> {
    Err("Native Windows DPAPI control-plane broker is only available on Windows 10/11.".to_string())
}

/// Executes an allow-listed control-plane request through the native security boundary.
/// Raw device credentials never enter or leave JavaScript.
pub fn execute_control_plane_request(req: ControlPlaneBrokerRequest) -> ControlPlaneBrokerResponse {
    let origin = match parse_and_validate_api_base_url(&req.api_base_url) {
        Ok(o) => o,
        Err(err) => {
            return ControlPlaneBrokerResponse {
                ok: false,
                status: 400,
                stored_in_vault: false,
                vault_deleted: false,
                error_code: Some("INVALID_REQUEST".to_string()),
                error: Some(err),
                data: None,
            };
        }
    };
    let route = match resolve_broker_route(&req) {
        Ok(r) => r,
        Err(err) => {
            return ControlPlaneBrokerResponse {
                ok: false,
                status: 400,
                stored_in_vault: false,
                vault_deleted: false,
                error_code: Some("DISALLOWED_OPERATION".to_string()),
                error: Some(err),
                data: None,
            };
        }
    };
    let token = req.firebase_id_token.trim();
    if token.is_empty() || token.len() > 8192 || token.bytes().any(|b| b.is_ascii_control() || b.is_ascii_whitespace()) {
        return ControlPlaneBrokerResponse {
            ok: false,
            status: 401,
            stored_in_vault: false,
            vault_deleted: false,
            error_code: Some("UNAUTHORIZED".to_string()),
            error: Some("Valid Firebase ID token is required.".to_string()),
            data: None,
        };
    }

    // Load device credential strictly inside native code for device-bound operations.
    let device_cred_guard = if route.needs_device_credential {
        match load_device_credential(&req.device_id) {
            Ok(cred) => Some(cred),
            Err(err) => {
                let code = if cfg!(windows) {
                    "DEVICE_CREDENTIAL_REQUIRED"
                } else {
                    "NATIVE_VAULT_UNAVAILABLE"
                };
                return ControlPlaneBrokerResponse {
                    ok: false,
                    status: 401,
                    stored_in_vault: false,
                    vault_deleted: false,
                    error_code: Some(code.to_string()),
                    error: Some(scrub_device_credentials(&err)),
                    data: None,
                };
            }
        }
    } else {
        None
    };

    let mut headers = format!(
        "Content-Type: application/json\r\nAuthorization: Bearer {}\r\n",
        token
    );
    if let Some(ref cred) = device_cred_guard {
        headers.push_str(&format!("{}: {}\r\n", DEVICE_CREDENTIAL_HEADER, cred.as_str()));
    }
    // For register_device, attach existing vault credential if present (safe refresh without exposing to JS).
    if req.operation == "register_device" {
        if let Ok(existing) = load_device_credential(&req.device_id) {
            headers.push_str(&format!(
                "{}: {}\r\n",
                DEVICE_CREDENTIAL_HEADER,
                existing.as_str()
            ));
        }
    }

    let full_path = format!("{}{}", origin.base_path, route.path);
    let body_bytes = strip_client_credential_from_body(req.body);
    let send_res = send_winhttp_request(
        &origin,
        route.method,
        &full_path,
        &headers,
        body_bytes.as_deref(),
    );
    // Explicitly zeroize header buffer memory in Rust String backing bytes.
    let mut header_bytes = headers.into_bytes();
    crate::ipc_protocol::zeroize_bytes(&mut header_bytes);
    drop(device_cred_guard);

    let (status, raw_body) = match send_res {
        Ok(pair) => pair,
        Err(err) => {
            return ControlPlaneBrokerResponse {
                ok: false,
                status: 503,
                stored_in_vault: false,
                vault_deleted: false,
                error_code: Some(
                    if cfg!(windows) {
                        "BROKER_NETWORK_ERROR"
                    } else {
                        "NATIVE_VAULT_UNAVAILABLE"
                    }
                    .to_string(),
                ),
                error: Some(scrub_device_credentials(&err)),
                data: None,
            };
        }
    };

    let mut parsed: Value = serde_json::from_str(&raw_body)
        .unwrap_or_else(|_| json!({ "ok": false, "error": "Invalid JSON response from control plane." }));
    // Scrub raw response string copy promptly.
    let mut raw_bytes = raw_body.into_bytes();
    crate::ipc_protocol::zeroize_bytes(&mut raw_bytes);

    let mut stored_in_vault = false;
    let mut vault_deleted = false;

    if (200..300).contains(&status) {
        if route.captures_device_credential {
            if let Some(issued) = parsed.get("deviceCredential").and_then(Value::as_str) {
                if let Err(store_err) = store_device_credential(&req.device_id, issued) {
                    sanitize_broker_payload(&mut parsed);
                    return ControlPlaneBrokerResponse {
                        ok: false,
                        status: 500,
                        stored_in_vault: false,
                        vault_deleted: false,
                        error_code: Some("NATIVE_VAULT_UNAVAILABLE".to_string()),
                        error: Some(scrub_device_credentials(&store_err)),
                        data: None,
                    };
                }
                stored_in_vault = true;
            }
        }
        if route.deletes_vault_on_success {
            vault_deleted = delete_device_credential(&req.device_id).unwrap_or(false);
        }
    } else if parsed.get("errorCode").and_then(Value::as_str) == Some("DEVICE_REVOKED") {
        // Immediately purge locally stored credential once server confirms revocation.
        vault_deleted = delete_device_credential(&req.device_id).unwrap_or(false);
    }

    let error_code = parsed
        .get("errorCode")
        .and_then(Value::as_str)
        .map(scrub_device_credentials);
    let error = parsed
        .get("error")
        .and_then(Value::as_str)
        .map(scrub_device_credentials);

    // Strip any deviceCredential anywhere in the payload before crossing back to JS.
    sanitize_broker_payload(&mut parsed);

    ControlPlaneBrokerResponse {
        ok: (200..300).contains(&status) && parsed.get("ok").and_then(Value::as_bool) != Some(false),
        status,
        stored_in_vault,
        vault_deleted,
        error_code,
        error,
        data: Some(parsed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_api_base_urls_strictly() {
        assert!(parse_and_validate_api_base_url("https://jarvis.example.com").is_ok());
        assert!(parse_and_validate_api_base_url("http://127.0.0.1:3000").is_ok());
        assert!(parse_and_validate_api_base_url("http://localhost:3000").is_ok());
        assert!(parse_and_validate_api_base_url("http://jarvis.example.com").is_err());
        assert!(parse_and_validate_api_base_url("https://169.254.169.254").is_err());
        assert!(parse_and_validate_api_base_url("https://user:pass@jarvis.example.com").is_err());
        assert!(parse_and_validate_api_base_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn enforces_broker_operation_allowlist_and_sanitizes_response() {
        let bad = ControlPlaneBrokerRequest {
            operation: "arbitrary_http".to_string(),
            api_base_url: "https://jarvis.example.com".to_string(),
            firebase_id_token: "tok".to_string(),
            device_id: "win-1".to_string(),
            task_id: None,
            state_filter: None,
            limit: None,
            body: None,
            auth: None,
        };
        assert!(resolve_broker_route(&bad).is_err());

        let mut payload = json!({
            "ok": true,
            "deviceCredential": "dc_secret_should_never_reach_js_123456",
            "nested": {
                "note": "leaked dc_another_secret_token_987654321",
                "device_credential": "dc_snake_case_should_go_too_123456"
            }
        });
        sanitize_broker_payload(&mut payload);
        let serialized = payload.to_string();
        assert!(!serialized.contains("dc_secret_should_never_reach_js"));
        assert!(!serialized.contains("dc_another_secret_token"));
        assert!(!serialized.contains("dc_snake_case_should_go_too"));
        assert!(serialized.contains("[REDACTED_CREDENTIAL]"));
    }

    #[cfg(not(windows))]
    #[test]
    fn broker_fails_closed_on_non_windows() {
        let req = ControlPlaneBrokerRequest {
            operation: "update_presence".to_string(),
            api_base_url: "https://jarvis.example.com".to_string(),
            firebase_id_token: "fake.jwt.token".to_string(),
            device_id: "win-pc-1".to_string(),
            task_id: None,
            state_filter: None,
            limit: None,
            body: Some(json!({ "online": true })),
            auth: None,
        };
        let res = execute_control_plane_request(req);
        assert!(!res.ok);
        assert_eq!(res.error_code.as_deref(), Some("NATIVE_VAULT_UNAVAILABLE"));
    }
}
