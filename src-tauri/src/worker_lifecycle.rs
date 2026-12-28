use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Child;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_WORKER_RESTARTS: u32 = 3;
pub const SLEEP_DRIFT_THRESHOLD_MS: u64 = 15_000;
pub const HEARTBEAT_STALE_MS: u64 = 30_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerStatusSnapshot {
    pub state: String,
    pub pid: Option<u32>,
    pub pipe_name: String,
    pub restarts: u32,
    pub max_restarts: u32,
    pub restart_allowed: bool,
    pub next_backoff_ms: u64,
    pub last_heartbeat_ms: u64,
    pub heartbeat_age_ms: u64,
    pub heartbeat_stale: bool,
    pub sleep_resume_detected: bool,
    pub last_error: Option<String>,
    pub python_uia_fallback_ready: bool,
    pub offline_capable: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PythonRuntimeInfo {
    pub available: bool,
    /// One of `"bundled"`, `"system"`, or `"missing"`.
    pub source: String,
    pub executable: Option<String>,
    pub version: Option<String>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticCheckItem {
    pub id: String,
    pub label: String,
    /// One of `"ready"`, `"warning"`, or `"unavailable"`.
    pub status: String,
    pub detail: String,
    pub remediation: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemDiagnosticsSnapshot {
    pub platform: String,
    pub arch: String,
    pub app_version: String,
    pub is_windows: bool,
    pub webview2_available: bool,
    pub python: PythonRuntimeInfo,
    pub bridge_script_found: bool,
    pub bridge_script_path: Option<String>,
    pub native_vault_available: bool,
    pub worker: WorkerStatusSnapshot,
    pub checks: Vec<DiagnosticCheckItem>,
}

/// Resolves the bundled read-only `jarvis_hands_bridge.py` script path without accepting user input.
pub fn resolve_bridge_script_path(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(res) = resource_dir {
        candidates.push(res.join("scripts").join("jarvis_hands_bridge.py"));
        candidates.push(res.join("jarvis_hands_bridge.py"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("resources").join("jarvis_hands_bridge.py"));
            candidates.push(exe_dir.join("scripts").join("jarvis_hands_bridge.py"));
            candidates.push(exe_dir.join("jarvis_hands_bridge.py"));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Probes for an optional release-bundled Python runtime first, then system Python on Windows.
/// Never invokes a shell (`cmd.exe` / PowerShell) and uses `CREATE_NO_WINDOW` on Windows.
pub fn detect_python_runtime(resource_dir: Option<&Path>) -> PythonRuntimeInfo {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Command;

        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let mut bundled_candidates: Vec<PathBuf> = Vec::new();
        if let Some(res) = resource_dir {
            bundled_candidates.push(res.join("runtime").join("python").join("python.exe"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(exe_dir) = exe.parent() {
                bundled_candidates.push(exe_dir.join("runtime").join("python").join("python.exe"));
            }
        }

        for candidate in bundled_candidates {
            if candidate.is_file() {
                let version = Command::new(&candidate)
                    .arg("--version")
                    .creation_flags(CREATE_NO_WINDOW)
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| {
                        let out = if !o.stdout.is_empty() { o.stdout } else { o.stderr };
                        String::from_utf8_lossy(&out).trim().to_string()
                    })
                    .filter(|v| !v.is_empty());
                if version.is_some() {
                    return PythonRuntimeInfo {
                        available: true,
                        source: "bundled".to_string(),
                        executable: Some(candidate.to_string_lossy().to_string()),
                        version,
                        detail: "Using bundled Python runtime included with Jarvis.".to_string(),
                    };
                }
            }
        }

        let probes: [(&str, &[&str]); 3] = [
            ("py", &["-3", "--version"]),
            ("python", &["--version"]),
            ("python3", &["--version"]),
        ];
        for (bin, args) in probes {
            if let Ok(out) = Command::new(bin)
                .args(args)
                .creation_flags(CREATE_NO_WINDOW)
                .output()
            {
                if out.status.success() {
                    let raw = if !out.stdout.is_empty() {
                        &out.stdout
                    } else {
                        &out.stderr
                    };
                    let ver = String::from_utf8_lossy(raw).trim().to_string();
                    if !ver.is_empty() {
                        return PythonRuntimeInfo {
                            available: true,
                            source: "system".to_string(),
                            executable: Some(bin.to_string()),
                            version: Some(ver),
                            detail: "Using installed Windows Python runtime.".to_string(),
                        };
                    }
                }
            }
        }

        PythonRuntimeInfo {
            available: false,
            source: "missing".to_string(),
            executable: None,
            version: None,
            detail: "Python 3.10+ is not bundled in this build and was not found on PATH."
                .to_string(),
        }
    }

    #[cfg(not(windows))]
    {
        let _ = resource_dir;
        PythonRuntimeInfo {
            available: false,
            source: "missing".to_string(),
            executable: None,
            version: None,
            detail: "Managed Windows Python worker detection requires Windows 10/11.".to_string(),
        }
    }
}

#[derive(Debug)]
struct InnerWorkerState {
    child: Option<Child>,
    state: String,
    restarts: u32,
    last_heartbeat_ms: u64,
    sleep_resume_detected: bool,
    last_error: Option<String>,
    #[cfg(windows)]
    job_handle: isize,
}

/// Manages lifecycle of Jarvis's optional local Python execution worker over named pipes.
/// Never terminates unrelated user applications or user-owned browser processes.
#[derive(Debug)]
pub struct WorkerSupervisor {
    pipe_name: String,
    inner: Mutex<InnerWorkerState>,
}

impl WorkerSupervisor {
    pub fn new(session_id: &str) -> Self {
        let safe_id: String = session_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
            .take(48)
            .collect();
        let suffix = if safe_id.is_empty() { "default" } else { &safe_id };
        Self {
            pipe_name: format!(r"\\.\pipe\jarvis-hands-{}", suffix),
            inner: Mutex::new(InnerWorkerState {
                child: None,
                state: "idle".to_string(),
                restarts: 0,
                last_heartbeat_ms: now_ms(),
                sleep_resume_detected: false,
                last_error: None,
                #[cfg(windows)]
                job_handle: 0,
            }),
        }
    }

    pub fn pipe_name(&self) -> &str {
        &self.pipe_name
    }

    /// Computes bounded exponential backoff delay for worker restarts.
    pub fn restart_backoff_ms(restarts: u32) -> u64 {
        let shift = restarts.min(4);
        (500u64).saturating_mul(1u64 << shift).min(8_000)
    }

    /// Returns true if another automatic worker restart is permitted.
    #[allow(dead_code)]
    pub fn can_restart(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.restarts < MAX_WORKER_RESTARTS
    }

    /// Records a restart attempt and fails cleanly once `MAX_WORKER_RESTARTS` is exhausted.
    #[allow(dead_code)]
    pub fn record_restart(&self) -> Result<u64, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.restarts >= MAX_WORKER_RESTARTS {
            guard.state = "restart_exhausted".to_string();
            guard.last_error = Some(format!(
                "Worker exceeded maximum restart limit ({}).",
                MAX_WORKER_RESTARTS
            ));
            return Err(guard.last_error.clone().unwrap());
        }
        guard.restarts += 1;
        guard.state = "restarting".to_string();
        Ok(Self::restart_backoff_ms(guard.restarts))
    }

    /// Clears restart counter after a sustained healthy session or explicit manual repair.
    #[allow(dead_code)]
    pub fn reset_restarts(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.restarts = 0;
        guard.last_error = None;
    }

    /// Clears sleep/resume marker after IPC reconnect completes.
    #[allow(dead_code)]
    pub fn clear_sleep_resume(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.sleep_resume_detected = false;
    }

    /// Assigns an owned child worker PID to a Windows Job Object configured with
    /// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so host crashes cannot orphan the Python worker.
    #[cfg(windows)]
    #[allow(dead_code)]
    pub fn attach_child_to_kill_on_close_job(&self, child: &Child) -> Result<(), String> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };

        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.job_handle == 0 {
            let job: HANDLE = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
            if job.is_null() {
                return Err("CreateJobObjectW failed.".to_string());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                unsafe {
                    CloseHandle(job);
                }
                return Err("SetInformationJobObject failed.".to_string());
            }
            guard.job_handle = job as isize;
        }
        let assigned = unsafe {
            AssignProcessToJobObject(guard.job_handle as HANDLE, child.as_raw_handle() as HANDLE)
        };
        if assigned == 0 {
            return Err("AssignProcessToJobObject failed for Python worker.".to_string());
        }
        Ok(())
    }

    /// Starts the managed local Python UIA/desktop worker in named-pipe mode with Job Object
    /// orphan protection. Automatic restarts are bounded by `MAX_WORKER_RESTARTS`; explicit
    /// `manual_repair` resets the retry counter after user action.
    pub fn start_managed_worker(
        &self,
        resource_dir: Option<&Path>,
        manual_repair: bool,
    ) -> Result<WorkerStatusSnapshot, String> {
        if manual_repair {
            self.reset_restarts();
        }

        // Prevent duplicate workers if already running.
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(child) = guard.child.as_mut() {
                if let Ok(None) = child.try_wait() {
                    guard.state = "running".to_string();
                    guard.last_heartbeat_ms = now_ms();
                    drop(guard);
                    return Ok(self.poll_health());
                }
                guard.child = None;
            }
        }

        #[cfg(not(windows))]
        {
            let _ = resource_dir;
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.state = "unavailable".to_string();
            guard.last_error =
                Some("Managed Python Windows worker can only start on Windows 10/11.".to_string());
            return Err(guard.last_error.clone().unwrap());
        }

        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use std::process::{Command, Stdio};

            const CREATE_NO_WINDOW: u32 = 0x0800_0000;

            let runtime = detect_python_runtime(resource_dir);
            if !runtime.available {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.state = "missing_runtime".to_string();
                guard.last_error = Some(
                    "Python runtime not found. Install Python 3.10+ (or use a release with bundled runtime) and retry."
                        .to_string(),
                );
                return Err(guard.last_error.clone().unwrap());
            }

            let Some(script_path) = resolve_bridge_script_path(resource_dir) else {
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.state = "missing_script".to_string();
                guard.last_error = Some(
                    "Bundled helper script (jarvis_hands_bridge.py) could not be located. Reinstall or repair Jarvis."
                        .to_string(),
                );
                return Err(guard.last_error.clone().unwrap());
            };

            let should_count_restart = {
                let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.state == "crashed"
                    || guard.state == "restarting"
                    || guard.state == "restart_exhausted"
            };
            if should_count_restart {
                let _ = self.record_restart()?;
            }

            let exe = runtime
                .executable
                .unwrap_or_else(|| "python".to_string());
            let mut cmd = Command::new(&exe);
            if exe == "py" {
                cmd.arg("-3");
            }
            cmd.arg("-u")
                .arg(&script_path)
                .arg("--named-pipe")
                .arg(&self.pipe_name)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(CREATE_NO_WINDOW);

            let mut child = match cmd.spawn() {
                Ok(c) => c,
                Err(err) => {
                    let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                    guard.state = "error".to_string();
                    guard.last_error = Some(format!("Failed to start Python worker: {}", err));
                    return Err(guard.last_error.clone().unwrap());
                }
            };

            if let Err(job_err) = self.attach_child_to_kill_on_close_job(&child) {
                let _ = child.kill();
                let _ = child.wait();
                let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                guard.state = "error".to_string();
                guard.last_error = Some(job_err.clone());
                return Err(job_err);
            }

            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            guard.child = Some(child);
            guard.state = "running".to_string();
            guard.sleep_resume_detected = false;
            guard.last_heartbeat_ms = now_ms();
            guard.last_error = None;
            drop(guard);
            Ok(self.poll_health())
        }
    }

    /// Stops only Jarvis's managed child worker process and returns the refreshed status.
    pub fn stop_managed_worker(&self) -> WorkerStatusSnapshot {
        self.shutdown();
        self.poll_health()
    }

    /// Detects Windows sleep/resume gaps via wall-clock drift and marks state for safe reconnect.
    pub fn record_heartbeat(&self) -> bool {
        let now = now_ms();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let drifted = guard.last_heartbeat_ms > 0
            && now.saturating_sub(guard.last_heartbeat_ms) > SLEEP_DRIFT_THRESHOLD_MS;
        guard.last_heartbeat_ms = now;
        if drifted {
            guard.sleep_resume_detected = true;
            if guard.state == "running" {
                guard.state = "reconnect_required".to_string();
            }
        }
        drifted
    }

    /// Checks whether the managed child worker exited unexpectedly and records bounded backoff status.
    pub fn poll_health(&self) -> WorkerStatusSnapshot {
        let now = now_ms();
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(child) = guard.child.as_mut() {
            match child.try_wait() {
                Ok(Some(status)) => {
                    guard.child = None;
                    guard.state = if guard.restarts >= MAX_WORKER_RESTARTS {
                        "restart_exhausted".to_string()
                    } else {
                        "crashed".to_string()
                    };
                    guard.last_error = Some(format!("Python worker exited ({})", status));
                }
                Ok(None) => {
                    if !guard.sleep_resume_detected {
                        guard.state = "running".to_string();
                    }
                }
                Err(err) => {
                    guard.last_error = Some(format!("Worker poll failed: {}", err));
                }
            }
        }
        let pid = guard.child.as_ref().map(Child::id);
        let heartbeat_age_ms = now.saturating_sub(guard.last_heartbeat_ms);
        WorkerStatusSnapshot {
            state: guard.state.clone(),
            pid,
            pipe_name: self.pipe_name.clone(),
            restarts: guard.restarts,
            max_restarts: MAX_WORKER_RESTARTS,
            restart_allowed: guard.restarts < MAX_WORKER_RESTARTS,
            next_backoff_ms: Self::restart_backoff_ms(guard.restarts),
            last_heartbeat_ms: guard.last_heartbeat_ms,
            heartbeat_age_ms,
            heartbeat_stale: heartbeat_age_ms > HEARTBEAT_STALE_MS,
            sleep_resume_detected: guard.sleep_resume_detected,
            last_error: guard.last_error.clone(),
            python_uia_fallback_ready: cfg!(windows),
            offline_capable: true,
        }
    }

    /// Cleanly stops *only* Jarvis's own child worker process on app exit.
    /// Never touches user browsers or unrelated applications.
    pub fn shutdown(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(mut child) = guard.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        #[cfg(windows)]
        if guard.job_handle != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(
                    guard.job_handle as windows_sys::Win32::Foundation::HANDLE,
                );
            }
            guard.job_handle = 0;
        }
        guard.state = "stopped".to_string();
    }
}

