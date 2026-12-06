<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/studio

A development tool for looking inside a [nookdb](https://nookdb.pages.dev) database while you build your app: collections with live counts, a document table with a JSON filter, sort, pagination and full-text search, schema-checked document editing, a change stream, the plan of each query with the index it uses, and the schema as nookdb sees it. Keyboard driven.

Studio is opened **from outside your app**. It is not an admin panel to embed in your product. It is read-only unless you ask for write access.

## Offline, from the CLI

The `nookdb studio` command ships with [`@nookdb/cli`](https://www.npmjs.com/package/@nookdb/cli), which already depends on this package:

```sh
npm install --save-dev @nookdb/cli
npx nookdb studio ./app.db --schema ./schema.mjs          # read-only
npx nookdb studio ./app.db --schema ./schema.mjs --write  # allow edits
```

It serves Studio on `127.0.0.1` with a random per-session token in the URL and opens your browser. The database file must not be open in another process (close your app first). Add `--change-log` when your app records a change log, `--key-file <path>` for an encrypted database, `--port <n>` for a fixed port and `--no-open` to only print the URL.

## Attached, next to your Electron app

```sh
npm install --save-dev @nookdb/studio
```

```ts
import { app } from 'electron';
import { allowCollections, openHost } from '@nookdb/electron/main';
import { openStudio, withStudio } from '@nookdb/studio/electron';

const authorizer = allowCollections(['todos']);

app.whenReady().then(async () => {
  const host = await openHost(dbPath, {
    schema,
    authorizer: app.isPackaged ? authorizer : withStudio(authorizer),
  });
  if (!app.isPackaged) openStudio(host); // development only
});
```

`openStudio(host, options)` opens a separate window attached to the running host, with the table kept current through live queries. It takes `{ write: true }` to allow edits, and throws in a packaged app unless `allowPackaged: true`. `withStudio(authorizer)` lets the Studio window past your authorizer while every other window keeps your rules.

As a library: `startStudioServer`, `serveStudio` and `createStudioSource`.

Requires Node 22 or newer.

## Try it

In a clone of the repository, after `pnpm install` and `pnpm build`:

```sh
node packages/studio/demo/seed.mjs   # writes packages/studio/demo/demo.db
node packages/cli/bin/nookdb.mjs studio packages/studio/demo/demo.db --schema packages/studio/demo/schema.mjs --change-log --write
```

## Docs

https://nookdb.pages.dev/guides/studio/

## License

MIT
