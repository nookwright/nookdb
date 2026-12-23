<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/electron

Electron bridge for [`nookdb`](https://www.npmjs.com/package/nookdb): the main process (or a utility process) owns the database file, and every window gets a typed handle with the same API, live queries and transactions included. No IPC code to write.

Upgrade `nookdb` and `@nookdb/electron` together. Mutation filters must be checked before the client serializes them, since JSON drops undefined fields.

## Install

```sh
npm install @nookdb/electron nookdb
```

Peer dependencies: `nookdb ^2.0.0`, `electron >= 28`. Requires Node 22 or newer, and an ES module app (`"type": "module"`): there is no CommonJS build.

There is no root (`@nookdb/electron`) import: each entry point targets one Electron process, so import from `/main`, `/preload`, `/renderer` or `/utility` explicitly. This keeps main-process code out of preload and renderer bundles.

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
host.connectPort(port1, {
  frameUrl: win.webContents.getURL(),
  origin: null,
  webContentsId: win.webContents.id,
});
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

`connectNook` returns a `RemoteDatabase`: the schema's collections (`insert`, `find`, `findOne`, `count`, `delete`, `update`, `upsert`, `live`, ...), `transaction(cb, options)`, the change log and undo members, plus `close()` and `disconnect()`, which close the bridge. `backup`, `restore` and migrations are main-process only.

```ts
await db.transaction(async (tx) => {
  await tx.todos.insert({ title: 'ship' });
  await tx.lists.update({ id: listId }, { $inc: { open: 1 } });
}); // commits together; a throw rolls back
```

Renderer transactions run on the host without holding a write lock. The host rolls back one that stays open longer than `transactions.timeoutMs` (30 s) or whose window closes or reloads, and allows `transactions.maxOpen` (16) per window: `openHost(path, { schema, authorizer, transactions: { timeoutMs, maxOpen } })`.

The renderer entry imports nothing from Node.js; it depends only on `nookdb/schema`, the browser-safe part of `nookdb`. Build the shared schema with `import { s } from 'nookdb/schema'`.

A schema handshake rejects a renderer whose schema differs from the main process's (`NookSchemaError`).

## Access control: denied by default

**Without an `authorizer`, `openHost` refuses every renderer operation** with `NookForbiddenError` and logs one warning. Pass one of:

- `allowCollections(['users', 'todos'])`: every operation on the listed collections, nothing else.
- Your own `Authorizer`: `authorize(sender, op)` gets the window (`{ frameUrl, origin, webContentsId }`) and the parsed operation (`{ collection, kind, filter?, doc?, update?, options?, ... }`; `update` and `upsert` arrive as one op each, transaction calls carry `op.txId`, and a delete that cascades lists the collections it may also write to in `op.cascades`, which `allowCollections` checks and your authorizer should too).
- `new PermissiveAuthorizer()`: everything, for every window. Only when every page you load is your own.

## Hosting the database in a utility process

`openUtilityHost` from `@nookdb/electron/utility` runs the same host in an Electron `utilityProcess`, so database work never runs in the main process. Renderer and preload code stay the same.

```ts
// db-host.ts, built as its own entry: imported by the utility process
import { allowCollections } from '@nookdb/electron/main';
export { schema } from './shared/schema';
export const authorizer = allowCollections(['users']);

// main.ts
import { openUtilityHost } from '@nookdb/electron/utility';
const host = await openUtilityHost(join(app.getPath('userData'), 'app.db'), {
  module: join(here, 'db-host.js'),
  restart: true,
});
host.attach(win);
```

If the utility process exits, renderers see `NookClosedError`; with `restart`, a new process starts and pages reconnect with `connectNook()`. Unpack `.node` files from the asar archive when packaging.

Calls time out after 30 s (`connectNook({ schema, timeoutMs })`) with `NookTimeoutError`, and so does waiting more than 10 s for the bridge port (`portTimeoutMs`; a missing preload or `host.attach(win)`); when the host closes, pending calls reject and live queries fail with `NookClosedError`.

## Docs

- Electron bridge guide (authorizers, utility process, packaging): https://nookdb.js.org/guides/electron-bridge/
- Quick start: https://nookdb.js.org/quick-start/
- Upgrading from 1.x (deny by default, `attach`, `exposeNookBridge(ipcRenderer)`): https://nookdb.js.org/guides/upgrading-to-2/

## License

MIT
