# Changelog

All notable changes to NookDB are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **`host.attach(win)` in `@nookdb/electron/main`.** Connecting a window used to take the same block every time: create a `MessageChannelMain`, pass one end to `connectPort`, and post the other to the page after it loads. `attach` does it in one call and also handles what that block missed: a reloaded or navigated page gets a fresh port (the old port is dropped, releasing its live subscriptions), a window that has already loaded is connected at once, and a destroyed window is disconnected. It returns a function that disconnects early, and `host.close()` detaches every attached window. `connectPort` is unchanged. The examples now use `attach`.
- **Transaction reads accept `sort` / `limit` / `offset`.** Inside `db.transaction`, `find`, `findOne` and `count` take the same options object as outside a transaction, and the results still include the transaction's own writes.
- **`nookdb/schema`, a browser-safe entry.** It has the `s` builder, `toDescriptor`, the error classes, `LiveQuery`, `idFieldOf` and the collection types, and imports no Node.js built-ins and not the native binding loader. Use it for schema modules shared with an Electron renderer: `import { s } from 'nookdb/schema'`. Error classes are shared with the main `nookdb` entry, so `instanceof` works across both.
- **`allowCollections([...])` in `@nookdb/electron/main`.** A ready-made authorizer that allows every operation on the listed collections and refuses the rest: `openHost(path, { schema, authorizer: allowCollections(['todos']) })`.
- **Renderer call timeout.** `connectNook({ schema, timeoutMs })` sets how long each call waits for the main process (30 seconds by default, `0` for no limit). A call that is not answered in time rejects with the new `NookTimeoutError`, exported from `@nookdb/electron/renderer`.
- **Fuzz testing for the Rust core.** cargo-fuzz targets cover the composite-key codec, filter validation and matching, the `.nbkp` restore parser, the schema compiler and the document validator. A nightly workflow runs each target for five minutes, and the same harnesses run on stable as part of `cargo test` against the seed corpus and every saved regression input.

### Changed
- **Inserting a document whose id already exists now rejects with `NookConflictError`** (breaking). `insert` used to replace the stored document silently and left the old document's index entries behind, so its unique values could later cause conflicts with no visible owner. Now nothing is written and the error names the collection and the id. To replace a document, use `update`, or delete it and insert it again (inside one `db.transaction` to keep it atomic).
- **Unknown filter operators now reject with `NookInvalidArgError`.** A typo such as `$gte` written as `$gtee`, or an unsupported operator such as `$regex`, used to match nothing and return an empty result. `find`, `findOne`, `count` and `delete` now reject the filter, and a `live()` query fails with the same error; the message names the operator and the supported set (`$ne $in $nin $gt $gte $lt $lte $exists`). Operands of the wrong shape are rejected the same way: `$in` and `$nin` need an array, `$exists` a boolean, and `$gt` / `$gte` / `$lt` / `$lte` a number.
- **The binding's raw `put` and `delete` now reject on a database opened with a schema** (breaking). They wrote bytes straight to storage, skipping validation and leaving secondary indexes stale. On a schema-opened database they now reject with `NookSchemaError`; use the typed collection API instead. Raw writes to the internal `_meta` collection, which holds the migration ledger, reject with `NookInvalidArgError` in every mode. `get` and `listCollection` are unchanged.
- **`listCollectionNames` no longer lists internal collections.** The `_meta` migration ledger is left out, so the result holds only your own collections.
- **`openHost` refuses every renderer operation unless you pass an `authorizer`** (breaking). It used to allow everything by default. Without an authorizer, renderer calls now reject with `NookForbiddenError` and `openHost` logs one warning saying how to pass one. Pass `allowCollections([...])`, your own `Authorizer`, or `new PermissiveAuthorizer()` to keep the old allow-everything behavior.
- **The `Authorizer` receives parsed arguments** (breaking for custom authorizers). `op` is now `{ collection, kind, filter?, doc?, options? }` for every kind: `filter` for `find` / `findOne` / `count` / `delete` / `subscribe`, `doc` for `insert`, and the query `options` (sort / limit / offset) when the renderer passed any. These are plain objects; the old `args` field (a raw JSON string for queries, `{ filter: string }` for subscriptions, and no options at all) is gone.
- **`@nookdb/electron/renderer` no longer imports Node.js built-ins.** It now depends only on the new `nookdb/schema` entry instead of `nookdb`, which pulled in `node:module` and `node:crypto`. A renderer bundle no longer needs Node.js shims or the native binding loader.
- **`exposeNookBridge(ipcRenderer)` takes Electron's `ipcRenderer`** (breaking for ES module preloads). Pass it from `import { ipcRenderer } from 'electron'`; CommonJS and bundled preloads may still call `exposeNookBridge()` with no argument. The preload now hands the port to the page when `connectNook()` asks for it.
- **An error the Electron host cannot classify reaches the renderer as a plain `NookError`** with its original message, instead of a `NookStorageError`. An error whose message starts with `[kind]` keeps that kind.
- **`s.date()` fields are typed as ISO-8601 strings (breaking type change).** Reads always returned the stored ISO-8601 string, but the inferred type said `Date`. The inferred type is now `string`, for reads and writes. Write dates with `toISOString()`; a `Date` returned by a `.default(...)` function is still converted for you.
- **`connectNook()` returns `RemoteDatabase`.** The renderer handle used to be typed as the full main-process database, so `backup`, `restore`, the migration methods and `listCollectionNames` type-checked and then failed at runtime. `RemoteDatabase` has the schema's collections plus `close()` and `disconnect()`. The `transaction` stub that always rejected is removed from the renderer handle.
- **Collection names that clash with database methods are rejected.** A collection named `close`, `transaction`, `backup`, `restore`, `migrateStatus`, `migrateRun`, `migrateListApplied` or `listCollectionNames` replaced that method on the database handle. `open()` now rejects such a schema with a `NookSchemaError` before touching the file, and `connectNook()` does the same (it also rejects `disconnect`).

