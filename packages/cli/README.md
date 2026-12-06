<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/cli

Command-line tool for [`nookdb`](https://www.npmjs.com/package/nookdb): backup, restore, migrate, inspect, export, import, mcp (serve a database to an MCP client) and studio (browse it in nookdb Studio).

## Install

```sh
npm install --save-dev @nookdb/cli
```

Then run `npx nookdb <command>`, or without installing: `npx @nookdb/cli <command>`. Requires Node 22 or newer.

A database file can be open in one process at a time, so run these commands while your app is closed.

## Commands

| Command                                                                                                                                        | Description                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nookdb backup <db> <out.nbkp>`                                                                                                                | Write a consistent `.nbkp` snapshot. A backup of an encrypted database stays encrypted.                                                                                                                                                               |
| `nookdb restore <backup> <db> [--allow-overwrite] [--create] [--skip-schema-check]`                                                            | Restore a snapshot into `<db>`.                                                                                                                                                                                                                       |
| `nookdb inspect <db>`                                                                                                                          | Print the file's metadata, the migration ledger and the number of entries per collection.                                                                                                                                                             |
| `nookdb migrate status <db> [--migrations <module>]`                                                                                           | Show the applied versions; with a migrations module, also the pending ones.                                                                                                                                                                           |
| `nookdb migrate run <db> --migrations <module>`                                                                                                | Run the module's pending migrations (`up` is an alias of `run`).                                                                                                                                                                                      |
| `nookdb migrate run <db> --versions 1,2,3`                                                                                                     | Record versions as applied without running code.                                                                                                                                                                                                      |
| `nookdb export <db> --collection <name> [--format json\|jsonl\|csv] [--out <file>] [--schema <module>] [--filter <json>]`                      | Write a collection as JSON, JSON Lines or CSV (stdout by default). Works without a schema on a closed file. CSV strings that a spreadsheet would run as a formula get a leading apostrophe (`--no-escape-formulas` turns it off; `import` strips it). |
| `nookdb import <db> <file> --collection <name> --schema <module> [--format …] [--mode insert\|upsert] [--dry-run] [--ignore-unknown] [--json]` | Validate every record against the schema and write them all in one transaction, or nothing.                                                                                                                                                           |
| `nookdb mcp <db> [--schema <module>] [--write] [--max-results <n>]`                                                                            | Serve the database to an MCP client over stdio; read-only unless `--write`.                                                                                                                                                                           |
| `nookdb studio <db> --schema <module> [--write] [--change-log] [--port <n>] [--no-open]`                                                       | Open [nookdb Studio](https://www.npmjs.com/package/@nookdb/studio) on 127.0.0.1 to browse, query and explain the database; read-only unless `--write`.                                                                                                |

```sh
npx nookdb backup ./app.db ./snapshot.nbkp
npx nookdb export ./app.db --collection users --schema ./schema.mjs --out users.csv
npx nookdb import ./fresh.db users.csv --collection users --schema ./schema.mjs
npx nookdb studio ./app.db --schema ./schema.mjs
```

A `--schema` or `--migrations` module is a JavaScript module (for example your built `schema.js`) that exports `schema`, and for `migrate run` also `migrations`.

**Encrypted databases.** Every command that opens a database takes `--key-file <path>` or the `NOOKDB_KEY` environment variable (hex or base64). `restore` also takes `--backup-key-file <path>` / `NOOKDB_BACKUP_KEY` for a backup made with another key. A key is never accepted as an argument value.

**In-memory databases** (`:memory:`) exist only inside a process, so the CLI refuses them.

CSV cells are converted with the schema's field types; an empty unquoted cell is `null` for a nullable field and absent otherwise, and `""` is the empty string. Import errors name the record, line, field and reason.

Exit codes: `0` success, `1` runtime failure, `2` usage error (missing argument, unknown command).

## Docs

- CLI guide: https://nookdb.pages.dev/guides/cli/
- Backup and restore: https://nookdb.pages.dev/guides/backup-restore/
- Migrations: https://nookdb.pages.dev/guides/migrations/
- Upgrading from 1.x: https://nookdb.pages.dev/guides/upgrading-to-2/

## License

MIT
