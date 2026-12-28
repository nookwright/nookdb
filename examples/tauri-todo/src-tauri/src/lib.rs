#[cfg(all(target_os = "ios", target_abi = "sim", feature = "simulator-test"))]
mod simulator;

const DATABASE_FILE: &str = "todos.db";

/// Starts the todo app on desktop and mobile.
///
/// # Panics
/// Panics if Tauri fails to run the application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(all(target_os = "ios", target_abi = "sim", feature = "simulator-test"))]
    let builder = builder
        .invoke_handler(tauri::generate_handler![simulator::simulator_step])
        .on_window_event(simulator::lifecycle);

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
