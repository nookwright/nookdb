# @nookdb/studio

A development tool for looking inside a [nookdb](https://nookdb.pages.dev) database while you build your app: collections with live counts, a document table with a JSON filter, sort, pagination and full-text search, schema-checked document editing, a live change stream, query plans with the index each query uses, and the schema as nookdb sees it.

Studio is opened **from outside your app**. It is not an admin panel to embed in your product. It is read-only unless you ask for write access.

## Offline, from the CLI

```bash
npx nookdb studio ./app.db --schema ./schema.mjs          # read-only
npx nookdb studio ./app.db --schema ./schema.mjs --write  # allow edits
```

Serves Studio on `127.0.0.1` with a random per-session token in the URL and opens your browser. The database file must not be open in another process. Add `--change-log` when your app records a change log.

## Attached, next to your Electron app

```ts
import { app } from 'electron';
import { openHost } from '@nookdb/electron/main';
import { openStudio, withStudio } from '@nookdb/studio/electron';

app.whenReady().then(async () => {
  const host = await openHost(dbPath, {
    schema,
    authorizer: app.isPackaged ? authorizer : withStudio(authorizer),
  });
  if (!app.isPackaged) openStudio(host); // development only
});
```

`openStudio` opens a separate window attached to the host, throws in a packaged app unless `allowPackaged: true`, and takes `{ write: true }` to allow edits.

Guide: https://nookdb.pages.dev/guides/studio/

## Try it

```bash
node demo/seed.mjs   # writes demo/demo.db (in a clone of the repository)
npx nookdb studio demo/demo.db --schema demo/schema.mjs --change-log --write
```

## License

MIT
