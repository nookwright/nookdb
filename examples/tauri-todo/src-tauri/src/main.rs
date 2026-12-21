// Hides the console window of a release build on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

const DATABASE_FILE: &str = "todos.db";

fn main() {
    let builder = tauri::Builder::default();

    // The packaged update policy runs in Rust without webview permissions.
    #[cfg(all(desktop, feature = "todesktop"))]
    let builder = builder
        .plugin(
            tauri_plugin_todesktop::Builder::new()
                .reporting(tauri_plugin_todesktop::Reporting::Off)
                .build(),
        )
        .setup(|app| {
            use tauri::Listener;
            use tauri_plugin_todesktop::TodesktopExt;

            let handle = app.handle().clone();
            app.once("nookdb-ready", move |_| {
                if let Some(updates) = handle.todesktop().updates() {
                    updates.health_ready();
                }
            });
            Ok(())
        });

    builder
        // The database lives at `<app data dir>/todos.db`; the webview sends
        // the schema when it connects (`connectNook({ schema })`).
        .plugin(
            tauri_plugin_nookdb::Builder::new()
                .path(DATABASE_FILE)
                .build(),
        )
        .run(tauri::generate_context!())
        .expect("error while running the Tauri application");
}

#[test]
fn upgrades_keep_the_existing_database_location() {
    // Tauri uses the identifier to select the app data directory.
    let context: tauri::Context<tauri::Wry> = tauri::generate_context!();
    assert_eq!(context.config().identifier, "dev.nookdb.example.todo");
    assert_eq!(DATABASE_FILE, "todos.db");
}
