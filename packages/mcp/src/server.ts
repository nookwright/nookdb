import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  NookInvalidArgError,
  NookStorageError,
  open,
  toDescriptor,
  type Collection,
  type Database,
  type DbEntry,
  type QueryOptions,
  type SchemaDatabase,
  type SchemaShape,
  type SortKey,
  type TxCollection,
} from 'nookdb';
import { MAX_RESULTS_LIMIT } from './args.js';
import { isLockedError, toolError, toolJson, type ToolResult } from './errors.js';
import { matchesFilter, sortDocuments, validateFilter, type RawDocument } from './raw-query.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json') as { version: string };

/** Options of {@link createNookMcpServer}. */
export interface NookMcpServerOptions {
  /** Path of an existing nookdb database file. It is never created. */
  path: string;
  /**
   * The app's schema (the object passed to `open(path, { schema })`). With
   * it the server runs typed queries in the core and offers `explain`;
   * without it the database is opened schema-less and read-only.
   */
  schema?: SchemaShape;
  /** Also expose `insert`, `update` and `delete`. Needs `schema`. Default `false`. */
  write?: boolean;
  /** Most documents one `find` call returns, 1 to 10000. Default 100. */
  maxResults?: number;
  /**
   * The 32-byte key of an encrypted database. Without it an encrypted file
   * is refused with `NookEncryptionError`.
   */
  encryptionKey?: Uint8Array;
}

/** A running server: connect `server` to a transport, `close()` when done. */
export interface NookMcpServer {
  /** The MCP server, ready for `server.connect(transport)`. */
  readonly server: McpServer;
  /** `typed` when opened with a schema, `raw` otherwise. */
  readonly mode: 'typed' | 'raw';
  /** Whether the write tools are exposed. */
  readonly writable: boolean;
  /** Closes the MCP server and releases the database file. Safe to call twice. */
  close(): Promise<void>;
}

/** Default `maxResults`. */
export const DEFAULT_MAX_RESULTS = 100;
/** Most documents sampled per collection by `describe_schema` without a schema. */
const SAMPLE_SIZE = 50;
/** Maximum raw entries fetched in one unencrypted scan batch. */
const RAW_BATCH_SIZE = 128;
/** Most characters of documents one `find` response carries. */
const MAX_RESPONSE_CHARS = 1_000_000;
/** Most documents one `insert` call takes. */
const MAX_INSERT_DOCUMENTS = 100;

// ── Tool input schemas ───────────────────────────────────────────────────────

const collectionArg = z
  .string()
  .min(1)
  .describe('Collection name, as returned by list_collections.');

const FILTER_HELP =
  'Filter object; omit or {} to match every document. ' +
  '{ field: value } matches equal values (several keys combine with AND). ' +
  '{ field: { op: operand } } uses operators: $ne, $in [..], $nin [..], $exists true|false, ' +
  '$gt/$gte/$lt/$lte (number with number, string with string; dates are ISO-8601 strings), ' +
  '$startsWith "prefix", $contains value (array fields), $all [..] (array fields). ' +
  '{ $or: [filter, ...] } and { $and: [filter, ...] } combine sub-filters. ' +
  'Fields are top-level only (no dotted paths). ' +
  'Example: { "role": "admin", "age": { "$gte": 18 } }';

const filterArg = z.record(z.string(), z.unknown()).optional().describe(FILTER_HELP);

const sortArg = z
  .array(
    z.object({
      field: z.string().min(1).describe('Top-level field to sort on.'),
      direction: z.enum(['asc', 'desc']).default('asc').describe('Sort direction (default asc).'),
    }),
  )
  .max(8)
  .optional()
  .describe(
    'Sort keys, highest priority first, e.g. [{ "field": "createdAt", "direction": "desc" }]. ' +
      'Null and missing values sort last in both directions.',
  );

const offsetArg = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Matching documents to skip before returning (default 0). Use nextOffset to page.');

const allArg = z
  .boolean()
  .optional()
  .describe(
    'Must be true to act on every document of the collection when no filter (or an empty filter) is given. ' +
      'Without it, a call without a filter is refused.',
  );

// ── Backends ────────────────────────────────────────────────────────────────

interface FindArgs {
  filter: Record<string, unknown>;
  sort: SortKey[];
  limit: number;
  offset: number;
}

