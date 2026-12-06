<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/vue

Vue composables for [`nookdb`](https://www.npmjs.com/package/nookdb): `useLive` keeps refs on the current result of a live query, and `useUndo` drives undo and redo buttons. Works with a database from `open()`, an Electron renderer handle or a Tauri webview handle.

## Install

```sh
npm install @nookdb/vue nookdb vue
```

Peer dependencies: `nookdb ^2.0.0`, `vue ^3.3`.

## useLive

```ts
const { data, error, ready, stop } = useLive(() => db.todos.live(filter, options));
```

- `data` — `Ref<T[]>`, the latest snapshot. `[]` until the first one arrives.
- `error` — `Ref<NookError | null>`, set if the query fails. `data` keeps the last snapshot.
- `ready` — `Ref<boolean>`, `true` once the current query has delivered its first snapshot.
- `stop()` — disposes the query early. You rarely need it: the query is disposed when the component unmounts (or the surrounding `effectScope` stops).

All three refs are read-only. The source function is reactive: every ref or reactive property it reads is tracked, and when one changes the old query is disposed and a new one is created (with `data` back to `[]`, `ready` to `false` and `error` to `null`). Return `null` or `undefined` to run no query for now.

It also takes `liveOne` and `liveCount` queries: `data` then holds the document or `null` (`null` first), or the count (`0` first). `liveAggregate` and `liveSearch` queries work too, typed as the aggregate rows and the ranked `{ doc, score }` hits.

## useUndo

```ts
const { undo, redo, canUndo, canRedo } = useUndo(db);
```

`canUndo` and `canRedo` are read-only refs kept current for undo buttons; `undo()` and `redo()` resolve `false` when there was nothing to do. `db` may be a ref or getter. The database must be opened with `undo` enabled.

## In an Electron renderer

Set up the bridge as described in the [Electron bridge guide](https://nookdb.pages.dev/guides/electron-bridge/), then connect once and share the database:

```ts
// src/db.ts
import { connectNook } from '@nookdb/electron/renderer';
import { schema } from '../shared/schema';

export const db = await connectNook({ schema });
```

```vue
<!-- src/TodoList.vue -->
<script setup lang="ts">
import { ref } from 'vue';
import { useLive } from '@nookdb/vue';
import { db } from './db';

const showDone = ref(false);
const { data: todos, error } = useLive(() =>
  db.todos.live({ done: showDone.value }, { sort: { title: 'asc' } }),
);
</script>

<template>
  <label><input type="checkbox" v-model="showDone" /> Show done</label>
  <p v-if="error">Could not load todos: {{ error.message }}</p>
  <ul>
    <li v-for="todo in todos" :key="todo.id">{{ todo.title }}</li>
  </ul>
</template>
```

Toggling `showDone` disposes the old query and starts a new one.

## In the main process (or any Node.js code)

Vue's reactivity runs without a DOM, so the composable also works with a database opened by `nookdb` directly. Run it inside an `effectScope` and stop the scope to dispose the query:

```ts
import { effectScope, watch } from 'vue';
import { open } from 'nookdb';
import { useLive } from '@nookdb/vue';
import { schema } from './shared/schema';

const db = await open('./app.db', { schema });
const scope = effectScope();
scope.run(() => {
  const { data } = useLive(() => db.todos.live({ done: false }));
  watch(data, (list) => console.log(`${list.length} open todos`));
});
// later
scope.stop();
```

## Docs

- Guide: https://nookdb.pages.dev/guides/vue/
- Live queries: https://nookdb.pages.dev/guides/reactive-live/
- Change log and undo: https://nookdb.pages.dev/guides/change-log-undo/

## License

MIT
