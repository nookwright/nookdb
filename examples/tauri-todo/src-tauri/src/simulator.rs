//! Test-only bridge between the simulator and the WebView test entry point.
use std::{env, fs, path::PathBuf};

fn marker() -> PathBuf {
    PathBuf::from(env::var_os("HOME").expect("app sandbox")).join("Documents/nookdb-test")
}

#[tauri::command]
pub fn simulator_step(status: String) -> String {
    let path = marker();
    match status.as_str() {
        "start" => return env::var("NOOKDB_PHASE").unwrap_or_default(),
        "pending" => match fs::read_to_string(&path).as_deref() {
            Ok("continue") => return "continue".into(),
            Ok(_) => return "wait".into(),
            Err(_) => {}
        },
        _ => {}
    }
    fs::write(path, status).expect("write simulator status");
    "wait".into()
}

pub fn lifecycle<R: tauri::Runtime>(_: &tauri::Window<R>, event: &tauri::WindowEvent) {
    let path = marker();
    let current = fs::read_to_string(&path);
    match (event, current.as_deref()) {
        (tauri::WindowEvent::Suspended, Ok("pending")) => fs::write(path, "suspended"),
        (tauri::WindowEvent::Resumed, Ok("suspended")) => fs::write(path, "resumed"),
        _ => return,
    }
    .expect("write simulator lifecycle event");
}
