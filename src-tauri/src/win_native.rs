use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use crate::ipc_protocol::{sanitize_window_title, JARVIS_SYNTHETIC_MAGIC};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeWindowInfo {
    pub title: String,
    pub process_id: u32,
    pub hwnd: u64,
    pub sensitive_window: bool,
    pub platform: String,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeDispatchResult {
    pub ok: bool,
    pub backend: String,
    pub summary: Option<String>,
    pub error: Option<String>,
    pub synthetic_tag: usize,
    pub cancelled: bool,
    pub duration_ms: u64,
}

/// Checks active window metadata without taking screenshots.
/// On non-Windows hosts this fails honestly without faking window info.
#[cfg(windows)]
pub fn get_active_window_info() -> Result<NativeWindowInfo, String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId,
    };

    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.is_null() {
            return Err("No active foreground window.".to_string());
        }
        let len = GetWindowTextLengthW(hwnd);
        let mut buf: Vec<u16> = vec![0; (len.max(0) as usize) + 1];
        let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        let raw_title = String::from_utf16_lossy(&buf[..copied.max(0) as usize]);
        let (title, sensitive_window) = sanitize_window_title(&raw_title);
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        Ok(NativeWindowInfo {
            title,
            process_id: pid,
            hwnd: hwnd as usize as u64,
            sensitive_window,
            platform: "win32".to_string(),
            backend: "win32_native".to_string(),
        })
    }
}

#[cfg(not(windows))]
pub fn get_active_window_info() -> Result<NativeWindowInfo, String> {
    let _ = sanitize_window_title("");
    Err("Native Win32 active window inspection is only available on Windows 10/11.".to_string())
}

/// Computes absolute virtual-desktop coordinates (`0..=65535`) for `SendInput`.
/// Supports multi-monitor and negative-origin secondary monitors.
pub fn normalize_virtual_screen_point(
    x: i32,
    y: i32,
    vx: i32,
    vy: i32,
    vw: i32,
    vh: i32,
) -> (i32, i32) {
    let max_x = vx.saturating_add(vw.max(1).saturating_sub(1));
    let max_y = vy.saturating_add(vh.max(1).saturating_sub(1));
    let clamped_x = x.clamp(vx, max_x) as i64 - vx as i64;
    let clamped_y = y.clamp(vy, max_y) as i64 - vy as i64;
    let denom_x = (vw.max(2) - 1) as i64;
    let denom_y = (vh.max(2) - 1) as i64;
    let nx = ((clamped_x * 65_535) / denom_x).clamp(0, 65_535) as i32;
    let ny = ((clamped_y * 65_535) / denom_y).clamp(0, 65_535) as i32;
    (nx, ny)
}