### Removed
- The unused `license_verify` module and its dependencies were removed from nookdb-core.

### Fixed
- **Transactions now see their own writes.** Inside `db.transaction`, `find`, `findOne` and `count` used to read the last committed state, so a document inserted or deleted earlier in the same callback was invisible to them. They now see every write made so far in the transaction. Two `update` calls on the same document in one transaction now apply both patches.
- **`delete` inside a transaction returns the real count.** It used to return `0` regardless; it now returns how many documents it removed.
- **`update` on a collection whose id field is not named `id` could delete the whole collection.** `update` looked up the matched documents by a field called `id`; with `uid: s.id()` it deleted every document and re-inserted only the matches. It now uses the schema's id field, in the main process and in the Electron renderer, and refuses to delete when a matched document has no id value.
- **A renderer's live query could start empty.** The Electron host waited a fixed tick for a live query's first result before answering the renderer, so a slow registration sent `[]` and the real rows only arrived with the next write. The host now waits for the actual first snapshot. `LiveQuery` gains `ready()`, which resolves once the first snapshot is in.
- **An index added to a collection that already held documents did not cover them.** Adding `.index('field')` or `.uniqueIndex('field')` to an existing collection left the stored documents out of the index until each was rewritten: an equality `find` or `count` on that field missed them, and a unique index accepted duplicates of their values. `open()` with a schema now brings the indexes in line before it returns: a newly declared index is built from the stored documents, an index the schema no longer declares is removed, and an index whose `unique` flag changed is rebuilt. When nothing changed this costs one small read.
- **Opening with a new unique index over existing duplicates now fails clearly.** `open()` rejects with a `NookConflictError` naming the index, two of the documents and the shared value, and leaves the file unchanged, instead of opening with a unique index that does not hold.
- **Indexes after `restore()`.** Restoring a backup emptied the secondary indexes until the next rewrite of each document. They are now rebuilt right after the restore when the database was opened with a schema, and on the next `open()` with a schema otherwise.
- **A transaction left open when the database closes is rejected.** Closing the database while a `db.transaction` callback was still running kept its buffered writes, and they were committed afterwards. `close()` now discards every open transaction: the transaction rejects with `NookClosedError` and nothing it buffered is written. A `live()` query whose registration races `close()` is likewise rejected instead of staying registered on the closed database.
- **Array item constraints are now checked per item.** `s.array(s.enum(['a', 'b']))` rejected every document, because each item was checked against the array field's own (empty) variant list, and item-level rules such as `nullable`, `int`, `min`/`max` and `regex` were ignored. Each item is now validated against its own descriptor, nested arrays included, and an error names the failing item (`tags[1]`). Item constraints are now part of the schema hash, so the hash of a schema with array fields differs from earlier versions; schemas without array fields hash as before. An invalid `regex` now fails `open()` instead of the first insert.
- **A live query could miss a write that landed while it was registering.** The first snapshot was taken before the subscription was listening, so a commit in between stayed invisible until the next write. The subscription now listens before the snapshot is taken.
- **Live queries now update after `restore()`.** Restoring a backup changed the data without notifying live queries, so they kept showing the pre-restore rows until the next write.
- **`restore()` rejects oversized or corrupt frames instead of allocating for them.** A damaged or crafted backup file could declare a frame of up to 4 GiB and force that allocation before the checksum was checked. Frames over 256 MiB are now rejected as corrupt; truncated files fail with a corruption error.
- **A failed `backup()` no longer leaves a `.tmp` file behind.** The temporary file is removed when writing or renaming fails, and on macOS and Linux a successful backup also syncs its directory so the final rename survives a crash.
- **`exposeNookBridge()` did not work in a real preload.** It looked for a global `ipcRenderer`, which Electron preloads do not define, so it always threw. It now uses the `ipcRenderer` you pass (or loads it from `electron`), and the end-to-end tests run the documented preload.
- **A port posted from another frame could be picked up as the database bridge.** `connectNook` accepted any `nook:port` message, and the preload posted the port with target origin `'*'`. Both sides now accept only messages from the page's own window, and the preload posts to the page's own origin.
- **Malformed messages from a renderer are rejected.** The Electron host now checks every request's type, id and field types and parses its JSON before use; a malformed request is answered with `NookInvalidArgError` (or dropped when it has no id) instead of failing deep inside the host. A collection name that is not in the schema, such as `__proto__` or `constructor`, is rejected the same way instead of reaching an object's built-in properties.
- **Reusing a subscription id no longer leaks a live query.** A second `subscribe` with the same id now disposes the first one. A subscription cancelled, or whose window closed, while it was still registering is also released.
- **Renderer calls no longer hang when the main process stops answering.** They time out (see `timeoutMs`), and when the host closes or the window is detached, pending calls reject with `NookClosedError` and live queries call `onError` with it. The host now tells each renderer it is closing, and the renderer also notices the port closing.
- **A live query could replace a newer update with its older initial snapshot.** An update that arrived before the initial snapshot was applied got overwritten by it. Updates that arrive early are now held and applied, in order, right after the initial snapshot.
- **`subscribe()` on a live query that already failed now calls `onError` at once**, and iterating it with `for await` rejects, instead of waiting forever.
- **`useLive` recovers after its deps change.** After a live query error, the hook kept throwing that error even once the deps changed to a working query. The error now belongs to the deps it happened under.
- **Sorting on a number field could crash the process.** With integers and floats close to 2^53 in the same field (for example `9007199254740993` and `9007199254740992.0`), the sort comparison was not a consistent order and the Rust sort aborted with a panic. Integers and floats are now compared exactly.
- **String `regex` constraints using `\d`, `\w` or `\s` failed to compile.** The schema compiler was built without Unicode Perl classes, so `s.string().regex(/^\d+$/)` made `open()` reject the schema. These classes now work; like the rest of the Rust regex engine they are Unicode-aware (`\d` also matches non-ASCII digits).
- **`restore()` no longer allocates for frame bytes that are not in the file.** A frame length is still capped at 256 MiB, but the buffer now grows with the bytes actually read, so a short damaged or crafted file cannot make restore reserve hundreds of megabytes.
- **Stored numbers read back exactly.** Reading a document back from storage could change a floating-point value in its last digit (for example `8.371478767557236e-144` came back as `8.371478767557237e-144`), because the JSON number parser was not exact. Numbers now round-trip bit for bit.

