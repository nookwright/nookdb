# @nookdb/svelte

Svelte store for reactive [`nookdb`](https://www.npmjs.com/package/nookdb) queries. Works with Svelte 4 and Svelte 5.

## Install

```
npm install @nookdb/svelte nookdb svelte
```

Peer deps: `nookdb ^2.0.0`, `svelte ^4 || ^5`.

## liveStore

```ts
const todos = liveStore(() => db.todos.live(filter, options));
const todos = liveStore(depStores, (values) => db.todos.live(/* built from values */));
```

`liveStore` returns a readable store of the latest snapshot (`$todos` is `[]` until the first one arrives), with two companion stores:

- `todos.error` — `NookError | null`, set if the query fails. The store keeps the last snapshot.
- `todos.ready` — `boolean`, `true` once the current query has delivered its first snapshot.

The query starts when the store (or one of its companions) gets its first subscriber, is shared by every subscriber, and is disposed when the last one unsubscribes, which in a component happens when it is destroyed.

Pass one store or an array of stores before the factory to rebuild the query from their values, the same way `derived` does. When a value changes, the old query is disposed and the factory runs again (`$todos` goes back to `[]`, `ready` to `false`, `error` to `null`). The factory may return `null` or `undefined` to run no query for now.

It also takes `liveOne` and `liveCount` queries: the store then holds the document or `null` (`null` first), or the count (`0` first).

## In an Electron renderer

Set up the bridge as described in the [Electron bridge guide](https://nookdb.pages.dev/guides/electron-bridge/), then connect once and share the database:

```ts
// src/db.ts
import { connectNook } from '@nookdb/electron/renderer';
import { schema } from '../shared/schema';

export const db = await connectNook({ schema });
```

```svelte
<!-- src/TodoList.svelte -->
<script lang="ts">
  import { writable } from 'svelte/store';
  import { liveStore } from '@nookdb/svelte';
  import { db } from './db';

  const showDone = writable(false);
  const todos = liveStore(showDone, (done) =>
    db.todos.live({ done }, { sort: { title: 'asc' } }),
  );
  const { error } = todos;
</script>

<label><input type="checkbox" bind:checked={$showDone} /> Show done</label>
{#if $error}
  <p>Could not load todos: {$error.message}</p>
{/if}
<ul>
  {#each $todos as todo (todo.id)}
    <li>{todo.title}</li>
  {/each}
</ul>
```

In Svelte 5 the `$todos` syntax works the same in runes mode. If you would rather read it as a rune-backed value in script, wrap it with Svelte's own `fromStore`: `const todos = fromStore(liveStore(...))`, then `todos.current`.

## In the main process (or any Node.js code)

Stores are plain JavaScript, so `liveStore` also works with a database opened by `nookdb` directly. Unsubscribe to dispose the query:

```ts
import { open } from 'nookdb';
import { liveStore } from '@nookdb/svelte';
import { schema } from './shared/schema';

const db = await open('./app.db', { schema });
const openTodos = liveStore(() => db.todos.live({ done: false }));
const unsubscribe = openTodos.subscribe((list) => console.log(`${list.length} open todos`));
// later
unsubscribe();
```

See https://nookdb.pages.dev/guides/svelte/.

## License

MIT
