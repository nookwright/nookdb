# Release candidate verification

Run from a clean checkout with Node 24, pinned pnpm, Rust toolchain and the target platform's prerequisites. Use temporary profiles and synthetic data. Record the commit, OS, counts, skipped tests, and failed or unrun gates. A successful retry must be traceable to its original failure. Keep artifacts local. No signing, uploads, tags, publishing or deployments are part of this procedure.

## GitHub Actions coverage

On pull requests and pushes to main, CI and Build Matrix use the union of changed paths. Documentation and metadata on the allowlist skip both suites. Benchmarks and selected JavaScript examples run the JS suite. Package code adds native builds for Linux x64, Windows x64 and both Mac architectures. Rust sources, manifests, shared configuration, unknown paths and unavailable diffs select all Rust, JS and binding checks. Tauri, iOS, dependency and security workflows have their own triggers.

Before publishing, run **Full CI** from Actions on the exact candidate revision, or use `gh workflow run full-ci.yml --ref <candidate-branch>` once the workflow is on main. Verify the run SHA. This workflow stores test and build artifacts in Actions without publishing packages. It bypasses path selection and runs Rust, MSRV, JS, all seven binding builds, native smoke and platform tests, Tauri, the iOS simulator, dependency checks, fuzz smoke tests and CodeQL. Cross-compiled binaries still need runtime checks on matching hardware.

The standard Release workflow requires Full CI on the same commit before publishing and uses its binding artifacts. Keep the manual checks below, including device testing. Post-publication install checks and the separate crates.io recovery workflow are outside Full CI.

## 1. Mutation safety

1. Seed two distinct documents with indexed fields. Apply each invalid input to update and delete, both directly and in a transaction. Check for an invalid argument, then compare the full rows, counts and index lookups after the transaction. Check rejected writes leave no pending effects and a valid follow-up can commit.
2. Cover null, explicit undefined, primitives, arrays, empty Map, symbol and hidden keys, nested undefined, sparse arrays, cyclic input, invalid dates, custom serialization and non-finite numbers. Cover malformed operators, empty logical branches and mixed operators. Use raw native JSON for non-objects so JS checks cannot mask native errors.
3. Keep deliberate delete(), delete({}), update({}, ops), optional patch unsets, valid dates, null fields and nested conditions. Check empty results, selective writes, unique conflicts, abort and reopen. Leave read behavior unchanged. A valid broad condition can still affect many documents.
4. Verify renderer rejects before sending, main rejects invalid IPC and cannot default a missing write filter to all. Exercise the Tauri IPC adapters against both API versions, and call the engine directly. Check MCP bulk confirmation, CLI import and Studio ID-based edits. Inspect mixed-version package requirements before upgrading a desktop host.

## 2. Full local suite

- Run pnpm install --frozen-lockfile, pnpm check, cargo test --workspace and pnpm -r --filter "./examples/**" --if-present typecheck. Include the disabled-by-default fuzz seed regeneration test only in an isolated copy. Verify formatting and lint on changed paths.
- Inspect Rust and TS suites for CRUD, schema/Standard Schema, defaults, invalid data, indexes, sort/limit, explain, aggregation, search, relations, cascade and restrict, migrations, backup and restore, encrypted databases, attachments, changelog, undo/redo, timestamps, concurrency, crash recovery, and subscriptions. Run property tests and seed replay. Record any known uncovered failures separately.
- Test each separate Tauri plugin Cargo manifest with --locked, clippy and rustfmt. Build the regular example. Run Electron Playwright E2E with an isolated profile and review unexpected teardown errors. Exercise framework bindings (React, Vue, Solid and both supported Svelte versions), CLI, Studio, MCP and Electron through workspace tests.
- In the integration checkout also run oRPC v2, Fate with Void offline/restart and ToDesktop tests. For desktop Studio run TS and Rust tests separately. Do not claim unreleased integration branches are in public main.
- Build docs, inspect local package contents, exercise a disposable local consumer, check dependency advisories and compare bounded query timings. Track existing findings independently of the patch.

## 3. Platform and operational gates

- Run CI, CodeQL, dependency checks and build matrix on the exact candidate tree when available. Confirm Windows, macOS and Linux targets independently. Use the repository fuzz workflow for bounded Linux fuzzing.
- Use the Android emulator and the iOS simulator guides under examples/tauri-todo for v2 and the pinned v3 alpha. Confirm startup, CRUD, live refresh, suspension, rollback, process termination, retry and reopen. An unsigned archive alone does not establish physical-device support.
- Before distribution, verify signed upgrades and rollback on isolated test channels for each desktop project, physical devices, supported OS versions and long-running resource usage. Record those separately if unavailable or outside authorization. Never treat skipped checks as passes.
- Stop release preparation on unexpected broad writes, corrupt data, an unexplained test failure or an unreviewed security finding. Capture any remaining limits alongside test results.
