# Android emulator smoke test

Use Node 24, pnpm, JDK 17 and the [Tauri Android prerequisites](https://v2.tauri.app/start/prerequisites/).
Set JAVA_HOME, ANDROID_HOME and NDK_HOME. Put platform-tools on PATH.
The tested build used SDK platform 37.0, Build Tools 37.0.0 and NDK 27.2.12479018
on Windows x64. Enable Windows Developer Mode if Tauri cannot create symlinks.

From the repository root, build the workspace packages and initialize Android
once per checkout. Use a dedicated, unlocked x86_64 emulator. The test sends
Home and force-stops the example app several times.

```sh
pnpm install --frozen-lockfile
pnpm build
cd examples/tauri-todo
rustup target add x86_64-linux-android
pnpm tauri android init --ci --skip-targets-install
pnpm tauri android build --debug --apk --target x86_64 --ci
adb devices
```

Replace emulator-5554 below with the serial printed by adb. Use the packaged
debug APK, which embeds the frontend and enables WebView debugging. Close
other WebView debugger sessions. The script expects the example identifier
dev.nookdb.example.todo and the bundled tauri.localhost page.

```sh
adb -s emulator-5554 install -r src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk
node android-test.mjs emulator-5554
```

For ARM64, add the aarch64-linux-android Rust target and build with
`--target aarch64`. Copy each APK before building the next architecture.
Both builds write to the same universal directory even for a single ABI.

## Assertions

The test forwards a temporary local port to the example WebView and uses the
Chrome DevTools Protocol to drive the React form. It never clears app data.
Each run creates unique records. Remove any leftovers from an interrupted run
using the printed prefix. Expect six PASS lines and exit code zero. The first phase reports undo/redo separately.

1. Add and complete a todo, undo and redo the update, background and resume twice, add a second row and check both after a process restart.
2. Pause JavaScript at the Tauri commit_tx invocation after inserting a third row. Background and resume the app. Confirm the pending handle is rejected and the third row is absent after restart.
3. Stop the process while paused before commit and check that only the committed rows survive.
4. Retry the interrupted write. Verify one copy after restart.
5. Delete two rows and restart with a surviving control row to prove the live query loaded. Delete the control row.

## Validation scope

The five phases passed on Android 15 (API 35, AOSP x86_64, Pixel 6 profile,
WebView 124.0.6367.219) with both Tauri 2.13.0 and Tauri 3.0.0-alpha.7.
Both architectures (x86_64 and arm64-v8a) produced debug APKs that passed
apksigner verification. Only x86_64 ran on the emulator.

For the upgrade check, create and complete a uniquely named todo on v2.
Install the v3 preview with `adb install -r` and check the same row and
completion state. Reinstall the v2 build the same way and check again.
Keep the same debug key and identifier. This round trip passed with the
same NookDB 2.0.1 engine, schema and file. It does not establish compatibility
across database format changes. Physical devices remain unverified.