/// Builds an honest, plain-language prerequisite & runtime diagnostics snapshot for first-run setup
/// and in-app repair. Never fabricates readiness on non-Windows hosts or missing runtimes.
pub fn diagnose_prerequisites(
    worker: &WorkerSupervisor,
    resource_dir: Option<&Path>,
    vault_available: bool,
    vault_has_credential: bool,
) -> SystemDiagnosticsSnapshot {
    let is_windows = cfg!(windows);
    // Inside a running Tauri 2 Windows host, WebView2 is already loaded and hosting the UI.
    let webview2_available = is_windows;
    let python = detect_python_runtime(resource_dir);
    let script_path = resolve_bridge_script_path(resource_dir);
    let worker_snap = worker.poll_health();

    let checks = vec![
        DiagnosticCheckItem {
            id: "os".to_string(),
            label: "Operating System".to_string(),
            status: if is_windows { "ready" } else { "unavailable" }.to_string(),
            detail: if is_windows {
                format!("Windows desktop environment ({})", std::env::consts::ARCH)
            } else {
                format!(
                    "Running on {} — native Windows desktop automation requires Windows 10 or 11.",
                    std::env::consts::OS
                )
            },
            remediation: if is_windows {
                None
            } else {
                Some("Use Web Bridge mode here, or install Jarvis on a Windows 10/11 PC.".to_string())
            },
        },
        DiagnosticCheckItem {
            id: "webview2".to_string(),
            label: "Microsoft Edge WebView2".to_string(),
            status: if webview2_available {
                "ready"
            } else {
                "unavailable"
            }
            .to_string(),
            detail: if webview2_available {
                "Active inside the Jarvis desktop window.".to_string()
            } else {
                "Embedded WebView2 runtime is only used on Windows 10/11.".to_string()
            },
            remediation: if webview2_available {
                None
            } else {
                Some(
                    "The Windows installer includes the official Microsoft WebView2 bootstrapper."
                        .to_string(),
                )
            },
        },
        DiagnosticCheckItem {
            id: "python_runtime".to_string(),
            label: "Python Helper Runtime".to_string(),
            status: if python.available {
                "ready"
            } else {
                "warning"
            }
            .to_string(),
            detail: python
                .version
                .as_ref()
                .map(|v| format!("{} ({})", v, python.source))
                .unwrap_or_else(|| python.detail.clone()),
            remediation: if python.available {
                None
            } else {
                Some(
                    "Optional for cloud chat. For desktop automation, install Python 3.12 from python.org (check 'Add python.exe to PATH') or use a release bundle with Python included."
                        .to_string(),
                )
            },
        },
        DiagnosticCheckItem {
            id: "bridge_script".to_string(),
            label: "Desktop Helper Script".to_string(),
            status: if script_path.is_some() {
                "ready"
            } else {
                "warning"
            }
            .to_string(),
            detail: if script_path.is_some() {
                "Bundled helper script is present.".to_string()
            } else {
                "Bundled helper script (jarvis_hands_bridge.py) was not found.".to_string()
            },
            remediation: if script_path.is_some() {
                None
            } else {
                Some("Run the Jarvis installer again to repair missing application files.".to_string())
            },
        },
        DiagnosticCheckItem {
            id: "device_vault".to_string(),
            label: "Secure Credential Vault".to_string(),
            status: if vault_available {
                "ready"
            } else {
                "unavailable"
            }
            .to_string(),
            detail: if vault_available {
                if vault_has_credential {
                    "Windows DPAPI (Current User) active — device credential stored safely.".to_string()
                } else {
                    "Windows DPAPI (Current User) ready — awaiting device registration.".to_string()
                }
            } else {
                "Windows DPAPI credential vault is unavailable on this platform.".to_string()
            },
            remediation: if vault_available {
                None
            } else {
                Some("Sign in from a Windows 10/11 desktop installation for encrypted local credential storage.".to_string())
            },
        },
        DiagnosticCheckItem {
            id: "worker_health".to_string(),
            label: "Desktop Automation Worker".to_string(),
            status: match worker_snap.state.as_str() {
                "running" => "ready",
                "idle" | "stopped" => "warning",
                _ => "unavailable",
            }
            .to_string(),
            detail: match worker_snap.state.as_str() {
                "running" => "Running safely over an owner-only local named pipe.".to_string(),
                "idle" => "Not started yet. Click Initialize Engine to start.".to_string(),
                "stopped" => "Stopped cleanly.".to_string(),
                "restart_exhausted" => {
                    "Stopped after repeated crashes to protect system stability.".to_string()
                }
                other => worker_snap
                    .last_error
                    .clone()
                    .unwrap_or_else(|| format!("Worker state: {}", other)),
            },
            remediation: match worker_snap.state.as_str() {
                "running" => None,
                "restart_exhausted" | "crashed" | "error" => Some(
                    "Click Repair & Retry to reset the crash counter and relaunch the helper."
                        .to_string(),
                ),
                _ => Some("Use Initialize Engine during setup once Python is available.".to_string()),
            },
        },
    ];

    SystemDiagnosticsSnapshot {
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        is_windows,
        webview2_available,
        python,
        bridge_script_found: script_path.is_some(),
        bridge_script_path: script_path.map(|p| p.to_string_lossy().to_string()),
        native_vault_available: vault_available,
        worker: worker_snap,
        checks,
    }
}

