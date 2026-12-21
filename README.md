<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/nookdb-mark-dark.png" />
    <img src="./.github/assets/nookdb-mark.png" alt="nookdb" width="112" />
  </picture>
</p>

<h1 align="center">nookdb</h1>

<p align="center"><b>A database for Electron and Tauri apps. One file on the user's computer, a typed schema, and live queries that keep every window up to date, without writing IPC code.</b></p>

<p align="center">
  <a href="https://www.npmjs.com/package/nookdb"><img src="https://img.shields.io/npm/v/nookdb.svg?label=nookdb" alt="npm version" /></a>
  <a href="https://crates.io/crates/nookdb-core"><img src="https://img.shields.io/crates/v/nookdb-core.svg?label=nookdb-core" alt="crates.io version" /></a>
  <a href="https://github.com/nookwright/nookdb/actions/workflows/ci.yml"><img src="https://github.com/nookwright/nookdb/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/nookwright/nookdb/actions/workflows/build-matrix.yml"><img src="https://github.com/nookwright/nookdb/actions/workflows/build-matrix.yml/badge.svg" alt="Build Matrix" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT" /></a>
</p>

<p align="center">
  Supported by&nbsp;
  <a href="https://www.todesktop.com/"><img src="./.github/assets/todesktop.png" width="24" height="24" align="center" alt="" />&nbsp;<strong>ToDesktop</strong></a>
</p>

