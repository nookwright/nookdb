#[cfg(all(target_os = "ios", target_abi = "sim", feature = "simulator-test"))]
mod simulator;

/// Starts the todo app on desktop and mobile.
///
/// # Panics
/// Panics if Tauri fails to run the application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().runtime(tauri_runtime_wry::Wry::default());
    #[cfg(all(target_os = "ios", target_abi = "sim", feature = "simulator-test"))]
    let builder = builder
        .invoke_handler(tauri::generate_handler![simulator::simulator_step])
        .on_window_event(simulator::lifecycle);

    builder
        // The database lives at `<app data dir>/todos.db`; the webview sends
        // the schema when it connects (`connectNook({ schema })`).
        .plugin(tauri_plugin_nookdb::Builder::new().path("todos.db").build())
        .run(tauri::generate_context!())
        .expect("error while running the Tauri application");
}
