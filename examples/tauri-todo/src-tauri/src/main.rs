// Hides the console window of a release build on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        // The database lives at `<app data dir>/todos.db`; the webview sends
        // the schema when it connects (`connectNook({ schema })`).
        .plugin(tauri_plugin_nookdb::Builder::new().path("todos.db").build())
        .run(tauri::generate_context!())
        .expect("error while running the Tauri application");
}
