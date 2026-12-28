# Changelog

All notable changes to NookDB are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Added local ToDesktop V2 packaging and update checks for the Electron Todo, Electron Notes and Tauri Todo examples. Packaged Electron examples keep databases in the user profile.

### Fixed

- Electron now uses cryptographically random session and upload identifiers.
- The local Studio server checks resolved asset paths and reads each file through a single handle. Unexpected errors no longer expose internal details to clients.

## [2.1.0]

Upgrade `nookdb` alongside the Electron or Tauri adapter. Replace explicit `delete(undefined)` calls with `delete()` only when you intend to remove every document.

### Changed

- Limited sorts keep compact candidates and ordered indexes stream results. Exact plans skip offset keys before decoding documents. Unencrypted scans seek past a direct `$gt` bound on the id field.
- Unsorted queries stop when the requested page is full. The bytes API accepts an optional `{ limit, after }` page in `listCollection`, and the schema-less MCP server reads unencrypted collections in batches.

### Fixed

- Studio now waits for initial live query results before applying edits, so the first change after connecting appears in the change feed.
- Sandboxed the Todo and Notes Electron examples, restricted navigation and pop-ups, and stopped rendering database connection errors as HTML.
- Standard Schema now reports the first missing index in sparse arrays, including nested arrays and defaults.
- Fixed hanging `LiveQuery` reads after iterator return or database close. Concurrent reads now settle in order, and a throwing subscriber no longer blocks other listeners or cleanup.
- Prevented invalid filters from expanding a delete or update to every document, including in transactions and desktop clients. Explicit `delete(undefined)` now fails. Use `delete()` or `{}` when targeting all documents.

### Added

- Added a separate source manifest for Tauri 3.0.0-alpha.7 and tested the WebView client with API 3.0.0-alpha.4. Tauri 2 remains the default.
- Added an iOS simulator workflow for the Tauri example covering live CRUD, interrupted transactions and persistence across restarts.
- Added an experimental Tauri 2 mobile entry point to the todo example. On mobile suspension the plugin cancels pending transactions for the affected webview and keeps its live subscriptions.
- Fixed Android debug packaging for the Tauri todo example and added an emulator test for live CRUD, backgrounding and transaction recovery.

## [2.0.1] - 2026-12-08

A security and bug-fix release. Upgrading is recommended for everyone on 2.0.0; nothing in the API changes.

### Changed

- Corrected the minimum supported Rust version: `nookdb-core` now declares Rust 1.85 and `tauri-plugin-nookdb` Rust 1.92 (both were wrongly listed as 1.78, which their dependencies no longer build with).

### Fixed

- A `db.changes()` stream now ends cleanly when the database closes while the stream is still reading, instead of rejecting with `NookClosedError`.
- The `nookdb-core` crate now includes its `LICENSE` file.
- `@nookdb/electron`: `host.attach()`, `openUtilityHost()` and `exposeNookBridge()` called outside Electron (in a plain Node test, for example) now throw their error at once, instead of first loading the `electron` npm package, which downloads the Electron binary when it is missing.

### Security

