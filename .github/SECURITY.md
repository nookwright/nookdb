# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 2.x     | Yes (current) |
| 1.x     | Security fixes, best effort |
| < 1.0   | No (pre-release; please upgrade) |

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories:

https://github.com/nookwright/nookdb/security/advisories/new

We aim to acknowledge reports within 72 hours and to ship a fix or mitigation within 14 days for critical issues.

Do **not** open a public issue for security reports.

## Scope

In-scope:
- The published npm packages: `nookdb`, `@nookdb/react`, `@nookdb/vue`, `@nookdb/svelte`, `@nookdb/solid`, `@nookdb/electron`, `@nookdb/cli`, `@nookdb/binding`, `@nookdb/binding-<triple>`.
- The crates.io package: `nookdb-core`.

Out of scope:
- Third-party Electron app code that consumes NookDB.
- Vulnerabilities in upstream dependencies (`redb`, `napi-rs`, Node, Electron) — report those upstream first; we will track and ship updates.

## Encryption at rest

Databases opened with `encryption: { key }` keep documents, ids, index entries and change log entries encrypted on disk (AES-256-GCM, keys derived with HKDF-SHA256, ids and encrypted index values replaced by HMAC-SHA256 tokens), and so do their backups. The implementation uses the audited RustCrypto crates (`aes-gcm`, `hmac`, `hkdf`, `sha2`, `zeroize`) and the OS random number generator; nookdb implements no cryptographic primitive itself.

It protects a database file or backup obtained without the key. It does not protect against code running in the process that holds the key, does not hide collection names, document counts, approximate sizes or change log times, and reveals which documents share a value of an indexed field unless that index is dropped. Fields marked `.plaintext()` are readable in their index and search entries by design. The [Encryption at rest guide](https://nookdb.pages.dev/guides/encryption/) has the full threat model.

Reports about the encryption design or implementation (a way to read or forge encrypted data without the key, key material in logs or errors, plaintext reaching the disk of an encrypted database) are in scope; please report them privately as above.
