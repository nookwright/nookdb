# @nookdb/binding

Native Node.js binding (NAPI-rs) for [`nookdb`](https://www.npmjs.com/package/nookdb).

This package is the platform-dispatch loader. The actual native binary is delivered via one of the per-platform sibling packages, selected automatically by npm via `optionalDependencies`:

- `@nookdb/binding-darwin-x64`
- `@nookdb/binding-darwin-arm64`
- `@nookdb/binding-linux-x64-gnu`
- `@nookdb/binding-linux-arm64-gnu`
- `@nookdb/binding-linux-x64-musl`
- `@nookdb/binding-win32-x64-msvc`
- `@nookdb/binding-win32-arm64-msvc`

Seven targets ship prebuilt; there is no postinstall script and nothing to compile. Requires Node 22 or newer.

Do not depend on this package directly: install [`nookdb`](https://www.npmjs.com/package/nookdb), whose typed API wraps it.

```sh
npm install nookdb
```

Docs: https://nookdb.pages.dev/quick-start/

## License

MIT