- `nookdb-core` and `tauri-plugin-nookdb` now require `serde_json` 1.0.157 or later, which fixes a stack overflow on deeply nested JSON input and a validation gap in `RawValue` ([RUSTSEC-2026-0650](https://rustsec.org/advisories/RUSTSEC-2026-0650), [RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649)).

## [2.0.0] - 2026-12-06

nookdb 2.0 turns the 1.x document store into a fuller local database: atomic updates, migrations, index-backed queries, relations, aggregations, full-text search, a change log with undo, attachments and encryption at rest, with Tauri support and an Electron bridge that denies by default. Upgrading from 1.x? Read [Upgrading from 1.x](https://nookdb.js.org/guides/upgrading-to-2/): it has before and after code for every breaking change below.

### Highlights

- **Atomic updates and upsert.** `update(filter, ops)` runs in the Rust core, in one transaction, with `$set`, `$unset`, `$inc`, `$push` and `$pull`; `upsert(doc)` inserts or replaces.
- **Migrations on open.** `open(path, { schema, migrations })` runs numbered `up` functions once each, in their own transaction, before the handle is returned.
- **Queries that use the index.** `$or`, `$and`, `$startsWith`, `$contains`, `$all` and ranges over numbers, strings and dates; index range scans, composite indexes and `explain()`.
- **Faster writes and reads.** `insertMany` writes a batch in one commit, transactions are linear instead of quadratic, and large `find` results do less work per document.
- **More live queries.** `liveOne`, `liveCount`, `liveAggregate` and `liveSearch`, and every live query emits only when its result changes.
- **Relations, aggregations and full-text search.** `s.ref` with `include` and `onDelete` rules; `aggregate` / `liveAggregate` computed in the core; `.searchable()` fields with BM25 ranking and Turkish-aware, accent-insensitive matching.
- **Change log, undo and redo.** A persistent, ordered change log, `db.changes()` as a gap-free stream, and `db.undo()` / `db.redo()` with `useUndo` helpers.
- **Encryption at rest and file attachments.** AES-256-GCM with a 32-byte key; `s.attachment()` fields with chunked, deduplicated storage.
- **Schemas from anywhere.** `.timestamps()`, Standard Schema on every collection, and `s.from()` for Zod and Valibot schemas.
- **In-memory databases.** `open(':memory:', { schema })` for tests and scratch data.
- **Electron.** The bridge refuses every renderer operation until you pass an authorizer (`allowCollections([...])`), `host.attach(win)` connects a window in one line, renderers get `db.transaction()`, and `@nookdb/electron/utility` hosts the database in a utility process.
- **Tauri 2.** The `tauri-plugin-nookdb` crate and the `@nookdb/tauri` package give a webview the same typed API.
- **Tools.** Helpers for Vue, Svelte and Solid, the `@nookdb/mcp` MCP server, `nookdb export` / `import` / `studio`, and nookdb Studio.
- **Prebuilt binaries for 7 targets**: Linux x64 (glibc and musl) and arm64 (glibc), macOS x64 and arm64, Windows x64 and arm64. Node 22 or newer.

### Breaking changes

Each item links to the matching section of the [upgrade guide](https://nookdb.js.org/guides/upgrading-to-2/).

- **Node 22 or newer is required** (1.x supported Node 20). ([guide](https://nookdb.js.org/guides/upgrading-to-2/#checklist))
- **`openHost` refuses every renderer operation unless you pass an `authorizer`.** It used to allow everything. Without one, renderer calls reject with `NookForbiddenError` and `openHost` logs one warning. Pass `allowCollections([...])`, your own `Authorizer`, or `new PermissiveAuthorizer()` for the old behavior. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#renderers-are-refused-by-default))
- **The `Authorizer` receives parsed arguments.** `op` is `{ collection, kind, filter?, doc?, docs?, update?, options?, include?, liveKind?, ... }` with plain objects; the raw `args` field is gone. A renderer's `update` arrives as one `{ kind: 'update', filter, update }` op and `upsert` as `{ kind: 'upsert', doc }` (an `update` used to arrive as a `find`, then a `delete` and an `insert` per document), so an authorizer must allow `update` and `upsert` explicitly. A `subscribe` op always carries `liveKind`. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#custom-authorizers-the-op-shape))
- **`exposeNookBridge(ipcRenderer)` takes Electron's `ipcRenderer`** in ES module preloads; CommonJS and bundled preloads may still call it with no argument. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#exposenookbridgeipcrenderer))
- **`connectNook()` returns `RemoteDatabase`.** `backup`, `restore`, the `migrate*` methods and `listCollectionNames`, which type-checked on the renderer handle and failed at runtime, are no longer on its type. Renderer collections are typed `RemoteCollection<Doc>`. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#the-renderer-handle))
- **An error the Electron host cannot classify reaches the renderer as a plain `NookError`** with its original message, instead of a `NookStorageError`. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#the-renderer-handle))
- **Inserting a document whose id already exists rejects with `NookConflictError`.** `insert` used to replace the stored document silently and left the old document's index entries behind. Use `upsert` or `update`. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#inserting-an-existing-id-throws))
- **`update` is atomic and runs in the Rust core.** Every match is updated in one write transaction, or none is. Keys starting with `$` are operators; mixing operators and plain fields, an unknown operator, or a dotted path such as `'address.city'` rejects with `NookInvalidArgError`. `update` returns the number of matching documents (a match left unchanged is counted but not rewritten), and two concurrent `update` calls on one handle run one after the other instead of rejecting with `NookTransactionError`. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#update-is-atomic-and-takes-operators))
- **Writes inside `db.transaction` run when they are called.** They used to be queued and checked at commit. A failing `tx.<collection>` write now rejects that call and leaves the transaction as it was; a failure at commit is only possible when a write committed by other code meanwhile conflicts with it. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#writes-inside-dbtransaction-run-when-they-are-called))
- **Unknown filter operators reject with `NookInvalidArgError`.** A typo such as `$gtee`, or an unsupported operator such as `$regex`, used to match nothing. Operands of the wrong shape are rejected the same way. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#queries))
- **Filters are typed.** `find`, `findOne`, `count`, `delete` and `live` take `Filter<Doc>` instead of `Record<string, unknown>`, so an unknown field, a wrong value type or an operator that does not fit the field is a type error. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#queries))
- **Number equality compares values.** A filter value `1` matches a stored `1.0` (and `0` matches `-0`), and a unique index treats them as one value. This only shows with documents written outside JavaScript. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#queries))
- **`s.date()` fields are typed as ISO-8601 strings**, for reads and writes. Reads always returned the string; the type said `Date`. Write dates with `toISOString()`; a `Date` from a `.default(...)` function is still converted. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#date-fields-are-typed-string))
- **Array item rules are checked per item.** Each item of an `s.array(...)` is validated against its own rules (enum variants, `nullable`, `int`, `min` / `max`, `regex`, nested arrays), so writes that broke them now fail, and an invalid `regex` fails `open()`. Item rules are part of the schema hash, so the hash of a schema with array fields differs from 1.x. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#array-item-rules-are-enforced))
- **Collection names that clash with database members are rejected** with `NookSchemaError` by `open()` and `connectNook()`: `close`, `transaction`, `backup`, `restore`, `rekey`, `migrateStatus`, `migrateRun`, `migrateListApplied`, `migrateListPending`, `listCollectionNames`, `changes`, `changeLog`, `undo`, `redo`, `canUndo`, `canRedo`, `onUndoChange`, `clearUndo`, and `disconnect` in a renderer. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#reserved-collection-names))
- **Live queries emit only when their result changes.** A commit that leaves a query's result as it was no longer triggers an emission. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#live-queries))
- **Indexes are rebuilt once on the first open after upgrading.** The index key format changed so that index order is value order and composite keys are possible. The first `open()` with a schema of a 1.x file drops and rebuilds every declared index in one transaction. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#the-first-open-rebuilds-your-indexes))
- **New error kinds `reference` and `encryption`** (`NookReferenceError`, `NookEncryptionError`), mapped by `@nookdb/electron`, `@nookdb/tauri` and `@nookdb/mcp`. Code that branches on the list of kinds should add them. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#errors))
- **The binding's raw `put` and `delete` reject on a database opened with a schema** (`NookSchemaError`), and raw writes to the internal `_meta` collection reject in every mode. The binding's `find` and `txFind` return one JSON array string, and `txDeleteMany` / `txUpdate` no longer take a `count` flag. The `nookdb` API is unchanged. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#if-you-call-the-native-binding-or-the-rust-crate))
- **nookdb-core:** `ChangeOp` is `#[non_exhaustive]` and gains `Update`; indexes are described by a field list (`IndexIr.fields` replaces `IndexIr.field`, and the `index::engine` functions take an `IndexIr` and a document). The `@nookdb/electron` `Host` constructor's fifth argument is one options object, `{ transactions?, maxAttachmentSize? }`. ([guide](https://nookdb.js.org/guides/upgrading-to-2/#if-you-call-the-native-binding-or-the-rust-crate))

### Added

#### Writes and transactions

- **Update operators.** `update(filter, ops)` accepts `$set`, `$unset`, `$inc`, `$push` (one element or `{ $each: [...] }`) and `$pull`, typed from the schema: `$inc` takes only number fields, `$push` / `$pull` only array fields with their element type, `$unset` only optional fields. A plain object is still a patch (shorthand for `$set`), and a key set to `undefined` in it removes that optional field.
- **`upsert(doc)`** on every collection, inside `db.transaction` and from an Electron renderer: inserts the document if no document has its id, otherwise replaces it whole. Resolves to `'inserted'` or `'replaced'`.
- **`insertMany(docs)`** on every collection, inside `db.transaction` and from an Electron renderer. The whole array is written in one write transaction with one durable commit, every document or none, and resolves to the ids in order. If a document fails, nothing is written, the error names it, and `NookError.index` holds its zero-based position (the message starts with `document <index>: `). Live queries emit once for the batch. On the benchmark machine, 1,000 documents take about 6 ms with `insertMany` and about 2.2 s as 1,000 `insert` calls, each of which commits and fsyncs on its own.
- **Transaction reads see the transaction's writes and accept `sort` / `limit` / `offset`.** Inside `db.transaction`, `find`, `findOne` and `count` take the same options as outside.
- **`beginTransaction(db, { undoable? })`** in `nookdb` opens a transaction without a callback, for integrations; any number may be open at once.

#### Migrations

- **User-defined migrations.** `open(path, { schema, migrations: [{ version, name?, up: async (tx) => { … } }] })` runs every migration the database has not recorded, in ascending version order, before `open` resolves. Each runs in its own write transaction together with its ledger record: if `up` throws or its writes fail at commit, that migration leaves no trace, `open` closes the file and rejects with a `NookMigrationError` naming the version (the original error is its `cause`), and earlier migrations stay applied. The list is checked before the file is opened, and a pending version below the highest applied one is refused. `openHost` and `openUtilityHost` take the same option.
- **`db.migrateListPending(versions?)`**, and `pending` in `db.migrateStatus()`.
- **`nookdb migrate run <db> --migrations <module>`** runs the pending migrations of a module that exports `schema` and `migrations`; `migrate status <db> --migrations <module>` lists the pending versions. `migrate run <db> --versions 1,2` still records versions without running code, and `up` remains an alias of `run`.

#### Queries and indexes

- **`$or` and `$and`** combine sub-filters, sit next to plain field keys and nest.
- **`$startsWith`, `$contains` and `$all`.** `$startsWith` matches strings by prefix; `$contains` matches an array field that holds a value, `$all` one that holds every value of a list.
- **Range operators on strings and dates.** `$gt` / `$gte` / `$lt` / `$lte` compare strings by Unicode code point, so ranges over `s.date()` fields work in time order. A `Date` in a filter is sent as its ISO string.
- **Index range scans.** Equality, `$in`, ranges and `$startsWith` on an indexed field read only the matching index entries. A single-field sort with a `limit` reads the sort field's index in order and stops after `offset + limit` matches. A `count` answered entirely by an index reads no documents.
- **Composite indexes.** `.index(['authorId', 'createdAt'])` and `.uniqueIndex(['authorId', 'slug'])` serve equality on the leading fields, then `$in`, a range or `$startsWith` on the next one, and a sort on the last field after equality on the others.
- **`explain(filter, options)`** runs a query and returns how it ran: `{ index, kind, sortedByIndex, residual, examined, returned }` (type `QueryPlan`).
- **Typed filters** (`Filter<Doc>`, exported with `FieldOperators` and `QueryPlan`), checked recursively through `$or` / `$and`.
- **Indexes follow the schema on open.** `open()` with a schema builds a newly declared index from the stored documents, removes an index the schema no longer declares and rebuilds one whose `unique` flag changed. When nothing changed this costs one small read.

#### Live queries

- **`liveOne(idOrFilter, options?)` and `liveCount(filter?)`** on every collection and from an Electron renderer. `liveOne` follows one document (or the first match) and becomes `null` when it is deleted; `liveCount` keeps the number of matches, counted in the core. Both emit only when their value changes. `LiveQuery` gains a read-only `kind`.
- **`LiveQuery.ready()`** resolves once the first snapshot is in; before it, the value is the placeholder (`[]`, `null` or `0`).
- **`useLive`, `liveStore` and `createLive` take every kind of live query** and type the value to match.

#### Schema

- **`.timestamps()` on collections** adds `createdAt` and `updatedAt` date fields that the core fills in, so renderer writes, migrations and `nookdb import` get them too. An update that changes the document sets `updatedAt`; one that changes nothing leaves both alone. `createdAt` cannot be changed and `updatedAt` cannot be set by an update. `.timestamps({ createdAt: 'created', updatedAt: 'modified' })` renames them and `false` leaves one out; `.timestamps().index('updatedAt')` serves "recently changed" queries.
- **Standard Schema support.** Every `s.collection(...)` and field builder implements [Standard Schema](https://standardschema.dev) v1 (vendor `'nookdb'`). `validate` applies the same rules as the core and returns the document `insert` would store, or every issue with its path. `StandardSchemaV1` is exported from `nookdb` and `nookdb/schema`.
- **`s.from(schema, { id? })`** derives a collection from a Zod (4.x, `zod/mini`, 3.24+ / `zod/v3`) or Valibot (1.x) object schema. Constructs nookdb cannot store or check the same way throw a `NookSchemaError` naming the field and the construct. nookdb does not depend on either library.
- **`nookdb/schema`, a browser-safe entry** with the `s` builder, `toDescriptor`, the error classes, `LiveQuery` and the collection types, and no Node.js built-ins. Error classes are shared with `nookdb`, so `instanceof` works across both.

#### Relations

- **`s.ref(collection, { onDelete?, as? })`.** A reference field holds the id of a document in another collection, typed `string`, and is indexed automatically. Writes check their references in the same transaction and reject a missing document with the new `NookReferenceError`. Deleting a referenced document applies `onDelete`: `'restrict'` (default) refuses, `'cascade'` deletes the referencing documents (following chains and cycles), `'setNull'` sets the field to `null`. `find`, `findOne`, `live` and `liveOne` take `include: ['author']`, which adds each referenced document under its relation name, typed from the schema; each distinct document is read once per query, and a live query re-emits when an included document changes. New or retargeted references are verified on open, after the migrations, and `db.restore` verifies every reference. New exports: `NookReferenceError`, `relationName`, `relationsOf` and the types `OnDelete`, `RefOptions`, `RelationName`, `RelationsOf`, `WithIncluded`, `IncludeOptions`, `PlainOptions`.

#### Aggregations

- **`aggregate({ filter?, groupBy?, count?, sum?, avg?, min?, max?, sort?, limit? })`** groups the matching documents and returns one row per group, computed in the core without sending documents to JavaScript. The row type is inferred from the schema and the spec. Missing and `null` values are skipped, integers are summed exactly and fractions with compensation. When one index holds every field the aggregation reads, no document is read; `explainAggregate(spec)` reports which. `liveAggregate(spec)` keeps the rows current and emits only when they change. Also inside `db.transaction`, from an Electron renderer and in `@nookdb/mcp`.

#### Full-text search

- **`.searchable()` fields and `collection.search(query, { filter?, fields?, limit?, offset? })`**, resolving to typed `{ doc, score }` hits ranked by BM25. Query syntax: words (AND), `nook*` (prefix), `"local first"` (phrase) and `-draft` (exclude). Matching ignores case and accents, so Turkish `İstanbul`, `ISTANBUL`, `istanbul` and `ıstanbul` match each other and `café` matches `cafe`; CJK text is searchable and there is no stemming. The index lives in its own table, is updated in the same transaction as every write, and is never scanned in full. `explainSearch` reports how a search ran, `liveSearch` keeps the results current, and `tx.<collection>.search` sees the transaction's writes. Backups do not include the index; `restore` rebuilds it.

#### Change log, undo and redo

- **`open(path, { schema, changeLog: true })`** records every change in a persistent, ordered log written in the same transaction: one entry per document and commit, `{ seq, tx, at, collection, op, id, before, after }`. `changeLog: { maxEntries, maxAge }` bounds retention. `db.changeLog.read({ since, limit, collections })` reads pages, and `db.changes({ since?, collections? })` is an async iterator over the backlog and then new entries, with no gap and no duplicate; resuming past the retained log throws the new `NookChangeLogTrimmedError`.
- **`open(path, { schema, undo: true | { collections, limit } })`** enables `db.undo()` / `db.redo()`: one step per write call or transaction, exact restore including `.timestamps()` fields, an in-memory history per handle (100 steps by default). `db.transaction(cb, { undoable: false })` keeps writes such as server pulls out of the history; undoing a step whose documents such a write changed since rejects with the new `NookUndoConflictError` and writes nothing. `db.canUndo`, `db.canRedo`, `db.onUndoChange(listener)` and `db.clearUndo()` round it out.
- **`useUndo(db)`** in `@nookdb/react` and `@nookdb/vue`, `undoStore(db)` in `@nookdb/svelte` and `createUndo(db)` in `@nookdb/solid`, for main-process and renderer handles.

#### Encryption at rest

- **`open(path, { schema, encryption: { key } })`** encrypts the database with a 32-byte key. Documents are sealed with AES-256-GCM under a fresh nonce per write, bound to their collection and id; subkeys come from HKDF-SHA256 with a random per-file salt; ids are stored as HMAC-SHA256 tokens. A wrong, missing or unexpected key throws the new `NookEncryptionError`, and key material is zeroized on close.
- Indexes on encrypted fields store keyed hashes and serve equality, `$in`, unique indexes and relations; the new `.plaintext()` field modifier keeps a field's index and search entries unencrypted so ranges and index-ordered sorts work on it. A `.searchable()` field on an encrypted database must be `.plaintext()`.
- Change log entries, attachments and backups of encrypted databases are encrypted too. `restore(path, { encryptionKey })` takes the key of a backup made with another key and re-encrypts for the target, which is how an existing database is encrypted. `db.rekey(newKey)` re-encrypts under a new key and `db.rekey(null)` decrypts, in one transaction.
- `openHost` and `openUtilityHost` take `encryption`; renderers never see the key. The CLI and `nookdb-mcp` take `--key-file <path>` or `NOOKDB_KEY`, and `restore` takes `--backup-key-file` / `NOOKDB_BACKUP_KEY`.

#### File attachments

- **`s.attachment()`** declares a field that holds a file; the document stores `{ id, name, mime, size, sha256 }` (`AttachmentMeta`). The field must be `.optional()` or `.nullable()`, and takes `.maxSize(bytes)` and `.accept(['image/*'])`.
- `putAttachment(id, field, data, { name?, mime? })` stores a `Buffer`, `Uint8Array`, `ArrayBuffer`, `Blob` / `File`, web `ReadableStream` or async iterable and sets the field in one transaction; `getAttachment`, `openAttachmentStream` and `removeAttachment` read and clear it. Content is stored in 1 MiB chunks, once per distinct file, with reference counts kept by every write, so deleting a document (including by a cascade) releases its files and a rolled-back write leaves nothing behind. The `maxAttachmentSize` option (64 MiB by default) caps a file.
- From an Electron renderer, content moves as binary 1 MiB `ArrayBuffer` messages, never base64, and the authorizer sees `putAttachment`, `getAttachment` and `removeAttachment` with the declared size, MIME type and name before any content moves.

#### In-memory databases

- **`open(':memory:', { schema })`** opens a database held entirely in memory, with the whole API, discarded on `close()`. `db.backup(path)` writes it to a regular `.nbkp` file. `openHost(':memory:', …)` works too; the CLI and the MCP server refuse `:memory:`. A new "Testing your app" guide shows it in Vitest and Jest.

#### Backups

- **`.nbkp` format version 2**: the version 1 header followed by a flags byte naming optional parts (bit 0 encrypted, bit 1 attachments). A database that is unencrypted and holds no attachment is still written as version 1, and both versions restore.

#### Electron

- **`allowCollections([...])`**, a ready-made authorizer that allows every operation on the listed collections (and reads whose `include` stays inside them) and refuses the rest.
- **`op.cascades` on delete operations.** A `delete` on a collection that others reference with `onDelete: 'cascade'` or `'setNull'` lists every collection the delete may also write to, through every level. `allowCollections` allows the delete only when all of them are listed; custom authorizers should check it too.
- **`maxSubscriptions`** host option: one window may hold at most 1024 live subscriptions by default.
- **`host.attach(win)`** connects a window in one call: a reloaded or navigated page gets a fresh port, a window that already loaded is connected at once, and a destroyed window is disconnected. It returns a function that disconnects early.
- **`db.transaction()` in renderers**, with the same API and types as in the main process. The transaction lives on the host as an in-memory overlay and holds no write lock while the renderer works; every `tx` call goes through the authorizer with `op.txId` set. The host rolls back a transaction open longer than `transactions.timeoutMs` (30 s by default) or whose window goes away, and limits each window to `transactions.maxOpen` (16 by default).
- **`@nookdb/electron/utility`**: `openUtilityHost(path, { module, … })` runs the same host in an Electron `utilityProcess`, so database work never blocks the main process. Renderer and preload code are unchanged. With `restart: true` a crashed utility process is restarted and every attached window gets a fresh port.
- **Change log and undo over the bridge**: the renderer handle has `changes()`, `changeLog`, `undo()`, `redo()`, `canUndo`, `canRedo`, `onUndoChange()` and `clearUndo()`.
- **Renderer call timeout.** `connectNook({ schema, timeoutMs })` (30 s by default, `0` for none); a call not answered in time rejects with the new `NookTimeoutError`.
- **`openHost` options** `migrations`, `changeLog`, `undo`, `transactions`, `maxAttachmentSize` and `encryption`.

#### Tauri

- **Tauri 2 support.** The `tauri-plugin-nookdb` crate runs the nookdb core in the Tauri app process, and `@nookdb/tauri`'s `connectNook({ schema, migrations?, changeLog?, undo? })` gives the webview the same typed handle `open()` returns: collections, live queries (so the framework helpers work unchanged), `db.transaction()`, migrations, backup / restore, the change log and undo. Tauri permissions (`nookdb:default`, `nookdb:read-only`, `nookdb:backup-restore`) and a `nookdb:scope` with `allow` / `deny` collection entries control each window. Each webview is limited to 64 connections, 64 open transactions and 4096 live subscriptions, and a change log read returns at most 10,000 entries. Attachment content and encryption are not supported through the plugin. New `examples/tauri-todo`.
- **`nookdb/adapter`** builds the typed database handle over a non-Node implementation of the native interface (used by `@nookdb/tauri`).

#### UI helpers

- **`@nookdb/vue`**: `useLive(() => db.todos.live(filter))` returns read-only refs `{ data, error, ready }`; refs and props read in the function are tracked. Peer dependency `vue ^3.3`.
- **`@nookdb/svelte`**: `liveStore(() => db.todos.live(filter))` returns a readable store with `error` and `ready` companion stores. Svelte 4 and 5.
- **`@nookdb/solid`**: `createLive(() => db.todos.live(filter))` returns `[data, { error, ready }]` accessors. Peer dependency `solid-js ^1.8`.

#### Tools

- **`@nookdb/mcp`**, a Model Context Protocol server: `npx @nookdb/mcp ./app.db` serves one database file over stdio with `list_collections`, `describe_schema`, `find`, `count`, `aggregate` and, given the app schema, `explain`. Read-only by default; `--write` (with `--schema`) adds `insert`, `update` and `delete`, and refuses an `update` / `delete` without a filter unless the call passes `all: true`. Also `nookdb mcp` and the library functions `createNookMcpServer` and `runStdioServer`.
- **`nookdb export <db> --collection <name>`** writes a collection as JSON, JSON Lines or CSV (RFC 4180), to stdout or `--out <file>`, with an optional `--filter`. CSV strings a spreadsheet would run as a formula (starting with `=`, `+`, `-`, `@`, a tab or a carriage return) are written with a leading apostrophe; `--no-escape-formulas` turns that off, and `nookdb import` strips the escape again, so an export round-trips exactly.
- **`nookdb import <db> <file> --collection <name> --schema <module>`** validates every record of a JSON, JSON Lines or CSV file and writes them all in one transaction, or nothing. Errors name the record, its line, the field and the reason. `--mode upsert`, `--dry-run`, `--ignore-unknown` and `--json`. A file written by `export` imports back to identical documents.
- **`@nookdb/studio`**, a development tool for looking inside a database: collections with live counts, a document table with a JSON filter, sort, pagination and search, document editing checked against the schema, a change stream, the query plan with an index suggestion for full scans, and the schema. `nookdb studio ./app.db --schema ./schema.mjs` serves a closed file on 127.0.0.1 with a per-session token; `openStudio(host)` from `@nookdb/studio/electron` opens it next to a running Electron app. Read-only unless write access is asked for.
- **nookdb-core (Rust) API** for the features above: `Database::open_in_memory` / `is_in_memory`; `AggregateSpec` and `Collection::aggregate` / `aggregate_in_tx` / `explain_aggregate`; `LiveKind`, `LiveEngine::register_kind` and `register_aggregate`; `Database::enable_change_log`, `change_log_read`, `change_log_head`, `enable_undo`, `undo`, `redo`, `undo_state`, `clear_undo` and `write_without_undo`; `FieldIr::reference`, `SchemaIr::inbound_refs`, `QueryOptions::include`, `NookError::Reference` and `relations::verify_references`; `Collection::put_attachment`, `get_attachment`, `attachment_info`, `remove_attachment` and their `_in_tx` variants, `Database::read_attachment_chunk`, `set_max_attachment_size` and `attachment_contents`; `EncryptionKey`, `Database::open_with_key`, `open_in_memory_with_key`, `is_encrypted`, `rekey`, `RestoreOptions::backup_key`, `NookErrorKind::Encryption` and `crypto::check_schema`; `Collection::with_clock` for predictable timestamps in tests.
- **Fuzz testing for the Rust core**: cargo-fuzz targets for the key codec, filters, the `.nbkp` parser, the schema compiler and the document validator, run nightly and against the saved corpus on every `cargo test`.

### Changed

- **Faster reads.** On the benchmark machine, a `find()` returning all 1,000 documents went from about 1.6 ms to about 0.5 ms, and a 1,000-document indexed result from a 10,000-row collection from about 3.9 ms to about 1.4 ms. A `count` with no index and no residual filter no longer decodes documents.
- **Large transactions are linear.** Every write and read inside `db.transaction` used to replay the transaction's earlier writes, so 1,000 updates took about 3.9 s; they now take about 50 ms.
- **`@nookdb/electron/renderer` no longer imports Node.js built-ins**; it depends on `nookdb/schema`, so a renderer bundle needs no Node shims or native binding loader.
- **`listCollectionNames` no longer lists the internal `_meta` collection.**
- **`Collection` takes a second type parameter**, `Collection<Doc, Rel>`, for the relations `include` can add; `Collection<Doc>` keeps compiling.
- **`LiveQuery` takes the value type as a second type parameter** (`LiveQuery<Doc, Value = Doc[]>`), as do `UseLiveResult`, `LiveStore` and `LiveResult`; existing annotations keep compiling.
- **React's `useLive` may call its factory once more on the first render** to read the query's placeholder; that call registers nothing.
- **`NookError` and its subclasses accept an `ErrorOptions` second argument** (`{ cause }`).
- **`nookdb import --mode upsert`** into a collection other collections reference upserts each record instead of deleting and re-inserting it, so `onDelete` rules are not triggered and `createdAt` is kept.
- **Tauri backup and restore paths from a webview stay inside the app data directory.** A `..` component or an absolute path elsewhere rejects with `NookForbiddenError`, and a backup onto the database file itself is refused. `Builder::allow_any_backup_path(true)` lifts the restriction, for example for a path the user picked in a save dialog.
- **The JavaScript `update` loops are gone** from the main process and the Electron renderer; both call the core's `update`.
- **nookdb-core**: commit observers see an updated document as one `ChangeOp::Update`; building an index on open no longer counts as a data change in the change log; `LiveKind` and `LiveEngine::register_kind` add the new live query kinds. The unused `license_verify` module and its dependencies were removed.

### Fixed

- **A database whose very first open was interrupted** (crash, force quit or power loss while the file was being created) could never be opened again: every later open failed with "invalid data" until the file was deleted by hand. nookdb now recognises a file that holds only the empty layout of an unfinished creation and creates it again; any other file is left untouched.
- **`update` on a collection whose id field is not named `id` could delete the whole collection.** It now uses the schema's id field, in the main process and in the Electron renderer.
- **An index added to a collection that already held documents did not cover them**, so equality reads missed them and a unique index accepted duplicates. `open()` now builds it, and opening with a new unique index over existing duplicates rejects with a `NookConflictError` naming the documents and leaves the file unchanged.
- **Transactions now see their own writes**, two `update` calls on one document in one transaction apply both patches, and `delete` inside a transaction returns the real count instead of `0`.
- **A transaction left open when the database closes is rejected** with `NookClosedError` and writes nothing, and a `live()` query racing `close()` is rejected instead of staying registered.
- **Indexes after `restore()`** are rebuilt right away (or on the next open with a schema), and **live queries update after `restore()`**.
- **`restore()` rejects oversized or corrupt frames** (over 256 MiB, or truncated) instead of allocating for them, and grows its buffer with the bytes actually read.
- **A failed `backup()` no longer leaves a `.tmp` file behind**, and on macOS and Linux a successful backup syncs its directory.
- **`s.array(...).optional()`, `.nullable()` and `.default()` lost the item type**, which made `open()` fail.
- **Array item constraints are checked per item.** `s.array(s.enum([...]))` rejected every document and item rules were ignored; errors now name the failing item (`tags[1]`).
- **String `regex` constraints using `\d`, `\w` or `\s` failed to compile.** They work now and are Unicode-aware, like the rest of the Rust regex engine.
- **Index lookups on strings containing a NUL byte** could collide with a neighbouring value; index keys now escape strings.
- **Sorting on a number field could crash the process** with integers and floats close to 2^53 in the same field; they are now compared exactly.
- **Stored numbers read back exactly**, bit for bit.
- **`exposeNookBridge()` did not work in a real preload**, because it looked for a global `ipcRenderer`.
- **A port posted from another frame could be picked up as the database bridge.** Both sides now accept only messages from the page's own window, and the preload posts to the page's own origin.
- **Malformed messages from a renderer are rejected** with `NookInvalidArgError` before the authorizer and the database see them, including collection names such as `__proto__`.
- **A renderer's live query could start empty**, could miss a write that landed while it registered, and could replace a newer update with its older initial snapshot. The host now waits for the real first snapshot and holds early updates until it is applied.
- **Reusing a subscription id leaked a live query**, and a subscription cancelled while registering was not released.
- **Renderer calls no longer hang when the main process stops answering**: they time out, and pending calls reject with `NookClosedError` when the host closes or the window is detached.
- **`subscribe()` on a live query that already failed calls `onError` at once**, and `for await` rejects, instead of waiting forever.
- **`useLive` recovers after its deps change** following a live query error.

### Security

- **Electron renderers get no database access by default**: `openHost` without an `authorizer` refuses every operation (see Breaking changes), so a page loaded by mistake, or a compromised one, cannot read or write the database unless you allow it.
- **Deletes cannot cascade into refused collections.** `allowCollections` checks `op.cascades` on the Electron bridge, and the Tauri plugin refuses a delete from a collection that a refused collection references.
- **Studio's read-only window allows only read operations** through `withStudio`.
- **A refused `getAttachment` from a renderer releases its stream** instead of holding it open.
- **A backup claiming a huge attachment size is reported as corruption** instead of an allocation that could abort the process.
- **An encrypted database refuses unencrypted change log entries**, and expanded cipher keys and `rekey` buffers are wiped after use.
- **A stored `__proto__` key can no longer pollute prototypes** when the MCP server samples documents to describe a schema-less file (`describe_schema`).
- **CSV export escapes formula cells** by default (see Added) and writes its temporary file safely.
- **The bridge port can no longer be taken over by another frame**, and **renderer requests are validated before the authorizer and the database see them** (see Fixed).
- **Dependencies:** zod and cross-spawn updated in `@nookdb/mcp` to clear advisories, tokio updated, and every GitHub Action pinned to a commit SHA. `.github/SECURITY.md` describes the threat model for 2.x.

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
- **Docs site:** Astro/Starlight at https://nookdb.js.org.
- **Examples:** `electron-todo`, `electron-notes`, `migrate-from-sehawq-v5`.
- **Benchmarks:** head-to-head harness vs `better-sqlite3`.

### Semver guarantees

- Public API surface (`nookdb`, `@nookdb/react`, `@nookdb/electron`, `@nookdb/cli`) follows semver from this release forward. Breaking changes require a major bump.
- Node 20+ supported. Node 18 explicitly not supported.
- Electron 28+ supported (MessagePortMain modern API requirement).

[Unreleased]: https://github.com/nookwright/nookdb/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/nookwright/nookdb/compare/v2.0.1...v2.1.0
[2.0.1]: https://github.com/nookwright/nookdb/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/nookwright/nookdb/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/nookwright/nookdb/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/nookwright/nookdb/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/nookwright/nookdb/releases/tag/v1.0.0
