<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# nookdb

Schema-first, reactive, local-first database for Electron, Tauri and Node.js.

Define your collections once with `s.*`: TypeScript types, validation and indexes come from that one definition. Every query has a live version that keeps itself up to date. Storage is a Rust core on [`redb`](https://crates.io/crates/redb), loaded through NAPI-rs: ACID transactions, a durable commit per write, and tested against the process being killed mid-write.

## Install

```sh
npm install nookdb
```

Requires Node 22 or newer. The native binding comes prebuilt from a per-platform `@nookdb/binding-<target>` package, chosen by npm at install time (no postinstall script, nothing to compile) for 7 targets: Linux x64 (glibc and musl), Linux arm64 (glibc), macOS x64 and arm64, Windows x64 and arm64.

## Quick start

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

const db = await open('./app.db', { schema }); // or open(':memory:', { schema })

await db.users.insert({ email: 'ada@example.com', role: 'admin' });
const admins = await db.users.find({ role: 'admin' }, { sort: { email: 'asc' } });
//    ^? { id: string; email: string; role: 'admin' | 'user' }[]

await db.users.update({ role: 'user' }, { $set: { role: 'admin' } }); // atomic over every match

const live = db.users.liveCount({ role: 'admin' });
live.subscribe((n) => console.log('admins:', n));

db.close();
```

## What is in the box

- **Schema DSL**: `s.id()`, `s.string()`, `s.number()`, `s.boolean()`, `s.date()`, `s.enum()`, `s.array()`, `s.ref()`, `s.attachment()`, with `.optional()`, `.nullable()`, `.default()`; collections with `.index()`, `.uniqueIndex()` (single or composite) and `.timestamps()`. Collections implement [Standard Schema](https://standardschema.dev), and `s.from()` derives a collection from a Zod or Valibot object schema.
- **Writes**: `insert`, `insertMany` (one transaction, all or nothing), `upsert`, `update` with `$set` / `$unset` / `$inc` / `$push` / `$pull` (atomic, in the core), `delete`, and `db.transaction(cb)`.
- **Queries**: equality, `$ne`, `$in`, `$nin`, ranges on numbers, strings and dates, `$exists`, `$startsWith`, `$contains`, `$all`, `$or` / `$and`, with `sort` / `limit` / `offset`. Indexes serve equality, `$in`, ranges, `$startsWith` and sorted, limited reads; `explain()` shows the plan.
- **Live queries**: `live`, `liveOne`, `liveCount`, `liveAggregate` and `liveSearch`, each emitting only when its value changes. Use them with `subscribe`, `for await`, or the `@nookdb/react`, `@nookdb/vue`, `@nookdb/svelte` and `@nookdb/solid` helpers.
- **Relations**: `s.ref('users', { onDelete })` with `'restrict'`, `'cascade'` or `'setNull'`, and `include: ['author']` on reads.
- **Aggregations**: `aggregate({ groupBy, count, sum, avg, min, max })`, computed in the core.
- **Full-text search**: `.searchable()` fields and `search(query)`, ranked by BM25, with case- and accent-insensitive matching (Turkish `İ` / `ı` included).
- **Change log and undo**: `open(path, { schema, changeLog: true, undo: true })`, then `db.changes()`, `db.undo()` and `db.redo()`.
- **Migrations**: `open(path, { schema, migrations })` runs numbered `up` functions once each, in their own transaction, before `open` resolves.
- **Encryption at rest**: `open(path, { schema, encryption: { key } })` with a 32-byte key (AES-256-GCM).
- **File attachments**: `putAttachment`, `getAttachment`, `openAttachmentStream` and `removeAttachment` on `s.attachment()` fields.
- **Backup and restore**: `db.backup(path)` and `db.restore(path)` with the `.nbkp` format.
- **Typed errors**: `NookSchemaError`, `NookConflictError`, `NookReferenceError` and the rest, all extending `NookError`.

`nookdb/schema` is a browser-safe entry (the `s` builder, error classes and types, no Node.js built-ins) for schema files shared with an Electron renderer or a Tauri webview.

## Docs

- Quick start: https://nookdb.pages.dev/quick-start/
- Schema DSL: https://nookdb.pages.dev/guides/schema-dsl/
- Queries: https://nookdb.pages.dev/guides/queries/
- Live queries: https://nookdb.pages.dev/guides/reactive-live/
- API reference: https://nookdb.pages.dev/reference/api/
- Errors: https://nookdb.pages.dev/reference/errors/
- Upgrading from 1.x: https://nookdb.pages.dev/guides/upgrading-to-2/

## License

MIT
