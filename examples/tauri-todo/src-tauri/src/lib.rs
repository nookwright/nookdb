/// Starts the todo app on desktop and mobile.
///
/// # Panics
/// Panics if Tauri fails to run the application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // The database lives at `<app data dir>/todos.db`; the webview sends
        // the schema when it connects (`connectNook({ schema })`).
        .plugin(tauri_plugin_nookdb::Builder::new().path("todos.db").build())
        .run(tauri::generate_context!())
        .expect("error while running the Tauri application");
}