impl Default for WorkerSupervisor {
    fn default() -> Self {
        Self::new(&format!("pid_{}", std::process::id()))
    }
}

impl Drop for WorkerSupervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_bounded_restart_limits_and_backoff() {
        let sup = WorkerSupervisor::new("test_session");
        assert!(sup.can_restart());
        let b1 = sup.record_restart().unwrap();
        let b2 = sup.record_restart().unwrap();
        let b3 = sup.record_restart().unwrap();
        assert!(b2 >= b1 && b3 >= b2);
        assert!(!sup.can_restart());
        assert!(sup.record_restart().is_err());
        sup.reset_restarts();
        assert!(sup.can_restart());
    }

    #[test]
    fn manual_repair_resets_exhausted_restarts_on_non_windows() {
        let sup = WorkerSupervisor::new("repair_session");
        let _ = sup.record_restart();
        let _ = sup.record_restart();
        let _ = sup.record_restart();
        assert!(!sup.can_restart());
        // On Linux start_managed_worker fails closed, but manual_repair resets counter.
        let res = sup.start_managed_worker(None, true);
        if cfg!(not(windows)) {
            assert!(res.is_err());
        }
        assert!(sup.can_restart());
    }

    #[test]
    fn diagnostics_report_honest_non_windows_state() {
        let sup = WorkerSupervisor::new("diag_session");
        let snap = diagnose_prerequisites(&sup, None, false, false);
        assert_eq!(snap.app_version, env!("CARGO_PKG_VERSION"));
        assert!(snap.checks.len() >= 5);
        if cfg!(not(windows)) {
            assert!(!snap.is_windows);
            assert!(!snap.webview2_available);
            assert!(!snap.python.available);
        }
    }
}
