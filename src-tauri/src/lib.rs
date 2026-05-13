#[tauri::command]
fn request_cancel(path: String) -> Result<(), String> {
    let cancel_path = std::path::PathBuf::from(path);
    if let Some(parent) = cancel_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(cancel_path, b"cancel").map_err(|error| error.to_string())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![request_cancel])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
