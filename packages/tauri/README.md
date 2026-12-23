<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/tauri

[nookdb](https://nookdb.js.org/) in a Tauri webview. Pairs with the
[`tauri-plugin-nookdb`](https://crates.io/crates/tauri-plugin-nookdb) crate,
which runs the nookdb core in the app process.

`connectNook()` returns the same typed handle `open()` returns in Node:
collections, live queries, transactions, migrations, the change log and undo.
Live queries are `LiveQuery` objects, so `@nookdb/react`, `@nookdb/vue`,
`@nookdb/svelte` and `@nookdb/solid` work unchanged.

Upgrade `nookdb` and `@nookdb/tauri` together. Mutation filters must be checked before the client serializes them, since JSON drops undefined fields.

## Install

```sh
npm install @nookdb/tauri nookdb @tauri-apps/api@2
cargo add tauri-plugin-nookdb   # in src-tauri
```

Requires `nookdb ^2.0.0`. The default setup above targets Tauri 2.
For a Tauri 3 preview app, use the local Rust plugin in
`crates/tauri-plugin-nookdb-v3` as a Cargo path dependency and run
`npm install --save-exact @tauri-apps/api@3.0.0-alpha.4`. This is the only
Tauri 3 prerelease covered by the client peer range. Both versions run the
same client tests with Tauri's official IPC mocks and real `Channel` objects.

## Setup

```rust
// src-tauri/src/main.rs
tauri::Builder::default()
    .plugin(tauri_plugin_nookdb::Builder::new().path("app.db").build())
```

```json
// src-tauri/capabilities/default.json
{ "identifier": "default", "windows": ["main"], "permissions": ["core:default", "nookdb:default"] }
```

```ts
import { connectNook } from '@nookdb/tauri';
import { s } from 'nookdb/schema';

const schema = {
  todos: s.collection({ id: s.id(), title: s.string(), done: s.boolean().default(false) }),
};

const db = await connectNook({ schema, undo: true });
await db.todos.insert({ title: 'Try nookdb' });
const open = db.todos.live({ done: false }); // LiveQuery
await db.transaction(async (tx) => {
  await tx.todos.update({ done: false }, { done: true });
});
```

`connectNook` takes `{ schema, migrations?, changeLog?, undo? }`; the database path is set in Rust on the plugin `Builder` (relative to the app data directory, or `.in_memory()`).

Errors are the `Nook*Error` classes from `nookdb`; a command the window's
capability does not grant, or a collection outside its `nookdb:scope`, throws
`NookForbiddenError` (exported here).

## Docs

- Tauri guide (permissions, scopes, migrations, differences from Electron): https://nookdb.js.org/guides/tauri/
- Plugin crate: [`tauri-plugin-nookdb`](https://crates.io/crates/tauri-plugin-nookdb)
- Example app: [`examples/tauri-todo`](https://github.com/nookwright/nookdb/tree/main/examples/tauri-todo)

## License

MIT
