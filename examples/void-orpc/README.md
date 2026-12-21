# Read a Void response offline

The local Void route `POST /api/note` uses oRPC v2 and a NookDB Standard
Schema to return one sample note. The Node client uses Fate to persist that
result in `notes.db`. Only the client opens the database.

Use Node 24.22+ on the 24.x line or Node 26.12+, pnpm and Rust. From the
repository root, prepare the client packages and start the local server.

```sh
pnpm install --frozen-lockfile
pnpm build:napi:debug
pnpm --filter nookdb build
pnpm --filter @nookdb/fate build
pnpm --filter @nookdb/example-void-orpc dev
```

In a second terminal, run this from the repository root.

```sh
pnpm --filter @nookdb/example-void-orpc start
```

Expect `Online Pack the offline map`. Stop Vite with Ctrl+C, then run

```sh
pnpm --filter @nookdb/example-void-orpc start --offline
```

Expect `Offline Pack the offline map`. A fresh or expired cache produces
an offline cache miss. Offline mode never sends a request.

The example has a read-only endpoint. The adapter tests cover offline edits
and replay using a simulated transport. Run both test suites locally.

```sh
pnpm --filter @nookdb/fate test
pnpm --filter @nookdb/example-void-orpc test
```
