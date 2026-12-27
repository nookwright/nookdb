# Contributing to nookdb

Thanks for taking the time to help. This guide explains how to ask questions, report bugs, set up the repository and get a pull request merged.

## Welcome, and what to expect

nookdb is maintained by one person, Ömer Arslan ([@omerarslan0](https://github.com/omerarslan0)), under the Nookwright organization. That shapes how things work:

- **Bug reports, documentation fixes and pull requests are all welcome.** A typo fix is a real contribution.
- **For a larger change, open an issue first.** A new feature, a new API or a big refactor is easier to agree on before you write the code, and it saves you from work that might not be merged.
- **Reviews usually happen within a few days.** Sometimes it takes longer. If your pull request has had no reply after a week, leave a comment on it.

## Code of conduct

Everyone taking part in this project is expected to follow the [Code of Conduct](./CODE_OF_CONDUCT.md). To report a problem, email [nookwright@proton.me](mailto:nookwright@proton.me).

## Questions, bugs, ideas and security

- **Questions and ideas:** use [GitHub Discussions](https://github.com/nookwright/nookdb/discussions). The [documentation](https://nookdb.js.org) may already have the answer.
- **Bugs:** open an issue with the [bug report template](https://github.com/nookwright/nookdb/issues/new/choose).
- **Feature requests:** open an issue with the feature request template from the same page.
- **Security problems:** do not open a public issue. Report them privately as described in [SECURITY.md](./SECURITY.md).

## Writing a good bug report

A bug that can be reproduced usually gets fixed quickly. Please include:

- the nookdb version, and the versions of any `@nookdb/*` packages you use
- your operating system and CPU architecture (for example Windows 11 x64, macOS 15 arm64)
- your Node.js version, and your Electron or Tauri version if you use one
- a minimal reproduction: the smallest schema and code that shows the problem, ideally a few lines or a small repository
- what you expected to happen, and what happened instead (with the full error message and stack trace)

## Where to start

If you want to help but don't know where to begin, look at issues labelled [`good first issue`](https://github.com/nookwright/nookdb/labels/good%20first%20issue) or [`help wanted`](https://github.com/nookwright/nookdb/labels/help%20wanted). Leave a comment on the issue before you start, so two people don't work on the same thing.

Improving the docs is also a good first step: if something confused you, it probably confuses others too.

## Development setup

### Prerequisites

- **Node.js 22 or newer.**
- **pnpm**, at the version pinned in `package.json` (`packageManager`). Run `corepack enable` once and Corepack picks it up.
- **Rust**, installed with [rustup](https://rustup.rs/). The version is pinned in `rust-toolchain.toml`, and rustup installs it the first time you run `cargo` in the repository.
- **cargo-nextest**, because `pnpm test` runs the Rust tests with it:

  ```sh
  cargo install cargo-nextest --locked
  ```

- **On Linux, for the Tauri plugin only:** the WebKitGTK development packages. On Debian or Ubuntu:

  ```sh
  sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev
  ```

### Commands

1. `pnpm install`: bootstraps the workspace
2. `pnpm build:napi:debug`: builds the native binding for your platform (a debug build, faster to compile)
3. `pnpm build:ts`: builds the TypeScript packages (`pnpm build` does steps 2 and 3 with a release binding)
4. `pnpm test`: runs the full test suite (Rust + JS)
5. `pnpm lint`: runs all lints (must be clean before commit)
6. `pnpm check`: runs exactly what CI runs; must pass before opening a PR

`pnpm format` formats Rust and everything Prettier handles; `pnpm format:check` checks without writing.

## Project structure

- `crates/nookdb-core`: pure Rust database engine
- `crates/nookdb-napi`: NAPI-rs binding (produces the `.node` artifact)
- `crates/tauri-plugin-nookdb`: Tauri plugin (Rust side)
- `packages/nookdb`: main npm package (TypeScript surface + loader)
- `packages/electron`: multi-window bridge for Electron (`@nookdb/electron`)
- `packages/tauri`: Tauri client (`@nookdb/tauri`)
- `packages/react`, `vue`, `svelte`, `solid`: live-query helpers for each framework
- `packages/cli`, `studio`, `mcp`: command-line tool, Studio browser and MCP server
- `examples/`: small example apps (Electron, Tauri, and a sehawq.db v5 migration script)
- `benchmarks/`: comparisons with `better-sqlite3` and SQLite FTS5
- `fuzz/`: fuzz targets for the core
- `docs/`: documentation site and landing page

### How a feature usually flows through the layers

Most features start at the bottom and work their way up:

1. **`crates/nookdb-core`**: storage, queries, validation and transactions live here, in plain Rust.
2. **`crates/nookdb-napi`**: exposes the core to Node.js through NAPI-rs.
3. **`packages/nookdb`**: the typed TypeScript API on top of the binding (schema DSL, collections, live queries).
4. **`packages/electron`**, and **`packages/tauri`** with **`crates/tauri-plugin-nookdb`**: carry the API across the process boundary, so renderers and webviews can use it.
5. **Framework helpers** (`packages/react`, `vue`, `svelte`, `solid`) and tools (`packages/cli`, `studio`, `mcp`): build on the layers above.

Not every change touches every layer, but a new query feature, for example, usually needs work in the core, the binding, the TypeScript API and the bridges.

## Tests

| What                          | Where                                       | How to run                                                                                |
| ----------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Rust unit tests               | next to the code in `crates/*/src`          | `pnpm test:rust` (runs `cargo nextest`)                                                   |
| Rust integration tests        | `crates/nookdb-core/tests/`                 | `pnpm test:rust`                                                                          |
| Crash safety (kill mid-write) | `crates/nookdb-core/tests/crash_safety.rs`  | `cargo nextest run -p nookdb-core --test crash_safety`                                    |
| Tauri plugin                  | `crates/tauri-plugin-nookdb/tests/`         | `cargo test --manifest-path crates/tauri-plugin-nookdb/Cargo.toml`                        |
| TypeScript (vitest)           | `packages/*/src/__tests__/`, per package    | `pnpm test:ts`, or `pnpm --filter <package> test`                                         |
| Electron end-to-end           | `packages/electron/tests/e2e/` (Playwright) | `pnpm --filter @nookdb/electron test:e2e` (Linux needs xvfb)                              |
| Fuzzing                       | `fuzz/fuzz_targets/`                        | `cd fuzz && cargo +nightly fuzz run <target>` (needs `cargo install cargo-fuzz --locked`) |

The Tauri plugin is not part of the Cargo workspace, so `pnpm test` does not run its tests; run them with the command above when you change it.

What to add:

- **A bug fix:** first write a test that fails because of the bug, then fix it. The test stays, so the bug cannot come back.
- **A feature:** tests for the new behaviour at each layer it touches, including the error cases, and type tests for any new public TypeScript API.

## Docs and the website

- **Run the docs locally:** `pnpm --filter @nookdb/docs dev`. `pnpm --filter @nookdb/docs build` makes a production build in `docs/dist`.
- **Docs pages** live in `docs/src/content/docs`, as Markdown and MDX.
- **The landing page** is `docs/public/index.html`, plain HTML. Its Turkish version, `docs/public/tr/index.html`, is generated: never edit it by hand. After changing the English page, run:

  ```sh
  node docs/landing/tools/build-tr.cjs
  ```

  If you added or changed English text, add or adjust the matching `[English, Turkish]` phrase pair in `docs/landing/tools/build-tr.cjs`. The script stops and names any English phrase it can no longer find. [`docs/landing/README.md`](../docs/landing/README.md) has the details.

## Pull requests

- **Keep it small and focused.** One fix or one feature per pull request is easier to review and quicker to merge.
- **Fill in the [pull request template](./PULL_REQUEST_TEMPLATE.md).**
- **`pnpm check` must pass.** It runs exactly what CI runs.
- **Add a line to `CHANGELOG.md` under `## [Unreleased]`** for any change a user would notice (see below).
- **Don't change version numbers.**
- **If your pull request waits,** ping it with a comment after a week.

### Commit style

Conventional commits:

- `feat(scope): description`: new feature
- `fix(scope): description`: bug fix
- `chore(scope): description`: tooling, deps, refactor
- `docs(scope): description`: documentation
- `test(scope): description`: test additions/changes
- `ci(scope): description`: CI changes

Scopes: `core`, `napi`, `nookdb`, `electron`, `tauri`, `react`, `vue`, `svelte`, `solid`, `cli`, `studio`, `mcp`, `docs`, or repo-root chores can omit scope.

### Code standards

- **Rust:** `cargo fmt`, `cargo clippy -- -D warnings`, target ≥85% line coverage in `nookdb-core`.
- **TypeScript:** strict mode, type tests for the public API, target ≥80% line coverage.
- **Tests first.** TDD is the default; write the failing test before the implementation.
- **Dependencies:** `cargo deny check` (install with `cargo install cargo-deny --locked`) checks the Rust dependencies for known vulnerabilities and licenses we cannot ship, using the rules in `deny.toml`. CI runs it weekly and whenever a lockfile changes.
- **No `unsafe` in `nookdb-core`** (enforced via `unsafe_code = "forbid"`). `nookdb-napi` is the only crate allowed `unsafe`, and only where `napi-rs` requires it.

### Apple CI and dependency updates

A full run requests three Apple Silicon runners and one Intel Mac. The native desktop builds keep their own jobs. The mobile Rust job checks both Apple targets, even when the first check fails. The simulator job shares toolchain setup and workspace builds across Tauri 2 and the Tauri 3 preview. Each step gets a clean iPhone clone and runs the React app, WebView persistence and transaction tests, and unsigned device build. A failure in either version fails the job. Expand the individual steps to identify the affected version.

If GitHub reports that a hosted runner was never acquired, rerun only failed jobs. Check the logs before retrying a build or test failure. Use **Full CI** for a release candidate.

Dependabot groups weekly npm, Cargo and GitHub Actions version updates in one PR. Review major changes to the supported Node types, Solid, TypeScript, Commander and Rust dependencies separately. Security updates can arrive independently. If a grouped update breaks compatibility, isolate the offending change and rerun the checks on the remaining updates.

### Versions and the changelog

Pull requests never change version numbers. Leave every `package.json` and `Cargo.toml` version as it is, and instead add one line to `CHANGELOG.md` under `## [Unreleased]`, in the section that fits: `Added`, `Changed`, `Fixed` or `Security`.

Releases are cut by the maintainer from what has collected under `Unreleased`, following [semantic versioning](https://semver.org):

- **Patch (2.0.x)**: bug fixes only.
- **Minor (2.x.0)**: new features that do not break existing code. Features wait on `main` until there is a meaningful set to ship together, so a merged feature may take a while to reach npm.
- **Major**: breaking changes, kept rare.

## License

nookdb is released under the [MIT license](../LICENSE). By contributing, you agree that your contributions are released under the same license. There is no contributor license agreement (CLA) to sign.
