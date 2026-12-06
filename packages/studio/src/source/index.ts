/**
 * `@nookdb/studio/source`: the browser-safe data layer of nookdb Studio.
 * No Node built-ins, no native binding: it runs in the Studio UI, in an
 * Electron renderer and in Node.
 */
export {
  createStudioSource,
  type CollectionLike,
  type Explainer,
  type LiveLike,
  type StudioSourceOptions,
} from './create-source.js';
export {
  describeCollection,
  describeCollections,
  parseDescriptor,
  relationNameOf,
  type RawCollection,
  type RawDescriptor,
  type RawField,
  type RawIndex,
} from './describe.js';
export { canonicalJson, schemaFromDescriptor } from './descriptor-schema.js';
export {
  describeError,
  errorKind,
  fromWireError,
  StudioReadOnlyError,
  toWireError,
  type WireError,
} from './errors.js';
export { FIELD_OPERATORS, parseAggregateSpec, parseFilter, type FilterResult } from './filter.js';
export { dispatchRpc, isRpcMethod, RPC_METHODS, WRITE_METHODS, type RpcMethod } from './rpc.js';
export * from './types.js';
