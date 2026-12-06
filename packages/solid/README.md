<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/solid

Solid primitives for [`nookdb`](https://www.npmjs.com/package/nookdb): `createLive` keeps accessors on the current result of a live query, and `createUndo` drives undo and redo buttons. Works with a database from `open()`, an Electron renderer handle or a Tauri webview handle.

## Install

```sh
npm install @nookdb/solid nookdb solid-js
```

Peer dependencies: `nookdb ^2.0.0`, `solid-js ^1.8`.

## createLive

```ts
const [todos, { error, ready }] = createLive(() => db.todos.live(filter, options));
```

- `todos()` — the latest snapshot. `[]` until the first one arrives.
- `error()` — `NookError | null`, set if the query fails. `todos()` keeps the last snapshot.
- `ready()` — `true` once the current query has delivered its first snapshot.

The factory is tracked like the body of a `createMemo`: when a signal it reads changes, the old query is disposed and a new one is created (`todos()` back to `[]`, `ready()` to `false`, `error()` to `null`). Only the factory is tracked; subscribing to the query is not. Return `null` or `undefined` to run no query for now. The query is disposed when the owner (the component, or a `createRoot`) is cleaned up.

It also takes `liveOne` and `liveCount` queries: `todos()` then holds the document or `null` (`null` first), or the count (`0` first). `liveAggregate` and `liveSearch` queries work too, typed as the aggregate rows and the ranked `{ doc, score }` hits.

## createUndo

```ts
const { undo, redo, canUndo, canRedo } = createUndo(db);
```

`canUndo()` and `canRedo()` are accessors kept current for undo buttons; `undo()` and `redo()` resolve `false` when there was nothing to do. The database must be opened with `undo` enabled.

## In an Electron renderer

Set up the bridge as described in the [Electron bridge guide](https://nookdb.pages.dev/guides/electron-bridge/), then connect once and share the database:

```ts
// src/db.ts
import { connectNook } from '@nookdb/electron/renderer';
import { schema } from '../shared/schema';

export const db = await connectNook({ schema });
```

```tsx
// src/TodoList.tsx
import { createSignal, For, Show } from 'solid-js';
import { createLive } from '@nookdb/solid';
import { db } from './db';

export function TodoList() {
  const [showDone, setShowDone] = createSignal(false);
  const [todos, { error }] = createLive(() =>
    db.todos.live({ done: showDone() }, { sort: { title: 'asc' } }),
  );
  return (
    <>
      <label>
        <input
          type="checkbox"
          checked={showDone()}
          onChange={(e) => setShowDone(e.currentTarget.checked)}
        />
        Show done
      </label>
      <Show when={error()}>{(err) => <p>Could not load todos: {err().message}</p>}</Show>
      <ul>
        <For each={todos()}>{(todo) => <li>{todo.title}</li>}</For>
      </ul>
    </>
  );
}
```

## In the main process (or any Node.js code)

`createLive` works with a database opened by `nookdb` directly. Run it under `createRoot` and call the root's `dispose` to dispose the query. Node.js resolves `solid-js` to its server build, which does not run effects, so load the reactive build: start Node with `--conditions=browser`, or set the `browser` export condition in your bundler:

```ts
import { createEffect, createRoot } from 'solid-js';
import { open } from 'nookdb';
import { createLive } from '@nookdb/solid';
import { schema } from './shared/schema';

const db = await open('./app.db', { schema });
const dispose = createRoot((dispose) => {
  const [todos] = createLive(() => db.todos.live({ done: false }));
  createEffect(() => console.log(`${todos().length} open todos`));
  return dispose;
});
// later
dispose();
```

## Docs

- Guide: https://nookdb.pages.dev/guides/solid/
- Live queries: https://nookdb.pages.dev/guides/reactive-live/
- Change log and undo: https://nookdb.pages.dev/guides/change-log-undo/

## License

MIT
