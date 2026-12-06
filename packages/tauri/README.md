# @nookdb/tauri

[nookdb](https://nookdb.pages.dev/) in a Tauri 2 webview. Pairs with the
[`tauri-plugin-nookdb`](https://crates.io/crates/tauri-plugin-nookdb) crate,
which runs the nookdb core in the app process.

`connectNook()` returns the same typed handle `open()` returns in Node:
collections, live queries, transactions, migrations, the change log and undo.
Live queries are `LiveQuery` objects, so `@nookdb/react`, `@nookdb/vue`,
`@nookdb/svelte` and `@nookdb/solid` work unchanged.

```sh
pnpm add @nookdb/tauri nookdb @tauri-apps/api
cargo add tauri-plugin-nookdb   # in src-tauri
```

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

Errors are the `Nook*Error` classes from `nookdb`; a command the window's
capability does not grant, or a collection outside its `nookdb:scope`, throws
`NookForbiddenError` (exported here).

Guide (permissions, scopes, migrations, differences from Electron):
<https://nookdb.pages.dev/guides/tauri/>

## License

MIT
