# Contributing to nookdb

Thanks for your interest! Bug reports, documentation fixes and pull requests are welcome. For a larger change, open an issue first so we can agree on the approach before you spend time on it. Every pull request must pass `pnpm check`, which runs exactly what CI runs.

## Repo Layout

- `crates/nookdb-core` — pure Rust database engine
- `crates/nookdb-napi` — NAPI-rs binding (produces the `.node` artifact)
- `crates/tauri-plugin-nookdb` — Tauri plugin (Rust side)
- `packages/nookdb` — main npm package (TypeScript surface + loader)
- `packages/electron` — multi-window bridge for Electron (`@nookdb/electron`)
- `packages/tauri` — Tauri client (`@nookdb/tauri`)
- `packages/react`, `vue`, `svelte`, `solid` — live-query helpers for each framework
- `packages/cli`, `studio`, `mcp` — command-line tool, Studio browser and MCP server
- `docs/` — documentation site and landing page

## Dev Workflow

Prerequisites: Node 22+, pnpm (version pinned in `package.json` `packageManager`; `corepack enable` picks it up), Rust (version pinned in `rust-toolchain.toml`; rustup installs it on first use).

1. `pnpm install` — bootstraps the workspace
2. `pnpm build:napi:debug` — builds the native binding for your platform
3. `pnpm test` — runs the full test suite (Rust + JS)
4. `pnpm lint` — runs all lints (must be clean before commit)
5. `pnpm check` — runs exactly what CI runs; must pass before opening a PR

## Commit Style

Conventional commits:

- `feat(scope): description` — new feature
- `fix(scope): description` — bug fix
- `chore(scope): description` — tooling, deps, refactor
- `docs(scope): description` — documentation
- `test(scope): description` — test additions/changes
- `ci(scope): description` — CI changes

Scopes: `core`, `napi`, `nookdb`, `electron`, `tauri`, `react`, `vue`, `svelte`, `solid`, `cli`, `studio`, `mcp`, `docs`, or repo-root chores can omit scope.

## Code Standards

- **Rust:** `cargo fmt`, `cargo clippy -- -D warnings`, target ≥85% line coverage in `nookdb-core`.
- **TypeScript:** strict mode, type tests for the public API, target ≥80% line coverage.
- **Tests first.** TDD is the default; write the failing test before the implementation.
- **No `unsafe` in `nookdb-core`** (enforced via `unsafe_code = "forbid"`). `nookdb-napi` is the only crate allowed `unsafe`, and only where `napi-rs` requires it.

## Versions and the changelog

Pull requests never change version numbers. Leave every `package.json` and `Cargo.toml` version as it is, and instead add one line to `CHANGELOG.md` under `## [Unreleased]`, in the section that fits: `Added`, `Changed`, `Fixed` or `Security`.

Releases are cut by the maintainer from what has collected under `Unreleased`, following [semantic versioning](https://semver.org):

- **Patch (2.0.x)** — bug fixes only.
- **Minor (2.x.0)** — new features that do not break existing code. Features wait on `main` until there is a meaningful set to ship together, so a merged feature may take a while to reach npm.
- **Major** — breaking changes, kept rare.

## Reporting Issues

GitHub Issues. Include: platform, Node version, pnpm version, Rust version (`rustc --version`), minimal reproduction.
