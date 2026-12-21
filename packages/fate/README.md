# @nookdb/fate

Store a Fate client's read cache, client state and pending mutations in a
NookDB collection. This workspace package is unreleased. It implements the
[Fate persistence storage contract](https://github.com/nkzw-tech/fate/blob/main/docs/guide/persistence.md)
and is tested against `@nkzw/fate` 3.3.0.

```ts
import { createPersistence } from '@nkzw/fate/persistence';
import { createNookStorage, fateSchema } from '@nookdb/fate';
import { open } from 'nookdb';

const db = await open('local.db', { schema: fateSchema });
const persistence = createPersistence({
  key: 'workspace:7:user:42',
  storage: createNookStorage(db),
});
```

Pass `persistence` to your Fate client. Choose a distinct key per account and
workspace. Flush and dispose its session before closing the database.
For an existing schema, spread `...fateSchema` into it and follow your normal
migration process. Reserve the `fate` collection for this adapter. Prefer a
dedicated file if application transactions can overlap background writes.
NookDB rejects overlapping transactions on the same handle.

The adapter imports only `nookdb/schema` at runtime. A Tauri webview can pass
a handle from `connectNook({ schema: fateSchema })` instead of opening a Node
database. The integration tests use the Node binding.

Writes are atomic and excluded from undo. Named locks use Web Locks where
available, with an in-memory fallback shared by one module instance. Use a
single persistence owner when clients cannot share locks. See the
[example](../../examples/void-orpc) and [guide](../../docs/src/content/docs/guides/fate.mdx).