interface Backend {
  readonly mode: 'typed' | 'raw';
  collectionNames(): Promise<string[]>;
  countAll(name: string): Promise<number>;
  find(name: string, args: FindArgs): Promise<unknown[]>;
  count(name: string, filter: Record<string, unknown>): Promise<number>;
  close(): void;
}

function typedBackend(db: SchemaDatabase<SchemaShape>, schema: SchemaShape): Backend {
  const coll = (name: string): Collection<unknown> =>
    (db as unknown as Record<string, Collection<unknown>>)[name]!;
  return {
    mode: 'typed',
    collectionNames: () => Promise.resolve(Object.keys(schema).sort()),
    countAll: (name) => coll(name).count(),
    find: (name, { filter, sort, limit, offset }) =>
      coll(name).find(filter, { sort, limit, offset }),
    count: (name, filter) => coll(name).count(filter),
    close: () => db.close(),
  };
}

function rawBackend(db: Database, encrypted: boolean): Backend {
  // This server owns the file exclusively and never writes in raw mode.
  // Encrypted keys need a single full read to recover document key order.
  async function scan(
    name: string,
    filter: Record<string, unknown>,
    visit?: (doc: RawDocument, index: number) => boolean,
  ): Promise<number> {
    validateFilter(filter);
    const all = isEmptyFilter(filter);
    let count = 0;
    let after: Buffer | undefined;
    for (;;) {
      const rows: DbEntry[] = encrypted
        ? await db.listCollection(name)
        : await db.listCollection(name, { limit: RAW_BATCH_SIZE, ...(after && { after }) });
      // Older bindings that ignore page options can repeat a full batch.
      if (!rows.length || (after && rows[0]!.key.compare(after) <= 0)) break;
      for (const { value } of rows) {
        let doc: unknown;
        try {
          doc = JSON.parse(value.toString('utf8'));
        } catch {
          continue; // A bytes-level value, not a JSON document.
        }
        if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) continue;
        const record = doc as RawDocument;
        if (!all && !matchesFilter(record, filter)) continue;
        count++;
        if (visit && !visit(record, count - 1)) return count;
      }
      if (encrypted || rows.length !== RAW_BATCH_SIZE) break;
      after = rows[rows.length - 1]!.key;
    }
    return count;
  }

  return {
    mode: 'raw',
    collectionNames: async () => (await db.listCollectionNames()).sort(),
    countAll: (name) => scan(name, {}),
    find: async (name, { filter, sort, limit, offset }) => {
      const needsSort = sort.length > 0;
      const rows: RawDocument[] = [];
      await scan(name, filter, (doc, index) => {
        if (needsSort || index >= offset) rows.push(doc);
        return needsSort || rows.length < limit;
      });
      return needsSort ? sortDocuments(rows, sort).slice(offset, offset + limit) : rows;
    },
    count: (name, filter) => scan(name, filter),
    close: () => db.close(),
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function guard(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return toolJson(await fn());
  } catch (err) {
    return toolError(err);
  }
}

function isEmptyFilter(filter: Record<string, unknown> | undefined): boolean {
  return filter === undefined || Object.keys(filter).length === 0;
}

function toSortKeys(sort: { field: string; direction: 'asc' | 'desc' }[] | undefined): SortKey[] {
  return (sort ?? []).map(({ field, direction }) => [field, direction] as const);
}

function jsonType(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

/** A field descriptor without the internal item name, plus its default. */
function describeField(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw };
  if (out.name === '__item__') delete out.name;
  if (typeof out.items === 'object' && out.items !== null) {
    out.items = describeField(out.items as Record<string, unknown>);
  }
  return out;
}

function describeTypedSchema(schema: SchemaShape, names: string[]): Record<string, unknown> {
  const collections: Record<string, unknown> = {};
  for (const name of names) {
    const builder = schema[name]!;
    const descriptor = JSON.parse(toDescriptor({ [name]: builder } as never)) as Record<
      string,
      { idField: string; fields: Record<string, unknown>[]; indexes: unknown[] }
    >;
    const desc = descriptor[name]!;
    collections[name] = {
      idField: desc.idField,
      fields: desc.fields.map((f) => {
        const field = describeField(f);
        const defaultVal = builder._fields[String(f.name)]?._state.defaultVal;
        if (defaultVal !== undefined) {
          field.default =
            typeof defaultVal === 'function' ? '(computed when inserted)' : defaultVal;
        }
        return field;
      }),
      indexes: desc.indexes,
    };
  }
  return {
    schema: true,
    note: 'The id field is generated on insert when omitted. Indexed fields make filters and sorts on them fast.',
    collections,
  };
}

