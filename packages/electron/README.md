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
import { allowCollections, openHost } from '@nookdb/electron/main';
import { schema } from './shared/schema';

const host = await openHost('./app.db', { schema, authorizer: allowCollections(['users']) });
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
import { ipcRenderer } from 'electron';
import { exposeNookBridge } from '@nookdb/electron/preload';

exposeNookBridge(ipcRenderer);
```

The preload hands the port to the page when `connectNook()` asks for it, and only to the page's own window.

**renderer.ts**

```ts
import { connectNook } from '@nookdb/electron/renderer';
import { schema } from './shared/schema';

const db = await connectNook({ schema });
const admins = await db.users.find({ role: 'admin' });
```

`connectNook` returns a `RemoteDatabase`: the schema's collections (`insert`, `find`, `findOne`, `count`, `delete`, `update`, `upsert`, `live`) plus `close()` and `disconnect()`, which close the bridge. Database-level operations (`backup`, `restore`, migrations, `transaction`) are main-process only.

The renderer entry imports nothing from Node.js; it depends only on `nookdb/schema`, the browser-safe part of `nookdb`. Build the shared schema with `import { s } from 'nookdb/schema'`.

A schema handshake rejects a renderer whose schema differs from the main process's (`NookSchemaError`). Every renderer operation goes through an `Authorizer`, which gets `(sender, op)` with `op = { collection, kind, filter?, doc?, update?, options? }` already parsed (`update` and `upsert` arrive as one op each). **Without an `authorizer`, `openHost` refuses every operation** and warns once; pass `allowCollections([...])`, your own `Authorizer`, or `new PermissiveAuthorizer()` to allow everything.

Calls time out after 30 s (`connectNook({ schema, timeoutMs })`) with `NookTimeoutError`; when the host closes, pending calls reject and live queries fail with `NookClosedError`.

See https://nookdb.pages.dev/reference/electron.

## License

MIT
