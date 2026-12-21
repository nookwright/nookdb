# Tauri todo example

A minimal Tauri 2 + Vite + React todo app on nookdb: a schema, inserts,
updates, deletes, undo / redo and a live query (`useLive`) that re-renders on
every commit.

- `src-tauri/src/main.rs` registers `tauri_plugin_nookdb` with the database at
  `<app data dir>/todos.db`.
- `src-tauri/capabilities/default.json` grants `nookdb:default` to the main
  window.
- `src/main.tsx` connects with `connectNook({ schema, undo: true })`.

## Run

For the opt-in desktop updater and local build checks, see
[ToDesktop V2](../todesktop/README.md).

Needs the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)
(Rust; WebView2 on Windows, webkit2gtk on Linux).

```sh
pnpm install
pnpm build          # the nookdb packages, from the repository root
cd examples/tauri-todo
pnpm tauri dev
```
