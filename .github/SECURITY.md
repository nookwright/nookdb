# Security Policy

## Supported versions

| Version | Supported                                          |
| ------- | -------------------------------------------------- |
| 2.x     | Yes (current): all security fixes                  |
| 1.x     | Critical fixes only, best effort, until 2027-06-30 |
| < 1.0   | No (pre-release; please upgrade)                   |

## Reporting a vulnerability

Report vulnerabilities privately through GitHub Security Advisories:

https://github.com/nookwright/nookdb/security/advisories/new

If you cannot use GitHub's private reporting, email [nookwright@proton.me](mailto:nookwright@proton.me) instead. Do not put the details in a public issue.

Do **not** open a public issue for a security report. We aim to acknowledge a report within 72 hours and to ship a fix or mitigation within 14 days for critical issues. Tell us how you would like to be credited in the advisory.

A useful report says which package and version, what an attacker controls (a renderer page, a database or backup file, a CLI argument, a request to Studio...), what they gain, and the smallest reproduction you have.

## Scope

In scope:

- The npm packages `nookdb`, `@nookdb/binding` (and its per-platform packages), `@nookdb/electron`, `@nookdb/tauri`, `@nookdb/studio`, `@nookdb/mcp`, `@nookdb/cli`, `@nookdb/react`, `@nookdb/vue`, `@nookdb/svelte`, `@nookdb/solid`.
- The crates `nookdb-core` and `tauri-plugin-nookdb`.

Out of scope:

- Application code that uses nookdb, including authorizers and capability files an application writes.
- Vulnerabilities in upstream dependencies (`redb`, `napi-rs`, RustCrypto, Node.js, Electron, Tauri). Report those upstream first; we track them and ship updates.
- Anything that needs code already running with the application's privileges (in the main process, the Tauri core, or the CLI's process): such code can open the database directly.

## Threat model

nookdb is an embedded database. Everything below assumes the process that opens the database (the Electron main or utility process, the Tauri core, a Node script) is trusted. What nookdb defends against is untrusted _input_ reaching it.

### Renderer and webview bridges (`@nookdb/electron`, `@nookdb/tauri`)

A renderer or webview is treated as untrusted: it may be running injected script.

- Every request is validated (shape, types, JSON payloads) before anything runs; a malformed request is refused, never thrown at the host.
- Every operation goes through the authorizer (Electron) or the capability scopes (Tauri). With no authorizer, `openHost` refuses everything. `allowCollections([...])` allows whole collections; a read that `include`s a relation, a `delete` that cascades through `onDelete: 'cascade'` / `'setNull'`, and change log and undo requests are allowed only when every collection they reach is allowed.
- Renderer transactions, subscriptions and uploads belong to the connection that opened them; another window cannot use their ids. Each connection has bounded transactions (16 open, 30 s each by default), subscriptions (1024 by default), and uploads (four in progress, each limited to the declared size and `maxAttachmentSize`).
- Encryption keys never cross the bridge.

What the authorizer does **not** do:

- It does not look at who is asking unless you write it to. `allowCollections` and `PermissiveAuthorizer` give every page loaded in an attached window the same access, so block navigation to other origins or check `sender.origin`.
- It does not hide side channels of allowed operations: writing a reference reveals whether the referenced id exists, `watchHistory` pings reveal that something was committed, and a `find` without `limit` returns every matching document. See "What an authorizer does not see" in the Electron bridge guide.
- It does not limit CPU: a window allowed to query can run many large queries at once.

### Files (`.db`, `.nbkp` backups, imports)

A database or backup file may come from an attacker (a shared file, a restored backup, a download). Opening, verifying or restoring a hostile file must fail with `NookCorruptionError` (or another typed error), not crash the process or allocate without bound. Restoring an _unencrypted_ backup writes whatever it contains: only encrypted backups are authenticated.

### Encryption at rest

Databases opened with `encryption: { key }` keep documents, ids, index entries, change log entries and attachment content encrypted on disk (AES-256-GCM with random 96-bit nonces, keys derived with HKDF-SHA256, ids and encrypted index values replaced by HMAC-SHA256 tokens), and so do their backups. The implementation uses the RustCrypto crates (`aes-gcm`, `hmac`, `hkdf`, `sha2`, `zeroize`) and the OS random number generator; nookdb implements no cryptographic primitive itself.

It protects a database file or backup obtained without the key. It does not protect against code running in the process that holds the key; does not hide collection names, the names of indexed and searchable fields, document counts, approximate sizes or change log timing; reveals which documents share a value of an indexed field unless that index is dropped; and does not detect a record (or the whole file) being rolled back to an older encrypted version or deleted. Fields marked `.plaintext()` are readable in their index and search entries by design. Rekey before about 2^32 values have been written under one key. The [Encryption at rest guide](https://nookdb.js.org/guides/encryption/) has the full threat model.

### Development tools (`@nookdb/studio`, `@nookdb/mcp`, `@nookdb/cli`)

- **Studio** is a development tool. Its server binds to the loopback interface only, requires a random per-session token, checks the `Host` and `Origin` headers (against DNS rebinding and cross-site requests), and is read-only unless started with writes enabled. Do not ship Studio in a packaged app; `openStudio` refuses to run in one unless passed `allowPackaged`. `withStudio` lets Studio windows (recognized by the `webContents.id` of a window `openStudio` created, which a page cannot choose) past your authorizer: reads always, writes only when opened with `write: true`. Use it in development builds only.
- **The MCP server** is read-only unless started with `--write`. Everything it can read is sent to the MCP client (and so to the model behind it); point it only at data you are willing to share that way.
- **The CLI** loads the schema, migration and authorizer modules you name, which runs their code with your privileges: only pass modules you trust. Prefer `--key-file` (readable only by you) or an environment variable over a key on the command line, where other local users may see it in the process list. `export --format csv` prefixes text cells that a spreadsheet would read as a formula (`=`, `+`, `-`, `@`, tab, carriage return) with an apostrophe, and `import` removes it again; `--no-escape-formulas` turns this off. Exported files are plain text even when the database is encrypted.

Reports about the encryption design or implementation (a way to read or forge encrypted data without the key, key material in logs or errors, plaintext reaching the disk of an encrypted database) are in scope; please report them privately as above.