async function describeRawCollections(
  backend: Backend,
  names: string[],
): Promise<Record<string, unknown>> {
  const collections: Record<string, unknown> = {};
  for (const name of names) {
    const sample = await backend.find(name, {
      filter: {},
      sort: [],
      limit: SAMPLE_SIZE,
      offset: 0,
    });
    // Field names come from stored documents: a Map, so a key such as
    // `__proto__` is just another name.
    const seen = new Map<string, { types: string[]; seenIn: number }>();
    for (const doc of sample as RawDocument[]) {
      for (const [field, value] of Object.entries(doc)) {
        let entry = seen.get(field);
        if (entry === undefined) {
          entry = { types: [], seenIn: 0 };
          seen.set(field, entry);
        }
        entry.seenIn += 1;
        const t = jsonType(value);
        if (!entry.types.includes(t)) entry.types.push(t);
      }
    }
    const fields: Record<string, { types: string[]; seenIn: number }> = {};
    for (const [field, entry] of seen) {
      entry.types.sort();
      Object.defineProperty(fields, field, {
        value: entry,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    collections[name] = { sampled: sample.length, fields };
  }
  return {
    schema: false,
    note:
      'No schema module was given, so field names and types below are sampled from up to ' +
      `${String(SAMPLE_SIZE)} stored documents per collection; constraints and indexes are unknown. ` +
      'Start the server with a schema module for exact details.',
    collections,
  };
}

/** Trims `docs` from the end until their JSON fits the response budget. */
function fitResponse(docs: unknown[]): { docs: unknown[]; trimmed: boolean } {
  let size = 2;
  const sizes = docs.map((d) => JSON.stringify(d).length + 1);
  let n = 0;
  while (n < docs.length && size + sizes[n]! <= MAX_RESPONSE_CHARS) {
    size += sizes[n]!;
    n++;
  }
  return { docs: docs.slice(0, n), trimmed: n < docs.length };
}

async function openDatabase(
  path: string,
  schema: SchemaShape | undefined,
  key: Uint8Array | undefined,
): Promise<{ backend: Backend; typedDb?: SchemaDatabase<SchemaShape> }> {
  let info;
  try {
    info = await stat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NookInvalidArgError(`database file not found: ${path}`);
    }
    throw err;
  }
  if (!info.isFile()) {
    throw new NookInvalidArgError(`not a database file: ${path}`);
  }
  try {
    const encryption = key === undefined ? {} : { encryption: { key } };
    if (schema === undefined)
      return { backend: rawBackend(await open(path, encryption), key !== undefined) };
    const typedDb = await open(path, { schema, ...encryption });
    return { backend: typedBackend(typedDb, schema), typedDb };
  } catch (err) {
    if (isLockedError(err)) {
      throw new NookStorageError(
        `the database file ${path} is in use by another process (an app probably has it open). ` +
          'A nookdb file can be open in one process at a time: close the app and start the server again.',
      );
    }
    throw err;
  }
}

function instructions(mode: 'typed' | 'raw', writable: boolean, maxResults: number): string {
  const lines = [
    'This server gives access to one local nookdb database (a document database: named collections of JSON documents).',
    'Start with list_collections, then describe_schema to learn the fields, then find or count.',
    `find returns at most ${String(maxResults)} documents per call; when "truncated" is true, call it again with offset set to "nextOffset".`,
  ];
  if (mode === 'raw') {
    lines.push(
      'Without a schema the server filters stored documents in key order. An unsorted find can stop once it knows whether another page exists. ' +
        'Sorting, counting and reading encrypted collections require a full scan.',
    );
  } else {
    lines.push(
      'Queries run in the database engine with its indexes; explain shows how a query runs. ' +
        'For counts, sums, averages, minimums or maximums (overall or per group), use aggregate instead of fetching documents.',
    );
  }
  lines.push(
    writable
      ? 'Write access is on: insert, update and delete change the database. Confirm destructive changes with the user first.'
      : 'Access is read-only.',
  );
  return lines.join('\n');
}

// ── Server ──────────────────────────────────────────────────────────────────

/**
 * Opens the database at `options.path` and builds an MCP server exposing it
 * through tools. Read-only unless `options.write` is set (which requires a
 * schema). Connect the returned `server` to a transport (stdio for local
 * MCP clients) and call `close()` to release the file.
 *
 * @throws {NookInvalidArgError} when the file does not exist, `maxResults`
 *   is out of range, or `write` is set without a schema.
 * @throws {NookStorageError} when another process has the file open.
 */
export async function createNookMcpServer(options: NookMcpServerOptions): Promise<NookMcpServer> {
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > MAX_RESULTS_LIMIT) {
    throw new NookInvalidArgError(
      `maxResults must be an integer from 1 to ${String(MAX_RESULTS_LIMIT)}, got ${String(maxResults)}`,
    );
  }
  const writable = options.write === true;
  const schema = options.schema;
  if (writable && schema === undefined) {
    throw new NookInvalidArgError(
      'write access needs the app schema (a schema module), so that every write is validated and indexes stay correct',
    );
  }

  const { backend, typedDb } = await openDatabase(options.path, schema, options.encryptionKey);

  const server = new McpServer(
    { name: 'nookdb', version: pkg.version },
    { instructions: instructions(backend.mode, writable, maxResults) },
  );

  const requireCollection = async (name: string): Promise<void> => {
    const names = await backend.collectionNames();
    if (!names.includes(name)) {
      const known = names.length === 0 ? '(none)' : names.join(', ');
      throw new NookInvalidArgError(
        `unknown collection ${JSON.stringify(name)}; collections: ${known}`,
      );
    }
  };

  const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

  server.registerTool(
    'list_collections',
    {
      title: 'List collections',
      description:
        'Lists the collections of the database with the number of documents in each. Call this first to learn which collection names the other tools accept.',
      inputSchema: {},
      annotations: readOnly,
    },
    () =>
      guard(async () => {
        const collections = [];
        for (const name of await backend.collectionNames()) {
          collections.push({ name, documents: await backend.countAll(name) });
        }
        return { collections };
      }),
  );

  server.registerTool(
    'describe_schema',
    {
      title: 'Describe schema',
      description:
        schema === undefined
          ? 'Describes the documents of each collection. No schema was given to this server, so it reports field names and JSON types sampled from stored documents.'
          : 'Describes each collection from the app schema: the id field, every field with its type and constraints (optional, nullable, min, max, int, email, regex, enum variants, array item type, default) and the indexes (unique or not, single or composite).',
      inputSchema: {
        collection: collectionArg
          .optional()
          .describe('Describe only this collection (default: all).'),
      },
      annotations: readOnly,
    },
    ({ collection }) =>
      guard(async () => {
        if (collection !== undefined) await requireCollection(collection);
        const names = collection === undefined ? await backend.collectionNames() : [collection];
        return schema === undefined
          ? describeRawCollections(backend, names)
          : describeTypedSchema(schema, names);
      }),
  );

  server.registerTool(
    'find',
    {
      title: 'Find documents',
      description:
        `Returns the documents of a collection that match a filter, optionally sorted and paged. At most ${String(maxResults)} documents are returned per call. ` +
        'The response has "documents", "returned", "offset", "limit" and "truncated"; when "truncated" is true more documents match, so call again with offset = "nextOffset". ' +
        'Use count to learn how many documents match without fetching them.',
      inputSchema: {
        collection: collectionArg,
        filter: filterArg,
        sort: sortArg,
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`Most documents to return (default and maximum ${String(maxResults)}).`),
        offset: offsetArg,
      },
      annotations: readOnly,
    },
    ({ collection, filter, sort, limit, offset }) =>
      guard(async () => {
        await requireCollection(collection);
        const pageSize = Math.min(limit ?? maxResults, maxResults);
        const start = offset ?? 0;
        const rows = await backend.find(collection, {
          filter: filter ?? {},
          sort: toSortKeys(sort),
          limit: pageSize + 1,
          offset: start,
        });
        const { docs, trimmed } = fitResponse(rows.slice(0, pageSize));
        const truncated = trimmed || rows.length > pageSize;
        const result: Record<string, unknown> = {
          collection,
          documents: docs,
          returned: docs.length,
          offset: start,
          limit: pageSize,
          truncated,
        };
        if (truncated) result.nextOffset = start + docs.length;
        if (trimmed) {
          result.note =
            'The page was cut short to keep the response small; fetch the rest with nextOffset.';
        }
        return result;
      }),
  );

  server.registerTool(
    'count',
    {
      title: 'Count documents',
      description:
        'Counts the documents of a collection that match a filter (every document when the filter is omitted).',
      inputSchema: { collection: collectionArg, filter: filterArg },
      annotations: readOnly,
    },
    ({ collection, filter }) =>
      guard(async () => {
        await requireCollection(collection);
        return { collection, count: await backend.count(collection, filter ?? {}) };
      }),
  );

  if (typedDb !== undefined) {
    registerTypedTools(server, typedDb, requireCollection, readOnly, writable, maxResults);
  }

  let closed = false;
  return {
    server,
    mode: backend.mode,
    writable,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await server.close();
      } finally {
        backend.close();
      }
    },
  };
}

