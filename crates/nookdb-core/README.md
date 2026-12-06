# nookdb-core

The storage engine behind [nookdb](https://nookdb.pages.dev/), a schema-first, reactive, local-first database for Electron and Tauri desktop apps.

`nookdb-core` is plain Rust with no Node.js dependency. It keeps documents in [redb](https://www.redb.org/) with ACID transactions and an fsync on every commit, and it is tested by killing the process mid-write. Indexes, queries, the change feed, full-text search, the change log, attachments and encryption at rest live here.

Most apps do not use this crate directly:

- **Electron / Node.js:** install [`nookdb`](https://www.npmjs.com/package/nookdb) from npm. It loads this engine through a NAPI-rs binding and adds the schema DSL, typed queries, `live()` and the Electron bridge.
- **Tauri 2:** add [`tauri-plugin-nookdb`](https://crates.io/crates/tauri-plugin-nookdb) to the app and [`@nookdb/tauri`](https://www.npmjs.com/package/@nookdb/tauri) to the webview.

Documentation: <https://nookdb.pages.dev/>. Source and issues: <https://github.com/nookwright/nookdb>.

## License

MIT
