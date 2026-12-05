# @nookdb/cli

Command-line tool for [`nookdb`](https://www.npmjs.com/package/nookdb) — backup, restore, migrate, inspect.

## Install

```
npm install -g @nookdb/cli
```

Or run ad-hoc via `npx`:

```
npx @nookdb/cli inspect ./app.db
```

## Commands

| Command | Description |
| --- | --- |
| `nookdb backup <db> <out.nbkp>` | Create a consistent snapshot. |
| `nookdb restore <snapshot> <db> [--allow-overwrite]` | Restore from a snapshot. |
| `nookdb migrate status <db> [--migrations <module>]` | Show the applied versions; with a migrations module, also the pending ones. |
| `nookdb migrate run <db> --migrations <module>` | Run the module's pending migrations (`up` is an alias). |
| `nookdb migrate run <db> --versions 1,2,3` | Record versions as applied without running code. |
| `nookdb inspect <db>` | Print schema, collection counts, index summary. |
| `nookdb mcp <db> [--schema <module>] [--write]` | Serve the database to an MCP client over stdio; read-only unless `--write`. |

Exit codes: `0` success, `1` runtime failure, `2` usage error (missing argument, unknown command).

See https://nookdb.pages.dev/guides/cli/.

## License

MIT
