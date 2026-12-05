mod network;

use network::{
    ChatMessage, ClipboardEntry, DeviceProfile, FileTransfer, Group, LanService, SearchResultItem,
    Snapshot,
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
fn claim_legacy_group(service: State<'_, LanService>, group_id: String) -> Result<Group, String> {
    service.claim_legacy_group(group_id)
}

#[tauri::command]
fn delete_group(
    service: State<'_, LanService>,
    group_id: String,
    confirm_name: String,
) -> Result<Vec<String>, String> {
    service.delete_group(group_id, confirm_name)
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
fn join_group_by_ip(
    service: State<'_, LanService>,
    host: String,
    code: String,
) -> Result<String, String> {
    service.join_group_by_ip(host, code)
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
fn toggle_message_saved(service: State<'_, LanService>, message_id: String) -> Result<bool, String> {
    service.toggle_message_saved(message_id)
}

#[tauri::command]
fn delete_message(service: State<'_, LanService>, message_id: String) -> Result<(), String> {
    service.delete_message(message_id)
}

#[tauri::command]
fn connect_manual_peer(service: State<'_, LanService>, host: String) -> Result<String, String> {
    service.connect_manual_peer(host)
}

#[tauri::command]
fn scan_network(service: State<'_, LanService>) -> Result<String, String> {
    service.scan_network()
}

#[tauri::command]
fn cancel_transfer(service: State<'_, LanService>, id: String) -> Result<(), String> {
    service.cancel_transfer(id)
}

#[tauri::command]
fn retry_transfer(service: State<'_, LanService>, file_id: String) -> Result<(), String> {
    service.retry_transfer(file_id)
}

#[tauri::command]
fn share_clipboard_entry(
    service: State<'_, LanService>,
    entry_id: String,
    group_id: String,
) -> Result<(), String> {
    service.share_clipboard_entry(entry_id, group_id)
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
fn get_file_preview(service: State<'_, LanService>, file_id: String) -> Result<String, String> {
    service.get_file_preview(file_id)
}

#[tauri::command]
fn export_file(
    service: State<'_, LanService>,
    file_id: String,
    destination: String,
) -> Result<(), String> {
    service.export_file(file_id, destination)
}

#[tauri::command]
fn save_clipboard_entry(
    service: State<'_, LanService>,
    kind: String,
    text: Option<String>,
    image: Option<String>,
) -> Result<ClipboardEntry, String> {
    service.save_clipboard_entry(kind, text, image)
}

#[tauri::command]
fn get_clipboard_entries(service: State<'_, LanService>) -> Result<Vec<ClipboardEntry>, String> {
    service.get_clipboard_entries()
}

#[tauri::command]
fn get_clipboard_image(service: State<'_, LanService>, id: String) -> Result<String, String> {
    service.get_clipboard_image(id)
}

#[tauri::command]
fn get_older_messages(
    service: State<'_, LanService>,
    group_id: String,
    before_sent_at: u64,
    before_id: String,
    limit: usize,
) -> Result<Vec<ChatMessage>, String> {
    service.get_older_messages(group_id, before_sent_at, before_id, limit)
}

#[tauri::command]
fn search_chat(
    service: State<'_, LanService>,
    query: String,
    group_id: Option<String>,
) -> Result<Vec<SearchResultItem>, String> {
    service.search_chat(query, group_id)
}

#[tauri::command]
fn toggle_clipboard_pin(service: State<'_, LanService>, id: String) -> Result<(), String> {
    service.toggle_clipboard_pin(id)
}

#[tauri::command]
fn remove_clipboard_entry(service: State<'_, LanService>, id: String) -> Result<(), String> {
    service.remove_clipboard_entry(id)
}

#[tauri::command]
fn clear_clipboard_entries(service: State<'_, LanService>) -> Result<(), String> {
    service.clear_clipboard_entries()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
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
            claim_legacy_group,
            delete_group,
            join_group,
            request_group_join,
            join_group_by_ip,
            approve_join_request,
            reject_join_request,
            send_message,
            save_note,
            toggle_message_saved,
            delete_message,
            connect_manual_peer,
            scan_network,
            cancel_transfer,
            retry_transfer,
            share_clipboard_entry,
            share_files,
            get_file_preview,
            export_file,
            save_clipboard_entry,
            get_clipboard_entries,
            get_clipboard_image,
            toggle_clipboard_pin,
            remove_clipboard_entry,
            clear_clipboard_entries,
            get_older_messages,
            search_chat
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