The first open of an existing file with this version rebuilds every declared index once, since older files carry no record of which indexes are complete.

### Security
- **Electron renderers get no database access by default.** `openHost` without an `authorizer` refuses every operation (see Changed), so a page loaded by mistake, or a compromised one, cannot read or write the database unless you allow it.
- **The bridge port can no longer be taken over by another frame**, and **renderer requests are validated before the authorizer and the database see them** (see Fixed).

## [1.1.0] - 2026-05-30

### Added
- **Query options (`sort` / `limit` / `offset`) across all layers (#20).** `find`, `findOne`, and `count` now accept an options object to sort by a schema field (nulls-last, with a stable `id` tie-break), cap results with `limit`, and page with `offset`. The options flow end to end: through the Rust core (`find_with` / `find_one_with` / `count_with`), the typed `nookdb` API, and reactive `live()` subscriptions, which carry the options through every recompute.

## [1.0.1] - 2026-05-25

### Fixed
- **`nookdb` and `@nookdb/cli` were uninstallable from npm.** `release.yml` used `npm publish`, which does not rewrite pnpm's `workspace:*` protocol. The published 1.0.0 tarballs leaked `"@nookdb/binding": "workspace:*"` (in `nookdb`) and `"nookdb": "workspace:*"` (in `@nookdb/cli`) as runtime dependencies, causing `EUNSUPPORTEDPROTOCOL` on install. Pipeline switched to `pnpm publish` for the 5 main JS packages, which transforms workspace specifiers to the actual version at publish time.
- `nookdb-core` (crate), `@nookdb/binding` (dispatcher), and the 6 per-triple binding siblings were unaffected — they have no `workspace:` references in their source manifests.

## [1.0.0] - 2026-05-25

First stable release.

### Added
- **Storage core (`nookdb-core`):** redb-backed ACID storage with composite-key codec, transactions, fsync-aware durability, kill-9 crash safety.
- **NAPI binding (`@nookdb/binding`):** NAPI-rs v3 binding with multi-process safe transaction primitives; per-platform packages for Linux x64/arm64 (gnu+musl), macOS x64/arm64, Windows x64-msvc.
- **Core API (`nookdb`):** schema-first DSL (`s.*`), typed queries (`find`, `findOne`, `count`, `delete`, `insert`), secondary indexes, unique indexes, reactive `live()` queries with post-commit notifier coalescing, transactions, backup/restore.
- **React bindings (`@nookdb/react`):** `useLive` hook with snapshot semantics.
- **Electron bridge (`@nookdb/electron`):** main↔renderer typed proxy over MessagePortMain, schema-hash handshake (`NookSchemaError` on mismatch), pluggable `Authorizer` (default permissive).
- **CLI (`@nookdb/cli`):** `nookdb backup`, `restore`, `migrate status|up`, `inspect`.
- **Docs site:** Astro/Starlight at https://nookdb.pages.dev.
- **Examples:** `electron-todo`, `electron-notes`, `migrate-from-sehawq-v5`.
- **Benchmarks:** head-to-head harness vs `better-sqlite3`.

### Semver guarantees
- Public API surface (`nookdb`, `@nookdb/react`, `@nookdb/electron`, `@nookdb/cli`) follows semver from this release forward. Breaking changes require a major bump.
- Node 20+ supported. Node 18 explicitly not supported.
- Electron 28+ supported (MessagePortMain modern API requirement).

[Unreleased]: https://github.com/nookwright/nookdb/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/nookwright/nookdb/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/nookwright/nookdb/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/nookwright/nookdb/releases/tag/v1.0.0