function registerTypedTools(
  server: McpServer,
  db: SchemaDatabase<SchemaShape>,
  requireCollection: (name: string) => Promise<void>,
  readOnly: { readOnlyHint: true; openWorldHint: false },
  writable: boolean,
  maxResults: number,
): void {
  const coll = (name: string): Collection<unknown> =>
    (db as unknown as Record<string, Collection<unknown>>)[name]!;

  server.registerTool(
    'explain',
    {
      title: 'Explain a query',
      description:
        'Runs a find query and reports how the database executed it instead of the documents: "index" (the index read, or null), ' +
        '"kind" (id, eq, in, range, prefix, ordered or scan = every document read), "sortedByIndex", "residual" (part of the filter checked per document), ' +
        '"examined" and "returned" document counts. Use it to check whether a query uses an index.',
      inputSchema: {
        collection: collectionArg,
        filter: filterArg,
        sort: sortArg,
        limit: z.number().int().min(1).optional().describe('Limit of the query to explain.'),
        offset: offsetArg,
      },
      annotations: readOnly,
    },
    ({ collection, filter, sort, limit, offset }) =>
      guard(async () => {
        await requireCollection(collection);
        const options: QueryOptions = { sort: toSortKeys(sort) };
        if (limit !== undefined) options.limit = limit;
        if (offset !== undefined) options.offset = offset;
        const plan = await coll(collection).explain(filter ?? {}, options);
        return { collection, plan };
      }),
  );

  const fieldsArg = (what: string) =>
    z
      .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
      .optional()
      .describe(what);

  server.registerTool(
    'aggregate',
    {
      title: 'Aggregate documents',
      description:
        'Computes summaries in the database engine instead of returning documents: groups the documents matching a filter by groupBy fields and returns one row per group, ' +
        'e.g. { "status": "paid", "count": 12, "sum": { "total": 1234.5 }, "avg": { "total": 102.9 }, "min": { "createdAt": "..." }, "max": { "createdAt": "..." } }. ' +
        'Without groupBy it returns exactly one row over all matching documents. Missing and null values are skipped; sum of no values is 0, avg/min/max of no values are null. ' +
        `Rows are ordered by the group values unless sort is given; at most ${String(maxResults)} rows are returned per call. ` +
        'Prefer this over find when the question is "how many", "how much" or "per what".',
      inputSchema: {
        collection: collectionArg,
        filter: filterArg,
        groupBy: fieldsArg(
          'Field or fields to group by (not array fields). Omit for one row over everything.',
        ),
        count: z.boolean().optional().describe('Count the documents of each group.'),
        sum: fieldsArg('Number field(s) to sum.'),
        avg: fieldsArg('Number field(s) to average.'),
        min: fieldsArg('Number, string or date field(s) to take the smallest value of.'),
        max: fieldsArg('Number, string or date field(s) to take the largest value of.'),
        sort: z
          .array(
            z.object({
              key: z
                .string()
                .min(1)
                .describe('A groupBy field, "count", or an output such as "sum.total".'),
              direction: z.enum(['asc', 'desc']).default('asc'),
            }),
          )
          .max(8)
          .optional()
          .describe('Order of the rows, e.g. [{ "key": "sum.total", "direction": "desc" }].'),
        limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`Most rows to return (default and maximum ${String(maxResults)}).`),
      },
      annotations: readOnly,
    },
    ({ collection, filter, groupBy, count, sum, avg, min, max, sort, limit }) =>
      guard(async () => {
        await requireCollection(collection);
        const pageSize = Math.min(limit ?? maxResults, maxResults);
        const spec: Record<string, unknown> = { filter: filter ?? {}, limit: pageSize + 1 };
        if (groupBy !== undefined) spec.groupBy = groupBy;
        if (count !== undefined) spec.count = count;
        if (sum !== undefined) spec.sum = sum;
        if (avg !== undefined) spec.avg = avg;
        if (min !== undefined) spec.min = min;
        if (max !== undefined) spec.max = max;
        if (sort !== undefined) spec.sort = sort.map(({ key, direction }) => [key, direction]);
        const rows = await coll(collection).aggregate(spec as never);
        const truncated = rows.length > pageSize;
        const result: Record<string, unknown> = {
          collection,
          rows: rows.slice(0, pageSize),
          returned: Math.min(rows.length, pageSize),
          truncated,
        };
        if (truncated) {
          result.note = `More than ${String(pageSize)} groups match; narrow the filter, sort the rows or group by fewer fields.`;
        }
        return result;
      }),
  );

  if (!writable) return;

  const destructive = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const;

  server.registerTool(
    'insert',
    {
      title: 'Insert documents',
      description:
        `Inserts 1 to ${String(MAX_INSERT_DOCUMENTS)} documents into a collection in one transaction: if any document is invalid (schema check, unique index conflict), none is inserted. ` +
        'The id field and fields with defaults may be omitted; they are filled in. Dates are ISO-8601 strings. Call describe_schema first to see the fields.',
      inputSchema: {
        collection: collectionArg,
        documents: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .max(MAX_INSERT_DOCUMENTS)
          .describe('The documents to insert, e.g. [{ "title": "Buy milk", "done": false }].'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ collection, documents }) =>
      guard(async () => {
        await requireCollection(collection);
        await db.transaction(async (tx) => {
          const target = (tx as unknown as Record<string, TxCollection<unknown>>)[collection]!;
          for (const doc of documents) await target.insert(doc);
        });
        return { collection, inserted: documents.length };
      }),
  );

  server.registerTool(
    'update',
    {
      title: 'Update documents',
      description:
        'Updates every document matching a filter, atomically: if any result is invalid, nothing changes. Returns how many documents matched. ' +
        '"update" takes operators: $set { field: value }, $unset { field: true } (optional fields only), $inc { field: number }, ' +
        '$push { field: value } or { field: { "$each": [..] } } (array fields), $pull { field: value } (array fields). ' +
        'A plain object without operators is shorthand for $set. The id field cannot be changed. ' +
        'A call without a filter is refused unless all is true.',
      inputSchema: {
        collection: collectionArg,
        filter: filterArg,
        update: z
          .record(z.string(), z.unknown())
          .describe('Update operators, e.g. { "$set": { "done": true }, "$inc": { "views": 1 } }.'),
        all: allArg,
      },
      annotations: destructive,
    },
    ({ collection, filter, update, all }) =>
      guard(async () => {
        await requireCollection(collection);
        if (isEmptyFilter(filter) && all !== true) {
          throw new NookInvalidArgError(
            'refusing to update every document without a filter; pass a filter, or all: true to update the whole collection',
          );
        }
        const matched = await coll(collection).update(filter ?? {}, update);
        return { collection, matched };
      }),
  );

  server.registerTool(
    'delete',
    {
      title: 'Delete documents',
      description:
        'Deletes every document matching a filter and returns how many were deleted. This cannot be undone. ' +
        'A call without a filter is refused unless all is true.',
      inputSchema: { collection: collectionArg, filter: filterArg, all: allArg },
      annotations: destructive,
    },
    ({ collection, filter, all }) =>
      guard(async () => {
        await requireCollection(collection);
        if (isEmptyFilter(filter) && all !== true) {
          throw new NookInvalidArgError(
            'refusing to delete every document without a filter; pass a filter, or all: true to empty the whole collection',
          );
        }
        const deleted = await coll(collection).delete(filter ?? {});
        return { collection, deleted };
      }),
  );
}
