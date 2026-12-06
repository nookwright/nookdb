<img src="https://raw.githubusercontent.com/nookwright/nookdb/main/.github/assets/nookdb-icon.png" alt="" width="48" height="48" />

# @nookdb/react

React hooks for [`nookdb`](https://www.npmjs.com/package/nookdb): `useLive` keeps a component on the current result of a live query, and `useUndo` drives undo and redo buttons.

## Install

```sh
npm install @nookdb/react nookdb react
```

Peer dependencies: `nookdb ^2.0.0`, `react ^18 || ^19`.

## useLive

```tsx
import { useLive } from '@nookdb/react';

function AdminList({ db }) {
  const admins = useLive(() => db.users.live({ role: 'admin' }), [db]);
  return (
    <ul>
      {admins.map((u) => (
        <li key={u.id}>{u.email}</li>
      ))}
    </ul>
  );
}
```

`useLive(factory, deps)` creates the query once per `deps` change (compared like `useEffect` deps), disposes it on unmount, and re-renders when its value changes. A query error is thrown during render, so an error boundary can catch it.

It takes every kind of live query and types the value to match:

- `db.users.live(filter, options)`: an array, `[]` until the first snapshot
- `db.users.liveOne(id)` or `liveOne(filter, options)`: the document or `null`
- `db.users.liveCount(filter)`: a number, `0` until the first snapshot
- `db.orders.liveAggregate(spec)`: the aggregate rows
- `db.notes.liveSearch(query, options)`: the ranked `{ doc, score }` hits

The `db` can be a database from `open()` in `nookdb`, a renderer handle from `connectNook()` in `@nookdb/electron/renderer`, or a webview handle from `connectNook()` in `@nookdb/tauri`.

## useUndo

```tsx
import { useUndo } from '@nookdb/react';

function UndoButtons({ db }) {
  const { undo, redo, canUndo, canRedo } = useUndo(db);
  return (
    <>
      <button disabled={!canUndo} onClick={() => undo()}>
        Undo
      </button>
      <button disabled={!canRedo} onClick={() => redo()}>
        Redo
      </button>
    </>
  );
}
```

The database must be opened with `undo` enabled (`open(path, { schema, undo: true })`, or `openHost(path, { schema, undo: true, ... })` for an Electron renderer).

## Docs

- Live queries: https://nookdb.pages.dev/guides/reactive-live/
- Change log and undo: https://nookdb.pages.dev/guides/change-log-undo/
- Upgrading from 1.x: https://nookdb.pages.dev/guides/upgrading-to-2/

## License

MIT
