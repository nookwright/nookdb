# nookdb · electron-notes example

A two-window Electron + React + nookdb notes app showcasing reactive `live()` across the multi-process bridge.

## Run

```bash
pnpm install
pnpm --filter @nookdb/example-electron-notes dev
```

Two windows open side by side. Both connect to the same `notes.db` via the `@nookdb/electron` Host. Create a note in window A; it appears live in window B. Edit the title in B; A re-renders the sidebar immediately.

## What this example covers

- `openHost` opening two `BrowserWindow`s connected to one database (multi-window pattern).
- The schema handshake on connect (the renderer's schema must match the main process).
- React `useLive` driving the sidebar + the editor body.
- `Collection.update()` for edits from the renderer.
- Full-text search: `title`, `body` and `tags` are `.searchable()`, and the sidebar's search box drives `liveSearch()` (results stay current while either window edits).

For a simpler single-window demo, see [`examples/electron-todo`](../electron-todo/).
