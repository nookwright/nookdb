import { createRequire } from 'node:module';
import { NookError, NookPlatformError } from './error-base.js';

export { NookError, NookPlatformError };

const require = createRequire(import.meta.url);

export type SupportedPlatform = 'win32' | 'darwin' | 'linux';
export type SupportedArch = 'x64' | 'arm64';
export type SupportedLibc = 'glibc' | 'musl' | null;

export interface PlatformDescriptor {
  platform: SupportedPlatform | (string & NonNullable<unknown>);
  arch: SupportedArch | (string & NonNullable<unknown>);
  libc: SupportedLibc;
}

/**
 * The package holding the prebuilt binary for each target: the per-platform
 * packages `@nookdb/binding` installs as optional dependencies.
 */
const SUPPORTED_TARGETS: Readonly<Record<string, string>> = Object.freeze({
  'win32:x64:null': '@nookdb/binding-win32-x64-msvc',
  'win32:arm64:null': '@nookdb/binding-win32-arm64-msvc',
  'darwin:x64:null': '@nookdb/binding-darwin-x64',
  'darwin:arm64:null': '@nookdb/binding-darwin-arm64',
  'linux:x64:glibc': '@nookdb/binding-linux-x64-gnu',
  'linux:arm64:glibc': '@nookdb/binding-linux-arm64-gnu',
  'linux:x64:musl': '@nookdb/binding-linux-x64-musl',
});

/**
 * Maps a runtime platform descriptor to the npm package name that ships
 * the precompiled binding for that target.
 *
 * Throws {@link NookPlatformError} when the target is not in the v1
 * support matrix.
 */
export function resolveBindingPackageName(descriptor: PlatformDescriptor): string {
  const key = `${descriptor.platform}:${descriptor.arch}:${descriptor.libc ?? 'null'}`;
  const pkg = SUPPORTED_TARGETS[key];
  if (pkg === undefined) {
    throw new NookPlatformError(
      `Nook does not ship a prebuilt binary for platform '${descriptor.platform}-${descriptor.arch}'${
        descriptor.libc ? ` (libc=${descriptor.libc})` : ''
      }. Supported targets: ${Object.values(SUPPORTED_TARGETS).join(', ')}. To use nookdb on this platform, build the binding from a checkout of the repository with Rust installed (\`pnpm build:napi\`).`,
      descriptor,
    );
  }
  return pkg;
}

/**
 * Detects the current platform descriptor from `process`.
 *
 * `libc` is currently a stub: glibc on Linux, null elsewhere. musl is
 * not detected.
 */
export function detectPlatform(): PlatformDescriptor {
  const platform = process.platform;
  const arch = process.arch;
  const libc: SupportedLibc = platform === 'linux' ? 'glibc' : null;
  return { platform, arch, libc };
}

interface BindingModule {
  // Class constructors get exposed via the napi-rs generated `index.js` as
  // properties of the module object. We type the shape minimally; the real
  // Database type lives in `database.ts`.
  Database: unknown;
}

let cachedBinding: BindingModule | null = null;

/**
 * Loads the platform-appropriate native binding. The result is cached;
 * subsequent calls return the same instance.
 *
 * `@nookdb/binding` (a dependency of this package) picks the per-platform
 * package for this machine, musl included, or the in-tree build in a source
 * checkout. The per-platform package is also tried directly, for installs
 * that hoisted it next to this package.
 */
export function loadBinding(): BindingModule {
  if (cachedBinding !== null) {
    return cachedBinding;
  }

  const descriptor = detectPlatform();
  const platformPackage = resolveBindingPackageName(descriptor);

  try {
    cachedBinding = require('@nookdb/binding') as BindingModule;
    return cachedBinding;
  } catch (bindingErr) {
    try {
      cachedBinding = require(platformPackage) as BindingModule;
      return cachedBinding;
    } catch {
      throw new NookPlatformError(
        `Failed to load the nookdb native binding for ${descriptor.platform}-${descriptor.arch}: ${
          (bindingErr as Error).message
        }\nThe binary ships in '${platformPackage}', an optional dependency of '@nookdb/binding': ` +
          `reinstall your dependencies without --no-optional / --omit=optional, on the platform ` +
          `the app runs on. In a source checkout, run \`pnpm build:napi\` first.`,
        descriptor,
      );
    }
  }
}
