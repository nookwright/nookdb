<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/mcp

[Model Context Protocol](https://modelcontextprotocol.io) server for [`nookdb`](https://www.npmjs.com/package/nookdb). Point an MCP client at a database file and it can list collections, read the schema, and run queries. Read-only by default.

## Run it

Requires Node 22 or newer. No install needed with `npx`; to pin a version, `npm install --save-dev @nookdb/mcp`.

```sh
npx -y @nookdb/mcp ./app.db
npx -y @nookdb/mcp ./app.db --schema ./schema.mjs
npx -y @nookdb/mcp ./app.db --schema ./schema.mjs --write
```

| Option              | Description                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<db-path>`         | An existing database file. It is never created.                                                                                                               |
| `--schema <module>` | A module exporting `schema` (the object your app passes to `open`). Enables typed queries in the core, `explain`, `aggregate`, and exact schema details.      |
| `--write`           | Also expose `insert`, `update` and `delete`. Needs `--schema`.                                                                                                |
| `--max-results <n>` | Most documents one `find` call returns (default 100, at most 10000).                                                                                          |
| `--key-file <path>` | File holding the key of an encrypted database: 32 raw bytes, 64 hex characters or base64 (or set `NOOKDB_KEY`). Keys are never accepted as an argument value. |

The server speaks MCP over stdio, so MCP clients start it as a child process. A typical client entry:

```json
{
  "mcpServers": {
    "nookdb": {
      "command": "npx",
      "args": [
        "-y",
        "@nookdb/mcp",
        "/absolute/path/to/app.db",
        "--schema",
        "/absolute/path/to/schema.mjs"
      ]
    }
  }
}
```

`nookdb mcp <db>` from [`@nookdb/cli`](https://www.npmjs.com/package/@nookdb/cli) starts the same server.

## Tools

| Tool               | When            | What it does                                                                                                                            |
| ------------------ | --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `list_collections` | always          | Collection names with document counts.                                                                                                  |
| `describe_schema`  | always          | With a schema: id field, fields with types and constraints, indexes. Without: field names and JSON types sampled from stored documents. |
| `find`             | always          | `filter`, `sort`, `limit`, `offset`. Capped at `--max-results`; the response says `truncated` and gives `nextOffset`.                   |
| `count`            | always          | Number of documents matching a filter.                                                                                                  |
| `explain`          | with `--schema` | The query plan: index used, scan kind, documents examined.                                                                              |
| `aggregate`        | with `--schema` | Counts, sums, averages, minimums and maximums, overall or per group, computed in the engine.                                            |
| `insert`           | with `--write`  | 1 to 100 documents in one transaction.                                                                                                  |
| `update`           | with `--write`  | Update operators (`$set`, `$unset`, `$inc`, `$push`, `$pull`) on matching documents, atomically.                                        |
| `delete`           | with `--write`  | Deletes matching documents.                                                                                                             |

`update` and `delete` refuse to run without a filter unless the call passes `all: true`. Errors come back as tool errors carrying the nookdb error kind, for example `[conflict] write conflict: users.email duplicate`.

## Without a schema

Without a schema the server opens the file read-only. It samples up to 50 documents per collection for `describe_schema`. For unencrypted collections it reads entries in batches and stops an unsorted `find` after the requested page and one extra match to detect truncation. Counts and sorted queries scan the whole collection. Encrypted collections require a full read to restore key order. Pass `--schema` to use indexes.

## Library

```ts
import { createNookMcpServer } from '@nookdb/mcp';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { schema } from './schema.js';

const { server, close } = await createNookMcpServer({ path: './app.db', schema, write: false });
await server.connect(new StdioServerTransport());
```

`createNookMcpServer` also takes `maxResults` and `encryptionKey` (a 32-byte `Uint8Array`). `runStdioServer(options)` does the same and resolves when the client disconnects. `loadSchemaModule(file)` imports a schema module the way `--schema` does.

## Notes

- A nookdb file can be open in one process at a time. While the server runs, your app cannot open the file, and the server cannot start while the app has it open (it reports that the file is in use). To explore data while the app runs, serve a copy: take a backup from the app and restore it to another path.
- The server works on database files; `:memory:` is refused.
- Opening with a schema brings the file's indexes in line with that schema, the same as your app's `open` does.

See https://nookdb.js.org/guides/mcp/.

## License

MIT