/// Dispatches a strictly allow-listed native `wait` action respecting atomic cancellation.
pub fn dispatch_native_wait(wait_ms: u64, cancel_flag: &AtomicBool) -> NativeDispatchResult {
    let start = Instant::now();
    let clamped = wait_ms.min(15_000);
    let deadline = start + Duration::from_millis(clamped);
    while Instant::now() < deadline {
        if cancel_flag.load(Ordering::SeqCst) {
            return NativeDispatchResult {
                ok: false,
                backend: "rust_native".to_string(),
                summary: None,
                error: Some("Wait cancelled.".to_string()),
                synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
                cancelled: true,
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(remaining.min(Duration::from_millis(15)));
    }
    NativeDispatchResult {
        ok: true,
        backend: "rust_native".to_string(),
        summary: Some(format!("Waited {} ms (native)", clamped)),
        error: None,
        synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
        cancelled: false,
        duration_ms: start.elapsed().as_millis() as u64,
    }
}

/// Dispatches native mouse movement/click on Windows using `SendInput` with
/// `MOUSEEVENTF_VIRTUALDESK` and `dwExtraInfo = JARVIS_SYNTHETIC_MAGIC`.
/// Fails closed if active window inspection fails or a sensitive window is focused.
#[cfg(windows)]
pub fn dispatch_native_click(
    x: i32,
    y: i32,
    double: bool,
    cancel_flag: &AtomicBool,
) -> NativeDispatchResult {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_LEFTDOWN,
        MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    };

    let start = Instant::now();
    if cancel_flag.load(Ordering::SeqCst) {
        return NativeDispatchResult {
            ok: false,
            backend: "win32_sendinput".to_string(),
            summary: None,
            error: Some("Click cancelled before dispatch.".to_string()),
            synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
            cancelled: true,
            duration_ms: 0,
        };
    }

    // Fail closed if foreground window cannot be inspected or is sensitive
    let win = match get_active_window_info() {
        Ok(info) => info,
        Err(err) => {
            return NativeDispatchResult {
                ok: false,
                backend: "win32_sendinput".to_string(),
                summary: None,
                error: Some(format!(
                    "Foreground window verification failed (fail-closed): {}",
                    err
                )),
                synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
                cancelled: false,
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }
    };
    if win.sensitive_window {
        return NativeDispatchResult {
            ok: false,
            backend: "win32_sendinput".to_string(),
            summary: None,
            error: Some(
                "Sensitive window active — explicit approval required before click.".to_string(),
            ),
            synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
            cancelled: false,
            duration_ms: start.elapsed().as_millis() as u64,
        };
    }

    unsafe {
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        let (vx, vy, eff_w, eff_h) = if vw > 0 && vh > 0 {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                vw,
                vh,
            )
        } else {
            (
                0,
                0,
                GetSystemMetrics(SM_CXSCREEN).max(1),
                GetSystemMetrics(SM_CYSCREEN).max(1),
            )
        };
        let (nx, ny) = normalize_virtual_screen_point(x, y, vx, vy, eff_w, eff_h);
        let make = |flags: u32| INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: nx,
                    dy: ny,
                    mouseData: 0,
                    dwFlags: flags | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    dwExtraInfo: JARVIS_SYNTHETIC_MAGIC,
                },
            },
        };

        let first_click = [
            make(MOUSEEVENTF_MOVE),
            make(MOUSEEVENTF_LEFTDOWN),
            make(MOUSEEVENTF_LEFTUP),
        ];
        let sent_first = SendInput(
            first_click.len() as u32,
            first_click.as_ptr(),
            std::mem::size_of::<INPUT>() as i32,
        );
        if sent_first != first_click.len() as u32 {
            return NativeDispatchResult {
                ok: false,
                backend: "win32_sendinput".to_string(),
                summary: None,
                error: Some("SendInput returned fewer events than requested.".to_string()),
                synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
                cancelled: false,
                duration_ms: start.elapsed().as_millis() as u64,
            };
        }

        if double {
            if cancel_flag.load(Ordering::SeqCst) {
                return NativeDispatchResult {
                    ok: false,
                    backend: "win32_sendinput".to_string(),
                    summary: Some("Cancelled between double-click events.".to_string()),
                    error: Some("Double-click cancelled.".to_string()),
                    synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
                    cancelled: true,
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
            let second_click = [make(MOUSEEVENTF_LEFTDOWN), make(MOUSEEVENTF_LEFTUP)];
            let sent_second = SendInput(
                second_click.len() as u32,
                second_click.as_ptr(),
                std::mem::size_of::<INPUT>() as i32,
            );
            if sent_second != second_click.len() as u32 {
                return NativeDispatchResult {
                    ok: false,
                    backend: "win32_sendinput".to_string(),
                    summary: None,
                    error: Some("Second click SendInput returned fewer events than requested.".to_string()),
                    synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
                    cancelled: false,
                    duration_ms: start.elapsed().as_millis() as u64,
                };
            }
        }

        NativeDispatchResult {
            ok: true,
            backend: "win32_sendinput".to_string(),
            summary: Some(format!(
                "Native {} dispatched at ({}, {}) [pid={}]",
                if double { "double-click" } else { "click" },
                x,
                y,
                win.process_id
            )),
            error: None,
            synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
            cancelled: false,
            duration_ms: start.elapsed().as_millis() as u64,
        }
    }
}

#[cfg(not(windows))]
pub fn dispatch_native_click(
    _x: i32,
    _y: i32,
    _double: bool,
    cancel_flag: &AtomicBool,
) -> NativeDispatchResult {
    let cancelled = cancel_flag.load(Ordering::SeqCst);
    NativeDispatchResult {
        ok: false,
        backend: "unavailable_non_windows".to_string(),
        summary: None,
        error: Some(if cancelled {
            "Click cancelled before dispatch.".to_string()
        } else {
            "Native Win32 SendInput is only available on Windows 10/11.".to_string()
        }),
        synthetic_tag: JARVIS_SYNTHETIC_MAGIC,
        cancelled,
        duration_ms: 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_virtual_screen_coordinates_including_negative_origin() {
        let (nx, ny) = normalize_virtual_screen_point(-1920, 0, -1920, 0, 3840, 1080);
        assert_eq!((nx, ny), (0, 0));
        let (mx, my) = normalize_virtual_screen_point(1919, 1079, -1920, 0, 3840, 1080);
        assert_eq!((mx, my), (65_535, 65_535));
    }

    #[test]
    fn wait_honors_atomic_cancel() {
        let flag = AtomicBool::new(true);
        let res = dispatch_native_wait(500, &flag);
        assert!(!res.ok);
        assert!(res.cancelled);
        assert_eq!(res.synthetic_tag, JARVIS_SYNTHETIC_MAGIC);
    }
}
