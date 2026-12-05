# @nookdb/solid

Solid primitive for reactive [`nookdb`](https://www.npmjs.com/package/nookdb) queries.

## Install

```
npm install @nookdb/solid nookdb solid-js
```

Peer deps: `nookdb ^2.0.0`, `solid-js ^1.8`.

## createLive

```ts
const [todos, { error, ready }] = createLive(() => db.todos.live(filter, options));
```

- `todos()` — the latest snapshot. `[]` until the first one arrives.
- `error()` — `NookError | null`, set if the query fails. `todos()` keeps the last snapshot.
- `ready()` — `true` once the current query has delivered its first snapshot.

The factory is tracked like the body of a `createMemo`: when a signal it reads changes, the old query is disposed and a new one is created (`todos()` back to `[]`, `ready()` to `false`, `error()` to `null`). Only the factory is tracked; subscribing to the query is not. Return `null` or `undefined` to run no query for now. The query is disposed when the owner (the component, or a `createRoot`) is cleaned up.

It also takes `liveOne` and `liveCount` queries: `todos()` then holds the document or `null` (`null` first), or the count (`0` first).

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

See https://nookdb.pages.dev/guides/solid/.

## License

MIT