Define your schema once and types, validation, queries and live updates flow from it. In Electron, renderers talk to the database directly, with no IPC code to write; in Tauri, the webview does the same through a Rust plugin. Durability comes from a Rust core on [redb](https://www.redb.org/), loaded into Node with NAPI-rs.

> **2.0.** The public API follows semver. Coming from 1.x? Read [Upgrading from 1.x](https://nookdb.js.org/guides/upgrading-to-2/) first.

## See it

Two windows of the same app share one database file. Tick a to-do in one and the other updates on its own; neither window has IPC code.

<p align="center">
  <img src="./.github/assets/demo-window-1.png" alt="Window 1 of the to-do example, with the first item ticked" width="49%" />
  <img src="./.github/assets/demo-window-2.png" alt="Window 2 of the same app, showing the same ticked item" width="49%" />
</p>

[Studio](https://nookdb.js.org/guides/studio/) lets you look inside the file while you develop: browse and edit documents, see how a query runs, and follow the change log.

<p align="center">
  <img src="./.github/assets/studio.webp" alt="nookdb Studio showing the todos collection of a demo database" width="100%" />
</p>

## Why nookdb?

- **Schema-first.** Define your data once; types, validation and indexes flow from one source. Zod and Valibot schemas work too, via `s.from()`.
- **Reactive by default.** `live()`, `liveOne()`, `liveCount()`, `liveAggregate()` and `liveSearch()` keep a query current and emit only when its result changes.
- **Multi-process built in.** Electron renderers use the same typed API as the main process, transactions included, and get only the collections you allow. Tauri webviews get the same API through `tauri-plugin-nookdb`.
- **Rust-powered durability.** ACID transactions on redb, an fsync on every commit, tested by killing the process mid-write.
- **More than a key-value store.** Relations with `include`, aggregations, full-text search (Turkish-aware), a change log with undo / redo, file attachments and encryption at rest, all in the core.

## When not to use nookdb

nookdb is for the data a desktop app keeps about itself. It is deliberately small. Pick something else when:

- **You need SQL:** joins across any fields, ad-hoc reports, nested data. nookdb has links and totals, not a query language. Use [better-sqlite3](https://github.com/WiseLibs/better-sqlite3).
- **Your app is a website or a PWA,** not a desktop app. Use [Dexie](https://dexie.org/).
- **Data must sync between devices or to a server,** out of the box. Use [RxDB](https://rxdb.info/).
- **You count very large collections constantly.** See the [benchmarks](./benchmarks/).

## Status

**Stable, 2.0.0.** [CHANGELOG.md](./CHANGELOG.md) lists what each release changed. Prebuilt native binaries ship for 7 targets: Linux x64 (glibc and musl) and arm64 (glibc), macOS x64 and arm64, Windows x64 and arm64. Requires **Node 22+** (Electron 28+ for the Electron bridge, Tauri 2 for the Tauri plugin).

## Docs & examples

- **Documentation:** <https://nookdb.js.org> (built from `docs/`). Start with the [quick start](https://nookdb.js.org/quick-start/).
- **Upgrading from 1.x:** [guide](https://nookdb.js.org/guides/upgrading-to-2/), with before and after code for every breaking change.
- **Example apps:**
  - [`examples/electron-todo`](./examples/electron-todo/): minimal CRUD + reactive `live()`
  - [`examples/electron-notes`](./examples/electron-notes/): two windows, live updates and full-text search
  - [`examples/tauri-todo`](./examples/tauri-todo/): Tauri 2 + Vite + React
- **Benchmarks:** [`benchmarks/`](./benchmarks/), head-to-head against `better-sqlite3` (and SQLite FTS5 for search)
- **Migrating from sehawq.db v5:** [docs page](https://nookdb.js.org/guides/migrating-from-sehawq-v5/) + [example script](./examples/migrate-from-sehawq-v5/)

## Install

```sh
npm install nookdb
```

Companion packages (install as needed):

```sh
npm install @nookdb/electron   # Electron bridge: /main, /preload, /renderer, /utility
npm install @nookdb/tauri      # Tauri 2 webview client (with the tauri-plugin-nookdb crate)
npm install @nookdb/react      # useLive and useUndo for React
npm install @nookdb/vue        # useLive and useUndo for Vue
npm install @nookdb/svelte     # liveStore and undoStore for Svelte 4 and 5
npm install @nookdb/solid      # createLive and createUndo for Solid
npm install -D @nookdb/cli     # nookdb backup | restore | migrate | inspect | export | import | studio | mcp
npm install -D @nookdb/studio  # browse and edit a database while you develop
npx -y @nookdb/mcp ./app.db    # MCP server: query a database file from an MCP client
```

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
      visits: s.number().int().default(0),
    })
    .uniqueIndex('email')
    .index('role'),
};

const db = await open('./app.db', { schema }); // or open(':memory:', { schema }) in tests

await db.users.insert({ id: 'u1', email: 'ali@example.com', role: 'admin' });
await db.users.update({ id: 'u1' }, { $inc: { visits: 1 } }); // atomic, in the core

const admins = await db.users.find({ role: 'admin' }, { sort: { email: 'asc' } });
//    ^? { id: string; email: string; role: 'admin' | 'user'; visits: number }[]

db.close();
```

`db.users` is fully typed from the schema: `find` / `findOne` / `count` / `aggregate` / `search` / `insert` / `insertMany` / `update` / `upsert` / `delete` and the live queries infer their argument and return shapes from the `s.*` chain. The Rust core is the authoritative validator.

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

A live query emits a snapshot after each commit that changes its result, and nothing when a commit leaves the result as it was. `liveOne(id)`, `liveCount(filter)`, `liveAggregate(spec)` and `liveSearch(query)` work the same way.

### React: `useLive`

```tsx
import { useLive } from '@nookdb/react';

function AdminList({ db }) {
  const admins = useLive(() => db.users.live({ role: 'admin' }), [db]);
  return (
    <ul>
      {admins.map((u) => (
        <li key={u.id}>{u.email}</li>
      ))}
    </ul>
  );
}
```

### Vue, Svelte and Solid

```ts
const { data: admins } = useLive(() => db.users.live({ role: 'admin' })); // @nookdb/vue
const admins = liveStore(() => db.users.live({ role: 'admin' })); // @nookdb/svelte
const [admins] = createLive(() => db.users.live({ role: 'admin' })); // @nookdb/solid
```

Each helper disposes the query when the component goes away and rebuilds it when a value it reads changes. See the [Vue](https://nookdb.js.org/guides/vue/), [Svelte](https://nookdb.js.org/guides/svelte/) and [Solid](https://nookdb.js.org/guides/solid/) guides.

### Electron multi-process

The renderer uses the same `db.users.find(...)` / `db.users.live(...)` shape as the main process, with no IPC code and no manual serialization.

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

await db.transaction(async (tx) => {
  await tx.users.update({ id: 'u1' }, { role: 'user' });
  await tx.users.insert({ email: 'new@example.com', role: 'admin' });
}); // all or nothing
```

A schema handshake rejects a renderer whose schema differs from the main process's at connect time (`NookSchemaError`). Every renderer operation goes through an `Authorizer`; without one, `openHost` refuses them all. `openUtilityHost` from `@nookdb/electron/utility` runs the same host in an Electron utility process. See the [Electron bridge guide](https://nookdb.js.org/guides/electron-bridge/).

### Tauri

```rust
// src-tauri/src/main.rs
tauri::Builder::default()
    .plugin(tauri_plugin_nookdb::Builder::new().path("app.db").build())
```

```ts
// src/main.ts
import { connectNook } from '@nookdb/tauri';
import { schema } from './schema'; // built with `s` from 'nookdb/schema'

const db = await connectNook({ schema });
const admins = await db.users.find({ role: 'admin' });
```

See the [Tauri guide](https://nookdb.js.org/guides/tauri/) for permissions, collection scopes and what the plugin does not support yet.

### CLI: `nookdb`

```
nookdb backup ./app.db ./snapshot.nbkp
nookdb restore ./snapshot.nbkp ./app.db --allow-overwrite
nookdb migrate run ./app.db --migrations ./dist/migrations.js
nookdb export ./app.db --collection users --out users.csv
nookdb import ./app.db users.csv --collection users --schema ./dist/schema.js
nookdb studio ./app.db --schema ./dist/schema.js
nookdb inspect ./app.db
```

## Packages

| Package                       | Purpose                                                                                      |
| ----------------------------- | -------------------------------------------------------------------------------------------- |
| `nookdb`                      | Core TypeScript API: schema, queries, live queries, transactions                             |
| `@nookdb/electron`            | Electron bridge: `/main`, `/preload`, `/renderer`, `/utility`                                |
| `@nookdb/tauri`               | Tauri 2 webview client, used with the `tauri-plugin-nookdb` crate                            |
| `@nookdb/react`               | `useLive` and `useUndo` for React                                                            |
| `@nookdb/vue`                 | `useLive` and `useUndo` for Vue                                                              |
| `@nookdb/svelte`              | `liveStore` and `undoStore` for Svelte 4 and 5                                               |
| `@nookdb/solid`               | `createLive` and `createUndo` for Solid                                                      |
| `@nookdb/cli`                 | `nookdb` CLI: `backup`, `restore`, `migrate`, `inspect`, `export`, `import`, `studio`, `mcp` |
| `@nookdb/studio`              | Development tool to browse, filter, edit and explain a database                              |
| `@nookdb/mcp`                 | MCP server: query a database file from an MCP client, read-only by default                   |
| `nookdb-core` (crate)         | The Rust storage engine                                                                      |
| `tauri-plugin-nookdb` (crate) | The Tauri 2 plugin that runs the core in the app process                                     |

## Development

Prerequisites: Node 22+, pnpm 10 (pinned via `packageManager`; run `corepack enable`), Rust (pinned in `rust-toolchain.toml`; **MSRV 1.85** for `nookdb-core`, 1.92 for `tauri-plugin-nookdb`).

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

## Sponsor nookdb

I maintain nookdb in my spare time. If it saves you time building an app, you can [sponsor me on GitHub](https://github.com/sponsors/omerarslan0). Your support helps cover development tools and gives me more time to test releases across platforms, fix bugs, and work on [Tauri mobile support](https://github.com/nookwright/nookdb/issues/45).

## About Nookwright

nookdb is the first product by **Nookwright**. More developer tools in the family are coming.

## License

MIT © Ömer Arslan and the nookdb contributors.
