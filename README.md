<p align="center">
  <img src="./.github/assets/nookdb-logo.png" alt="NookDB" width="128" />
</p>

<h1 align="center">NookDB</h1>

<p align="center"><b>A database in Electron means <code>better-sqlite3</code> + hand-written IPC + hand-rolled reactivity. NookDB gives you all three in one API.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/nookdb"><img src="https://img.shields.io/npm/v/nookdb.svg?label=nookdb" alt="npm version" /></a>
  <a href="https://github.com/nookwright/nookdb/actions/workflows/ci.yml"><img src="https://github.com/nookwright/nookdb/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/nookwright/nookdb/actions/workflows/build-matrix.yml"><img src="https://github.com/nookwright/nookdb/actions/workflows/build-matrix.yml/badge.svg" alt="Build Matrix" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
</p>

Define your schema once and types, queries, and live updates flow from it. The renderer talks to the database directly — no IPC code to write. Durability comes from a Rust core (redb) exposed to Node via NAPI-rs, with first-class multi-process support (Electron main ↔ renderer) out of the box.

> **1.1.0 released.** The public API is stable. Breaking changes follow semver.

## Why NookDB?

- **Schema-first.** Define your data once; types, validation, and indexes flow from one source.
- **Reactive by default.** Every query has a `.live()` variant. UI stays in sync with the database.
- **Multi-process built in.** Electron renderers use the same API as the main process via a typed proxy — no IPC code.
- **Rust-powered durability.** ACID transactions on `redb`. fsync where it matters.

## Status

**Stable.** The public API follows semver; [CHANGELOG.md](./CHANGELOG.md) lists what each release changed. Included: storage on redb (ACID, crash-tested with kill -9), the schema & query DSL, reactive `live()`, the Electron multi-process bridge, the `nookdb` CLI, and backup/restore. Prebuilt native binaries ship for Windows, macOS and Linux on x64 and arm64.


## Docs & examples

- **Documentation:** <https://nookdb.pages.dev> (built from `docs/`)
- **Example apps:**
  - [`examples/electron-todo`](./examples/electron-todo/) — minimal CRUD + reactive `live()`
  - [`examples/electron-notes`](./examples/electron-notes/) — two-window reactive showcase
