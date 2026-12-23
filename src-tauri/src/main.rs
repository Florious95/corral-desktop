#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;

use tauri::Manager;
use tauri_plugin_store::StoreExt;

mod conversation;
mod host_identity;
mod nearby;
mod pairing_image;
mod upload;
mod wsl;

/// Filename under $APP_DATA. Keep in sync with src/core/store.js.
const DEVICES_FILE: &str = "devices.json";

fn devices_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(DEVICES_FILE))
}

#[cfg(unix)]
fn chmod600(path: &std::path::Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    let mut perms = fs::metadata(path).map_err(|e| e.to_string())?.permissions();
    perms.set_mode(0o600);
    fs::set_permissions(path, perms).map_err(|e| e.to_string())
}

#[cfg(windows)]
fn chmod600(_path: &std::path::Path) -> Result<(), String> {
    // The app-data directory is ACL-protected by Windows for the logged-in user.
    Ok(())
}

/// Ensure the store file exists with 0600 so a token never lands in a world-readable file.
fn ensure_devices_store(app: &tauri::AppHandle) -> Result<(), String> {
    let path = devices_path(app)?;
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    if !path.exists() {
        fs::write(&path, "{}").map_err(|e| e.to_string())?;
    }
    chmod600(&path)?;
    let _ = app.store(DEVICES_FILE).map_err(|e| e.to_string())?;
    chmod600(&path)?;
    Ok(())
}

#[tauri::command]
fn lock_devices_file(app: tauri::AppHandle) -> Result<(), String> {
    chmod600(&devices_path(&app)?)
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(nearby::Scans::new())
        .manage(conversation::Exports::default())
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                webview.state::<nearby::Scans>().interrupt();
            }
        })
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<nearby::Scans>().interrupt();
            }
        })
        .setup(|app| {
            ensure_devices_store(app.handle())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            lock_devices_file,
            wsl::check_wsl_environment,
            wsl::install_wsl_service,
            wsl::get_wsl_pairing_token,
            wsl::start_wsl_service,
            upload::upload_http,
            upload::read_clipboard_image,
            upload::read_clipboard_files,
            pairing_image::decode_pairing_qr,
            pairing_image::save_pairing_qr,
            nearby::start_nearby_scan,
            nearby::stop_nearby_scan,
            host_identity::host_whoami,
            host_identity::host_identify,
            conversation::conversation_history,
            conversation::conversation_upload,
            conversation::conversation_export_choose,
            conversation::conversation_export_download,
            conversation::conversation_export_finish,
            conversation::open_external_link,
        ])
        .build(tauri::generate_context!())
        .expect("error while running Corral desktop")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                // The event loop exits the process directly. Finish reaping the child first.
                tauri::async_runtime::block_on(app.state::<nearby::Scans>().stop(None));
            }
        });
}
