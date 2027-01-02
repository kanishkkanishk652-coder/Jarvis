// Prevents additional console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod control_plane_broker;
mod device_vault;
mod ipc;
mod ipc_protocol;
mod win_native;
mod worker_lifecycle;

use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .manage(ipc::DesktopHostState::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<ipc::DesktopHostState>();
                state.reset_session();
                state.worker.shutdown();
            }
        })
        .invoke_handler(tauri::generate_handler![
            ipc::jarvis_desktop_health,
            ipc::jarvis_desktop_session_init,
            ipc::jarvis_desktop_session_reset,
            ipc::jarvis_desktop_execute,
            ipc::jarvis_desktop_cancel,
            ipc::jarvis_desktop_pause,
            ipc::jarvis_desktop_resume,
            ipc::jarvis_desktop_window_info,
            ipc::jarvis_desktop_perception_events,
            ipc::jarvis_desktop_worker_status,
            ipc::jarvis_desktop_offline_capabilities,
            ipc::jarvis_desktop_vault_status,
            ipc::jarvis_desktop_vault_delete,
            ipc::jarvis_desktop_control_plane_request,
            ipc::jarvis_desktop_system_diagnostics,
            ipc::jarvis_desktop_worker_start,
            ipc::jarvis_desktop_worker_stop,
            ipc::jarvis_desktop_bridge_status,
            ipc::jarvis_desktop_bridge_pair,
            ipc::jarvis_desktop_bridge_unpair,
            ipc::jarvis_desktop_bridge_rotate,
            ipc::jarvis_desktop_bridge_execute
        ])
        .run(tauri::generate_context!())
        .expect("error while running J.A.R.V.I.S. desktop application");
}
