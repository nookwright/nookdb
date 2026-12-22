# iOS simulator integration test

The [iOS simulator workflow](../../.github/workflows/ios-simulator.yml) runs on an Apple Silicon macOS runner. It runs independent jobs for Tauri 2 and the pinned Tauri 3 alpha. Each builds an unsigned debug archive using its own CLI. It uses a dedicated iPhone simulator and does not upload an app, require a signing identity or contact App Store Connect for distribution.

## How it works

1. Build the unmodified React entry point, install the app and launch it. Check that the app opens a nonempty `todos.db` in its data container.
2. Build a second archive using `src/ios-test.ts` as the WebView entry point and the `simulator-test` Cargo feature. Install it over the first app with the same identifier. The test uses the example's schema, Tauri IPC and actual on-disk NookDB engine.
3. Run `ios-test.py` with the simulator UDID. The host supplies the phase through `SIMCTL_CHILD_NOOKDB_PHASE`. A simulator-only Rust command and window event handler exchange status with the host through a marker in the app's Documents directory. The marker contains test progress, never the database contents. The host requires each phase to report success before advancing.

| Phase  | What is checked                                                                                                                                                                                                                  |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| seed   | Initial empty query, two inserts, update and live results                                                                                                                                                                        |
| render | Launch the real React entry point and verify the titles and checkbox states of both persisted rows after the first live query.                                                                                                   |
| resume | Start a transaction and stage an insert. Launch Settings, wait for suspension, return to the same process and observe resume. Check that the stale transaction is rejected and the original subscription still receives updates. |
| kill   | Stop the app with `simctl terminate` while another insert is pending. This models app termination, without assuming a specific OS signal.                                                                                        |
| retry  | Reopen and require exactly the two committed rows. Retry the third insert and commit it.                                                                                                                                         |
| delete | Reopen with three rows, delete two of them and observe the live query.                                                                                                                                                           |
| verify | Reopen with exactly the surviving control row.                                                                                                                                                                                   |

## Validation

The [Apple Silicon run](https://github.com/nookwright/nookdb/actions/runs/51015326710/attempts/2) used macOS 26, Xcode 26.6 and an iPhone 17 Pro simulator running iOS 26.5. All six phases passed. The workflow then restored the React entry point, built an unsigned ARM64 device archive and checked that its platform was `iphoneos`. It did not install that archive on a phone.

The [dual-version run](https://github.com/nookwright/nookdb/actions/runs/51100545140) checks the same six phases on Tauri 2 and Tauri 3.0.0-alpha.7. The preview job stages its own frontend and Rust dependencies under `.alpha/` with `node prepare-v3.mjs`. Run that job's build commands from the staged directory. Both linked runs predate the separate React render check.

## Reproduction

Use a disposable checkout and a fresh simulator. The workflow temporarily replaces the frontend entry in `index.html` and writes synthetic records to the example's app sandbox. Do not use an existing todo app with personal data. Follow the workflow steps in order on macOS. The test entry is never imported by the normal app. Both the simulator target and the Cargo feature are required to expose the test command.

The React launch check covers startup. The transaction assertions run in the test WebView and do not automate taps in React. A simulator pass leaves physical device behavior, signing and distribution unverified.
