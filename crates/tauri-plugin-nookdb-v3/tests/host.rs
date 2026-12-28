//! Exercise command dispatch and ACL enforcement through Tauri's mock runtime.

use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets, INVOKE_KEY};
use tauri::utils::acl::ExecutionContext;
use tauri::webview::InvokeRequest;
use tauri::WebviewWindowBuilder;

#[test]
fn local_webview_can_insert_and_count_but_cannot_back_up() {
    let mut context = mock_context(noop_assets());
    for command in ["open", "insert", "count", "close"] {
        context
            .runtime_authority_mut()
            .__allow_command(format!("plugin:nookdb|{command}"), ExecutionContext::Local);
    }
    let app = mock_builder()
        .plugin(tauri_plugin_nookdb::Builder::new().in_memory().build())
        .build(context)
        .unwrap();
    let webview = WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let invoke = |command: &str, body: Value| {
        get_ipc_response(
            &webview,
            InvokeRequest {
                cmd: format!("plugin:nookdb|{command}"),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body: InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
    };

    let descriptor = json!({
        "notes": {"idField": "id", "fields": [
            {"name": "id", "type": "id"},
            {"name": "body", "type": "string"}
        ]}
    });
    let info = invoke("open", json!({"descriptor": descriptor.to_string()})).unwrap();
    let connection = info["connection"].as_u64().unwrap();
    let note = json!({"id": "n1", "body": "hello"});
    invoke(
        "insert",
        json!({"collection": "notes", "docJson": note.to_string()}),
    )
    .unwrap();
    assert_eq!(
        invoke("count", json!({"collection": "notes", "filterJson": "{}"})),
        Ok(json!(1))
    );

    let denied = invoke("backup", json!({"path": "backup.db"})).unwrap_err();
    let message = denied.as_str().unwrap();
    assert!(
        message.contains("backup") && message.contains("not allowed"),
        "{message}"
    );
    invoke("close", json!({"connection": connection})).unwrap();
}

#[test]
fn default_permissions_match_the_stable_plugin() {
    assert_eq!(
        include_str!("../permissions/default.toml"),
        include_str!("../../tauri-plugin-nookdb/permissions/default.toml")
    );
}
