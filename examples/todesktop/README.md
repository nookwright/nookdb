# ToDesktop V2 for the NookDB examples

Build three unsigned desktop apps from this checkout. Local checks use the
[V2 CLI](https://www.npmjs.com/package/@todesktop/v2) and require no account.
They do not upload, sign, publish or install anything.

| App            | Packaged database            | Dashboard ID variable             |
| -------------- | ---------------------------- | --------------------------------- |
| Electron Todo  | Electron userData / app.db   | `TODESKTOP_ELECTRON_TODO_APP_ID`  |
| Electron Notes | Electron userData / notes.db | `TODESKTOP_ELECTRON_NOTES_APP_ID` |
| Tauri Todo     | Tauri app data / todos.db    | `TODESKTOP_TAURI_TODO_APP_ID`     |

## Build and test locally

Use Node 24, pnpm, Rust and the [Tauri desktop prerequisites](https://v2.tauri.app/start/prerequisites/).
Install optional dependencies for the host platform. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm --filter @nookdb/example-todesktop typecheck
pnpm --filter @nookdb/example-todesktop test
pnpm --filter @nookdb/example-electron-todo build:todesktop
pnpm --filter @nookdb/example-electron-notes build:todesktop
pnpm --filter @nookdb/example-tauri-todo build:todesktop
cargo test --locked --manifest-path examples/tauri-todo/src-tauri/Cargo.toml --features todesktop
pnpm --filter @nookdb/example-todesktop check:local
pnpm --filter @nookdb/example-todesktop test:packaged
```

On headless Linux prefix the last command with `xvfb-run -a`. The
[workflow](../../.github/workflows/todesktop.yml) targets Windows x64,
Linux x64 with glibc and macOS arm64 on native hosts. Windows x64 was checked
locally. Linux and macOS await runner verification. Each build replaces its
own `out/<platform>-<arch>` directory. Keep data outside that directory.

The Electron packager stages the compiled app, the host NookDB binding,
and the matching updater addon and helper. The Tauri build enables the
`todesktop` Cargo feature and copies the target-specific helper into
`src-tauri/binaries`. Normal Tauri builds omit it. Keep the Rust and npm
updater versions aligned. Both are pinned to 0.10.0.

## Updates

Each app reads its own `todesktop.config.ts`. The policy checks hourly,
downloads automatically and installs on quit. Urgent checks run daily.
The apps default to reporting off. User and organization preferences can
override that default. The applications signal readiness after startup.

- `test` uses the Electron SDK simulator for update-available and no-update
  transitions. It also checks installer hooks, startup and database migration.
- `test:packaged` writes a record, exits and reopens each Electron app with an
  isolated profile. It also asks the actual Tauri helper to check for updates
  and expects a disabled response without a ToDesktop build identity.
- `check:local` supplies temporary identifiers only to the CLI validator and
  requires a positive check for this host's app directory. It does not verify
  account ownership or the other platforms.

Pushing to the `todesktop-test` branch uploads Electron Notes as a ToDesktop
[test build](https://www.todesktop.com/v2/docs/test-builds), which can never be
released. ToDesktop installs it on clean machines, updates it in place and
relaunches it. After that update the sidebar should read `opened 2 times`,
which shows the database survived.

## Moving data

Development keeps using the original Electron database beside
`dist-electron`. On a packaged launch, if that legacy file is still present
and the profile has no database, the app stages a copy and links it into the
profile without overwriting another launch's file. The source remains intact.
The profile filesystem must support hard links for that import.

Before replacing an old installation, close all instances and back up its data.
The new package does not contain development databases. If the old path will
disappear, copy the closed file into the new app's userData directory before
first launch. Never overwrite an existing profile. Tauri retains the identifier
`dev.nookdb.example.todo` and file `todos.db`. No schema change is required.

## Signed upgrade acceptance test (pending)

After account activation, create separate dashboard apps and supply the IDs
above. Confirm the maintainer contact, app versions and macOS entitlements
before signing. Review and trust the repository in ToDesktop. This workflow
has no upload step. Use only an explicitly authorized ToDesktop test build
for this checklist.

1. Install a signed baseline on a clean test profile. Create a todo or note
   and verify the Notes windows agree. Record its ID and back up the closed
   database.
2. Prepare a higher test version with the same identity and profile. Check
   that an interrupted download leaves the original app and data usable.
3. Reconnect. Verify download reaches ready and the app stays open. Edit the
   record, quit normally, then check the installed version after relaunch.
4. Check the record and latest edit survived once. Exercise another write,
   quit and reopen. Record platform, architecture, build IDs, signing status
   and smoke-test results. Do not infer update success from a local build.

These examples have no prior production updater channel. A bridge release
for an installed user base has not been tested.
