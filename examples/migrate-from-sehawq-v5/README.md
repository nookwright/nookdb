# migrate-from-sehawq-v5

A standalone TypeScript script that imports a [sehawq.db v5](https://www.npmjs.com/package/sehawq.db) JSON export into a new nookdb database.

The CLI's `nookdb import` command reads JSON, JSON Lines and CSV files, but not the sehawq.db v5 format, so this script converts it. See the [Migrating from sehawq.db v5 guide](https://nookdb.js.org/guides/migrating-from-sehawq-v5/) for the full walkthrough.

## Usage

```sh
# Once, from the repo root: install dependencies and build the nookdb packages
pnpm install
pnpm build

# Run the migrator
cd examples/migrate-from-sehawq-v5
pnpm convert ./sehawq.json ./schema.ts ./app.db
```

`schema.ts` must `export default` a schema object built with the `s.*` DSL whose collection names match your v5 keys (the part before `::`).

## Limitations

- Only the v5 JSON export is supported. The `.log` (WAL) file is NOT replayed.
- The script assumes the v5 export uses the shape `{ "version": 5, "data": { "<collection>::<id>": <record> } }`. If your export has a different layout, adapt this 50-line script.
- Schema is REQUIRED — there is no schema inference. Records that fail schema validation are skipped and reported in the final tally.
- Indexes on the new DB are built lazily by the inserts; no manual reindex step is needed.
