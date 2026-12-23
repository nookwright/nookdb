/**
 * `nookdb/schema`: the browser-safe part of nookdb.
 *
 * Everything here runs without Node built-ins and without the native
 * binding: the schema builder, the descriptor, the error classes, the
 * `LiveQuery` handle and the collection types. Code that runs in an
 * Electron renderer (or any browser bundle) imports from here; `open`
 * and the binding stay in the main `nookdb` entry.
 *
 * Both entries share the same module files, so an error thrown through one
 * is `instanceof` the classes exported by the other.
 */

export { s, toDescriptor } from './schema/s.js';
export type {
  AnyBuilder,
  AttachmentBuilder,
  DocOf,
  OnDelete,
  RefOptions,
  RelationName,
  TimestampsOptions,
} from './schema/s.js';
export { relationName, relationsOf } from './relations.js';
export type {
  IncludeKey,
  RelationInfo,
  RelationMap,
  RelationsOf,
  WithIncluded,
} from './relations.js';
export type { FromOptions } from './schema/from.js';
export type {
  AttachmentData,
  AttachmentField,
  AttachmentMeta,
  AttachmentMethods,
  AttachmentStream,
  CollectionAttachmentMethods,
  PutAttachmentOptions,
  StoredAttachment,
} from './attachments.js';
export type { StandardSchemaV1 } from './schema/standard-schema.js';
export { assertCollectionNamesAllowed, RESERVED_COLLECTION_NAMES } from './database.js';
export type {
  Migration,
  MigrationStatus,
  SchemaDatabase,
  SchemaShape,
  TransactionOptions,
  TxCollection,
  TxProxy,
} from './database.js';
export { idFieldOf, liveOneFilter, serializeUpdate } from './collection.js';
export { serializeMutationFilter } from './mutation-filter.js';
export { serializeAggregate } from './aggregate.js';
export type { FieldCondition, FieldOperators, Filter, QueryPlan } from './filter.js';
export type {
  AggregatePlan,
  AggregateRow,
  AggregateSortField,
  AggregateSortKey,
  AggregateSpec,
  ExactAggregateSpec,
  GroupableField,
  NumberField,
  OrderableField,
} from './aggregate.js';
export type {
  Collection,
  CollectionBuilderLike,
  IncludeOptions,
  PlainOptions,
  InsertDoc,
  QueryOptions,
  SortKey,
  UpdateOperator,
  UpdateOperators,
  UpdateOps,
  UpdatePatch,
  UpsertResult,
} from './collection.js';
export type {
  SearchClausePlan,
  SearchFieldTerms,
  SearchHit,
  SearchOptions,
  SearchPlan,
} from './search.js';
export { liveSearchOptionsJson, serializeSearchOptions } from './search.js';
export { LiveQuery, livePlaceholder } from './live.js';
export {
  defineHistoryMembers,
  HISTORY_MEMBER_NAMES,
  makeHistoryMembers,
  NookChangeLogTrimmedError,
  NookUndoConflictError,
  watchCommits,
  sharedWatch,
} from './changes.js';
export type {
  ChangeEntry,
  ChangeLogApi,
  ChangeLogPage,
  ChangeLogReadOptions,
  ChangeOp,
  ChangesOptions,
  ChangeStream,
  HistoryBackend,
  HistoryControl,
  HistoryMembers,
  SchemaChange,
  UndoOutcomeWire,
  UndoSource,
  UndoState,
} from './changes.js';
export type { LiveIdleValue, LiveKind, LiveNative } from './live.js';
export {
  NookError,
  NookStorageError,
  NookCorruptionError,
  NookConflictError,
  NookTransactionError,
  NookInvalidArgError,
  NookClosedError,
  NookSchemaError,
  NookMigrationError,
  NookReferenceError,
  NookEncryptionError,
  NookPlatformError,
  mapNativeError,
  withDocumentIndex,
} from './errors.js';
