# @nookdb/electron

Multi-process bridge for [`nookdb`](https://www.npmjs.com/package/nookdb). Electron renderers use the same `db.users.find/live` shape as the main process — no manual IPC.

## Install

```
npm install @nookdb/electron nookdb
```

Peer deps: `nookdb ^2.0.0`, `electron >= 28`.

There is no root (`@nookdb/electron`) import: each entry point targets one Electron process, so import from `/main`, `/preload` or `/renderer` explicitly. This keeps main-process code out of preload and renderer bundles.

## Three-process layout

**main.ts**

```ts
import { openHost } from '@nookdb/electron/main';
import { schema } from './shared/schema';

const host = await openHost('./app.db', { schema });
host.attach(win); // once per window; reloads get a fresh port on their own
```

`attach` creates the `MessageChannelMain`, connects one end and posts the other to the page every time it finishes loading, and disconnects the window when it is destroyed. It returns a function that disconnects early. If you need full control, `host.connectPort(port, sender)` takes a port you created yourself:

```ts
const { port1, port2 } = new MessageChannelMain();
host.connectPort(port1, { frameUrl: win.webContents.getURL(), origin: null, webContentsId: win.webContents.id });
win.webContents.postMessage('nook:port', null, [port2]);
```

**preload.ts**

```ts
import { exposeNookBridge } from '@nookdb/electron/preload';
exposeNookBridge();
```

**renderer.ts**

```ts
import { connectNook } from '@nookdb/electron/renderer';
import { schema } from './shared/schema';

const db = await connectNook({ schema });
const admins = await db.users.find({ role: 'admin' });
```

`connectNook` returns a `RemoteDatabase`: the schema's collections (`insert`, `find`, `findOne`, `count`, `delete`, `update`, `live`) plus `close()` and `disconnect()`, which close the bridge. Database-level operations (`backup`, `restore`, migrations, `transaction`) are main-process only.

Strict schema-hash handshake throws `NookSchemaError` on mismatch. A pluggable `Authorizer` lets you gate ops per (sender, op); default is permissive.

See https://nookdb.pages.dev/reference/electron.

## License

MIT
