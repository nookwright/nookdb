# Tauri todo example

A minimal Tauri 2 + Vite + React todo app on nookdb: a schema, inserts,
updates, deletes, undo / redo and a live query (`useLive`) that re-renders on
every commit.

- `src-tauri/src/lib.rs` registers `tauri_plugin_nookdb` with the database at
  `<app data dir>/todos.db`.
- `src-tauri/capabilities/default.json` limits the main window to the
  `todos` collection and the commands used by the app and mobile tests.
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

## Tauri 3 alpha preview

Build the workspace as above. From this directory, run the following to
create a separate preview under `.alpha/`. The script overwrites its staged
sources, leaving the Tauri 2 project and lockfiles intact. It shares the
built workspace libraries with the parent example and selects the local
v3 API for all Vite imports. The preview requires the whole checkout.

```sh
node prepare-v3.mjs
npm install --prefix .alpha --no-audit --no-fund
cd .alpha
npm run tauri -- android init --ci --skip-targets-install
npm run tauri -- android build --debug --apk --target x86_64 --ci
```

Add the Android Rust target first as described in [the emulator guide](ANDROID_TEST.md).
Install the staged APK on a dedicated emulator and run the same test from
the parent example. Both apps share the identifier and database. Test on
disposable data. On macOS use the [simulator workflow](IOS_TEST.md).
To return to v2, run the original commands from the parent directory.

## Mobile development (experimental)

Install the [mobile prerequisites](https://v2.tauri.app/start/prerequisites/)
and build the workspace packages as above. Run these commands in
`examples/tauri-todo`. Initialize each platform once per checkout.

For Android, configure the SDK, NDK and JDK, then start an emulator or
connect a device with USB debugging enabled.

```sh
pnpm tauri android init
pnpm tauri android dev
```

For a packaged Android debug build, follow the [emulator test](ANDROID_TEST.md).
The Android override uses version 0.0.1 because Tauri rejects 0.0.0 on Android.

For iOS, use a Mac with Xcode and an installed simulator runtime.

```sh
pnpm tauri ios init
pnpm tauri ios dev
```

The [iOS simulator test](IOS_TEST.md) builds the app in GitHub Actions,
launches the React entry point, and checks persistence and lifecycle behavior
in a dedicated test WebView. It also checks an unsigned arm64 iPhoneOS build.

For a physical device, follow the [Tauri development server guide](https://v2.tauri.app/develop/).
Vite reads `TAURI_DEV_HOST` from the CLI. Use a trusted network.

### Device test checklist

Run this on each platform before reporting device support. Record the OS,
device or simulator, Tauri version and result. Keep the app installed and
use the same identifier and data directory throughout.

1. Add a uniquely named todo. Wait for it to appear in the live list, then
   mark it done. Background and resume the app twice. Add another todo and
   verify it appears once without reloading.
2. Terminate the app from the OS and relaunch it without clearing storage.
   Both rows and the completed state should survive.
3. To interrupt a transaction, temporarily replace the transaction in
   `src/App.tsx` with the code below. Add a third todo, wait for the log,
   then send the app to the background and return before the timer expires.
   With the same page alive, expect a transaction error and no third row.
   After a process restart, verify the row is still absent.
4. Remove the delay and add the third todo again. Confirm one row appears
   and survives a restart.

```ts
await db.transaction(async (tx) => {
  await tx.todos.insert({ title: title.trim() });
  console.log('Pending transaction: background the app now');
  await new Promise((resolve) => setTimeout(resolve, 15_000));
});
```

The host tests exercise the engine directly, including recovery after killing
a writer process with a pending transaction. Run them from the repository root
with `cargo test --manifest-path crates/tauri-plugin-nookdb/Cargo.toml --test engine`.