- **Benchmarks:** [`benchmarks/`](./benchmarks/) — head-to-head against `better-sqlite3`
- **Migrating from sehawq.db v5:** [docs page](https://nookdb.pages.dev/guides/migrating-from-sehawq-v5/) + [example script](./examples/migrate-from-sehawq-v5/)

## Install

```bash
pnpm add nookdb
# or
npm install nookdb
```

Companion packages (install as needed):

```bash
pnpm add @nookdb/react      # useLive hook for React
pnpm add @nookdb/vue        # useLive composable for Vue
pnpm add @nookdb/svelte     # liveStore for Svelte 4 and 5
pnpm add @nookdb/solid      # createLive for Solid
pnpm add @nookdb/electron   # main / preload / renderer bridge
pnpm add -D @nookdb/cli     # nookdb backup | restore | migrate | inspect | mcp
npx -y @nookdb/mcp ./app.db # MCP server: query a database from an MCP client
```

Prebuilt native binaries ship for Linux x64 (glibc + musl) and arm64 (glibc), macOS x64/arm64, and Windows x64/arm64. Requires **Node 22+**.

## Quick start

### Define a schema and query

```ts
import { open, s } from 'nookdb';

const schema = {
  users: s
    .collection({
      id: s.id(),
      email: s.string().email(),
      role: s.enum(['admin', 'user'] as const),
    })
    .uniqueIndex('email')
    .index('role'),
};

const db = await open('./app.db', { schema });

await db.users.insert({ id: 'u1', email: 'ali@example.com', role: 'admin' });

const admins = await db.users.find({ role: 'admin' });
//    ^? { id: string; email: string; role: 'admin' | 'user' }[]

db.close();
```

`db.users` is fully typed from the schema — `find`/`findOne`/`count`/`delete`/`insert` and `live` all infer their argument and return shapes from the `s.*` chain. The Rust core is the authoritative validator.

### Reactive: `live()`

```ts
const lq = db.users.live({ role: 'admin' });

const off = lq.subscribe((admins) => {
  console.log('admins:', admins.length);
});

// Async iterator form:
for await (const admins of db.users.live({ role: 'admin' })) {
  render(admins);
}

lq.dispose();
off();
```

`LiveQuery<T>` emits a snapshot on every committed write that touches a matching document. The post-commit notifier coalesces rapid commits so subscribers only see the final state.

### React: `useLive`

```tsx
import { useLive } from '@nookdb/react';

function AdminList({ db }) {
  const admins = useLive(() => db.users.live({ role: 'admin' }), [db]);
  return <ul>{admins.map((u) => <li key={u.id}>{u.email}</li>)}</ul>;
}
```

### Vue, Svelte and Solid

```ts
const { data: admins } = useLive(() => db.users.live({ role: 'admin' }));      // @nookdb/vue
const admins = liveStore(() => db.users.live({ role: 'admin' }));             // @nookdb/svelte
const [admins] = createLive(() => db.users.live({ role: 'admin' }));          // @nookdb/solid
```

Each helper disposes the query when the component goes away and rebuilds it when a value it reads changes. See the [Vue](https://nookdb.pages.dev/guides/vue/), [Svelte](https://nookdb.pages.dev/guides/svelte/) and [Solid](https://nookdb.pages.dev/guides/solid/) guides.

### Electron multi-process

The renderer uses the same `db.users.find(...)` / `db.users.live(...)` shape as the main process — no IPC code, no manual serialization.

```ts
// main.ts
import { allowCollections, openHost } from '@nookdb/electron/main';
import { schema } from './shared/schema';

const host = await openHost('./app.db', { schema, authorizer: allowCollections(['users']) });
host.attach(win); // once per window
```

```ts
// preload.ts
import { ipcRenderer } from 'electron';
import { exposeNookBridge } from '@nookdb/electron/preload';

exposeNookBridge(ipcRenderer);
```

```ts
// renderer.ts
import { connectNook } from '@nookdb/electron/renderer';
import { schema } from './shared/schema';

const db = await connectNook({ schema });
const admins = await db.users.find({ role: 'admin' });
for await (const list of db.users.live({ role: 'admin' })) render(list);
```

A schema handshake rejects a renderer whose schema differs from the main process's at connect time (throws `NookSchemaError`). Every renderer operation goes through an `Authorizer`; without one, `openHost` refuses them all — see the [Electron bridge guide](https://nookdb.pages.dev/guides/electron-bridge/).

### CLI: `nookdb`

```
nookdb backup ./app.db ./snapshot.nbkp
nookdb restore ./snapshot.nbkp ./app.db --allow-overwrite
nookdb migrate status ./app.db
nookdb migrate up ./app.db --versions 1,2,3
nookdb inspect ./app.db
```

## Packages

| Package             | Purpose                                                   |
| ------------------- | --------------------------------------------------------- |
| `nookdb`            | Core TypeScript API (schema, queries, reactive)           |
| `@nookdb/react`     | `useLive` hook for React                                  |
| `@nookdb/vue`       | `useLive` composable for Vue                              |
| `@nookdb/svelte`    | `liveStore` for Svelte 4 and 5                            |
| `@nookdb/solid`     | `createLive` for Solid                                    |
| `@nookdb/electron`  | Multi-process bridge — `/main`, `/preload`, `/renderer`   |
| `@nookdb/cli`       | `nookdb` CLI — `backup`, `restore`, `migrate`, `inspect`, `mcp` |
| `@nookdb/mcp`       | MCP server — query a database from an MCP client, read-only by default |

## Development

Prerequisites: Node 22+, pnpm 10 (pinned via `packageManager`; run `corepack enable`), Rust (pinned in `rust-toolchain.toml`; **MSRV 1.78**).

```bash
pnpm install
pnpm build         # builds NAPI binding + TS packages
pnpm test          # runs Rust + JS tests
pnpm lint          # runs all lints
pnpm check         # everything CI runs (fmt, clippy, tests, build, lint)
```

Playwright Electron E2E (Linux requires xvfb):

```bash
pnpm --filter @nookdb/electron test:e2e
```

See [CONTRIBUTING.md](.github/CONTRIBUTING.md) for details.

## About Nookwright

NookDB is the first product by **Nookwright** — more developer tools in the family to come.

## License

MIT © Nookwright contributors.
