mod network;

use network::{
    ChatMessage, DeviceProfile, FileTransfer, Group, LanService, Snapshot,
};
use tauri::{Manager, State};

#[tauri::command]
fn get_snapshot(service: State<'_, LanService>) -> Result<Snapshot, String> {
    service.snapshot()
}

#[tauri::command]
fn save_profile(service: State<'_, LanService>, name: String) -> Result<DeviceProfile, String> {
    service.save_profile(name)
}

#[tauri::command]
fn create_group(service: State<'_, LanService>, name: String) -> Result<Group, String> {
    service.create_group(name)
}

#[tauri::command]
fn join_group(service: State<'_, LanService>, code: String) -> Result<Group, String> {
    service.join_group(code)
}

#[tauri::command]
fn request_group_join(service: State<'_, LanService>, group_id: String) -> Result<String, String> {
    service.request_group_join(group_id)
}

#[tauri::command]
fn approve_join_request(service: State<'_, LanService>, request_id: String) -> Result<(), String> {
    service.approve_join_request(request_id)
}

#[tauri::command]
fn reject_join_request(service: State<'_, LanService>, request_id: String) -> Result<(), String> {
    service.reject_join_request(request_id)
}

#[tauri::command]
fn send_message(
    service: State<'_, LanService>,
    group_id: String,
    body: String,
) -> Result<ChatMessage, String> {
    service.send_message(group_id, body)
}

#[tauri::command]
fn save_note(service: State<'_, LanService>, body: String) -> Result<ChatMessage, String> {
    service.save_note(body)
}

#[tauri::command]
fn share_files(
    service: State<'_, LanService>,
    group_id: String,
    paths: Vec<String>,
) -> Result<Vec<FileTransfer>, String> {
    service.send_paths(group_id, paths)
}

#[tauri::command]
fn export_file(
    service: State<'_, LanService>,
    file_id: String,
    destination: String,
) -> Result<(), String> {
    service.export_file(file_id, destination)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let service = LanService::new(app.handle().clone()).map_err(std::io::Error::other)?;
            service.start().map_err(std::io::Error::other)?;
            app.manage(service);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_snapshot,
            save_profile,
            create_group,
            join_group,
            request_group_join,
            approve_join_request,
            reject_join_request,
            send_message,
            save_note,
            share_files,
            export_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
