/**
 * The base error classes. Kept free of Node built-ins so the browser-safe
 * `nookdb/schema` entry can share them with the main entry (one class, so
 * `instanceof` works across both).
 */
import type { PlatformDescriptor } from './loader.js';

export class NookError extends Error {
  override readonly name: string = 'NookError';
  /**
   * Set on an error from `insertMany`: the zero-based position, in the
   * array passed to it, of the document that could not be inserted.
   * `undefined` for every other error.
   */
  index?: number;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    // Restore the prototype chain after `super(message)` so `instanceof`
    // works in environments that transpile `class` to ES5 functions
    // (sub-ES2015 targets). `new.target` is the class actually constructed,
    // so this covers every subclass, including those without a
    // constructor of their own. On ES2022 emit this is a no-op.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class NookPlatformError extends NookError {
  override readonly name = 'NookPlatformError';
  constructor(
    message: string,
    public readonly descriptor: PlatformDescriptor,
  ) {
    // The base constructor restores the prototype (of a subclass too).
    super(message);
  }
}
