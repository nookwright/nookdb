import { readFile } from 'node:fs/promises';
import { Option, type Command } from 'commander';
import {
  NookConflictError,
  NookInvalidArgError,
  NookReferenceError,
  NookSchemaError,
  relationsOf,
  type SchemaDatabase,
  type SchemaShape,
} from 'nookdb';
import { CsvSyntaxError, parseCsv } from '../csv.js';
import { addKeyOption, databaseKey, usingKey } from '../keys.js';
import { printJson, printLine } from '../render.js';
import {
  FORMATS,
  collectionInfo,
  formatFromPath,
  openWithSchema,
  valueForCell,
  type CollectionInfo,
  type DataFormat,
  type FieldInfo,
} from '../transfer.js';
import { isRecord, loadSchemaModule } from '../user-module.js';

export interface ImportCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

type Mode = 'insert' | 'upsert';

interface ImportOpts {
  collection: string;
  schema: string;
  format?: DataFormat;
  mode: Mode;
  dryRun: boolean;
  ignoreUnknown: boolean;
  escapeFormulas: boolean;
  json: boolean;
  keyFile?: string;
}

type Doc = Record<string, unknown>;

/** One input record: its 1-based number, the line it starts on, the document. */
interface Rec {
  n: number;
  line?: number;
  doc: Doc;
}

export interface RecordError {
  record?: number;
  line?: number;
  field?: string;
  message: string;
}

/** How many errors are reported before the import stops looking. */
const MAX_ERRORS = 20;
/** Records validated together before narrowing a failure down to one record. */
const PROBE_CHUNK = 200;

interface TxColl {
  insert(doc: Doc): Promise<void>;
  find(filter: Doc): Promise<Doc[]>;
  upsert(doc: Doc): Promise<'inserted' | 'replaced'>;
  delete(filter: Doc): Promise<number>;
  count(filter?: Doc): Promise<number>;
}

// ── Reading the input ────────────────────────────────────────────────────────

interface Parsed {
  records: Rec[];
  errors: RecordError[];
}

function fieldOf(message: string): string | undefined {
  return /field "([^"]+)"/.exec(message)?.[1];
}

function recordError(rec: { n: number; line?: number | undefined }, message: string): RecordError {
  const err: RecordError = { record: rec.n, message };
  if (rec.line !== undefined) err.line = rec.line;
  const field = fieldOf(message);
  if (field !== undefined) err.field = field;
  return err;
}

function isDoc(v: unknown): v is Doc {
  return isRecord(v) && !Array.isArray(v);
}

function parseJson(text: string, file: string): Parsed {
  if (text.trim() === '') return { records: [], errors: [] };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`[invalid_arg] ${file}: invalid JSON: ${reason}`);
  }
  if (!Array.isArray(data)) {
    throw new Error(`[invalid_arg] ${file} must hold a JSON array of documents`);
  }
  const parsed: Parsed = { records: [], errors: [] };
  data.forEach((item: unknown, i) => {
    const n = i + 1;
    if (isDoc(item)) parsed.records.push({ n, doc: item });
    else parsed.errors.push(recordError({ n }, 'not a JSON object'));
  });
  return parsed;
}

function parseJsonl(text: string): Parsed {
  const parsed: Parsed = { records: [], errors: [] };
  const lines = text.split(/\r?\n/);
  let n = 0;
  lines.forEach((content, i) => {
    if (content.trim() === '') return;
    n += 1;
    const pos = { n, line: i + 1 };
    let item: unknown;
    try {
      item = JSON.parse(content);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      parsed.errors.push(recordError(pos, `invalid JSON: ${reason}`));
      return;
    }
    if (isDoc(item)) parsed.records.push({ ...pos, doc: item });
    else parsed.errors.push(recordError(pos, 'not a JSON object'));
  });
  return parsed;
}

/** A CSV column whose field is never empty: required, not nullable, no default. */
function needsColumn(f: FieldInfo): boolean {
  return !f.optional && !f.nullable && !f.hasDefault && f.type !== 'id';
}

function parseCsvRecords(
  text: string,
  file: string,
  info: CollectionInfo,
  ignoreUnknown: boolean,
  unescapeFormulas: boolean,
): Parsed {
  let rows;
  try {
    rows = parseCsv(text);
  } catch (err) {
    if (err instanceof CsvSyntaxError) throw new Error(`[invalid_arg] ${file}: ${err.message}`);
    throw err;
  }
  const [header, ...data] = rows;
  if (header === undefined) return { records: [], errors: [] };

  const byName = new Map(info.fields.map((f) => [f.name, f]));
  const columns: (FieldInfo | undefined)[] = [];
  const seen = new Set<string>();
  for (const cell of header.cells) {
    const name = cell.value;
    if (seen.has(name)) throw new Error(`[invalid_arg] ${file}: duplicate column "${name}"`);
    seen.add(name);
    const field = byName.get(name);
    if (field === undefined && !ignoreUnknown) {
      throw new Error(
        `[invalid_arg] ${file}: unknown column "${name}" (not a field of ${info.name}; pass --ignore-unknown to skip it)`,
      );
    }
    columns.push(field);
  }
  for (const f of info.fields) {
    if (!seen.has(f.name) && needsColumn(f)) {
      throw new Error(
        `[invalid_arg] ${file}: missing column "${f.name}" (required by ${info.name})`,
      );
    }
  }
  // A field without a column is read as an empty cell in every row.
  const absent = info.fields.filter((f) => !seen.has(f.name));

  const parsed: Parsed = { records: [], errors: [] };
  data.forEach((row, i) => {
    const pos = { n: i + 1, line: row.line };
    if (row.cells.length !== columns.length) {
      parsed.errors.push(
        recordError(pos, `expected ${columns.length} cells, got ${row.cells.length}`),
      );
      return;
    }
    const doc: Doc = {};
    let ok = true;
    const put = (field: FieldInfo, cell: { value: string; quoted: boolean }): void => {
      const res = valueForCell(field, cell, unescapeFormulas);
      if ('error' in res) {
        parsed.errors.push(recordError(pos, res.error));
        ok = false;
      } else if ('value' in res) {
        doc[field.name] = res.value;
      }
    };
    row.cells.forEach((cell, c) => {
      const field = columns[c];
      if (field !== undefined) put(field, cell);
    });
    for (const f of absent) put(f, { value: '', quoted: false });
    if (ok) parsed.records.push({ ...pos, doc });
  });
  return parsed;
}

async function readInput(
  file: string,
  format: DataFormat,
  info: CollectionInfo,
  opts: ImportOpts,
): Promise<Parsed> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`[invalid_arg] cannot read ${file}: ${reason}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  if (format === 'csv')
    return parseCsvRecords(text, file, info, opts.ignoreUnknown, opts.escapeFormulas);
  const parsed = format === 'json' ? parseJson(text, file) : parseJsonl(text);
  if (opts.ignoreUnknown) {
    const known = new Set(info.fields.map((f) => f.name));
    for (const rec of parsed.records) {
      for (const key of Object.keys(rec.doc)) if (!known.has(key)) delete rec.doc[key];
    }
  }
  return parsed;
}

// ── Checks across records ────────────────────────────────────────────────────

/**
 * Finds records that repeat the id or a unique-index value of an earlier
 * record. Such records are reported with both record numbers and removed.
 */
function checkDuplicates(
  records: Rec[],
  info: CollectionInfo,
): { records: Rec[]; errors: RecordError[] } {
  const errors: RecordError[] = [];
  const kept: Rec[] = [];
  const ids = new Map<string, number>();
  const uniques = info.uniqueIndexes.map((fields) => ({ fields, seen: new Map<string, number>() }));
  for (const rec of records) {
    let dup: string | undefined;
    const id = rec.doc[info.idField];
    if (typeof id === 'string') {
      const first = ids.get(id);
      if (first !== undefined) dup = `duplicate id ${JSON.stringify(id)} (also in record ${first})`;
    }
    if (dup === undefined) {
      for (const u of uniques) {
        const values = u.fields.map((f) => rec.doc[f]);
        if (values.some((v) => v === null || v === undefined)) continue;
        const first = u.seen.get(JSON.stringify(values));
        if (first !== undefined) {
          const on = u.fields.map((f) => `"${f}"`).join(', ');
          dup = `duplicate value for unique index on ${on} (also in record ${first})`;
          break;
        }
      }
    }
    if (dup !== undefined) {
      errors.push(recordError(rec, dup));
      continue;
    }
    if (typeof id === 'string') ids.set(id, rec.n);
    for (const u of uniques) {
      const values = u.fields.map((f) => rec.doc[f]);
      if (values.some((v) => v === null || v === undefined)) continue;
      u.seen.set(JSON.stringify(values), rec.n);
    }
    kept.push(rec);
  }
  return { records: kept, errors };
}

// ── Writing ──────────────────────────────────────────────────────────────────

/**
 * Thrown to roll a probe transaction back. Not an `Error`: the transaction
 * wrapper converts thrown errors to database errors but passes other
 * values through unchanged.
 */
const PROBE_ROLLBACK: unique symbol = Symbol('probe rollback');

function isRecordFailure(err: unknown): err is Error {
  return (
    err instanceof NookSchemaError ||
    err instanceof NookConflictError ||
    err instanceof NookInvalidArgError ||
    err instanceof NookReferenceError
  );
}

/** The core's message without its kind prefix (`schema error: ` …). */
function coreMessage(err: Error): string {
  return err.message.replace(
    /^(?:schema error|write conflict|invalid argument|reference error): /,
    '',
  );
}

/** `true` when a reference (`s.ref`) of some collection of `schema` targets `name`. */
function isReferenced(schema: SchemaShape, name: string): boolean {
  return Object.values(schema).some((b) =>
    [...relationsOf(b).values()].some((r) => r.collection === name),
  );
}

class Importer {
  /**
   * In a collection other documents reference, deleting a document would
   * apply its `onDelete` rule, so upsert mode never deletes there.
   */
  private readonly referenced: boolean;

  constructor(
    private readonly db: SchemaDatabase<SchemaShape>,
    private readonly info: CollectionInfo,
    private readonly mode: Mode,
    schema: SchemaShape,
  ) {
    this.referenced = isReferenced(schema, info.name);
  }

  private collection(tx: Record<string, TxColl>): TxColl {
    const coll = tx[this.info.name];
    if (coll === undefined)
      throw new Error(`[invalid_arg] no collection "${this.info.name}" in the schema`);
    return coll;
  }

  private idsOf(records: Rec[]): string[] {
    const ids: string[] = [];
    for (const r of records) {
      const id = r.doc[this.info.idField];
      if (typeof id === 'string') ids.push(id);
    }
    return ids;
  }

  /**
   * The ids of stored documents (among `records`' ids) holding a unique
   * value that another record of the batch takes over: two records swap
   * an email, say. Upserting them one by one would trip the unique index
   * on the first one, so these documents are deleted before the batch is
   * upserted. Empty without unique indexes, and in a collection other
   * documents reference (a delete would apply their `onDelete` rule; there a
   * swap is refused with the index's conflict error).
   */
  private async movers(coll: TxColl, records: Rec[]): Promise<string[]> {
    const unique = this.info.uniqueIndexes;
    if (unique.length === 0 || this.referenced) return [];
    const ids = this.idsOf(records);
    if (ids.length === 0) return [];
    const idField = this.info.idField;
    const stored = await coll.find({ [idField]: { $in: ids } });
    if (stored.length === 0) return [];
    const keyOf = (fields: string[], doc: Doc): string | undefined => {
      const values = fields.map((f) => doc[f]);
      return values.some((v) => v === undefined || v === null) ? undefined : JSON.stringify(values);
    };
    const movers = new Set<string>();
    for (const fields of unique) {
      const holder = new Map<string, string>();
      for (const d of stored) {
        const k = keyOf(fields, d);
        if (k !== undefined) holder.set(k, d[idField] as string);
      }
      for (const r of records) {
        const k = keyOf(fields, r.doc);
        const owner = k === undefined ? undefined : holder.get(k);
        if (owner !== undefined && owner !== r.doc[idField]) movers.add(owner);
      }
    }
    return [...movers];
  }

  /**
   * Buffers the writes for `records` in `tx`. In upsert mode each record is
   * upserted: it replaces the stored document with its id as a whole, or is
   * inserted. Stored documents whose unique value moves to another record
   * of the batch are deleted first (see {@link movers}). Resolves to how
   * many documents were replaced.
   */
  private async stage(tx: Record<string, TxColl>, records: Rec[]): Promise<number> {
    const coll = this.collection(tx);
    if (this.mode === 'insert') {
      for (const r of records) await coll.insert(r.doc);
      return 0;
    }
    const movers = await this.movers(coll, records);
    let replaced = 0;
    if (movers.length > 0) {
      replaced = await coll.delete({ [this.info.idField]: { $in: movers } });
    }
    for (const r of records) {
      if ((await coll.upsert(r.doc)) === 'replaced') replaced += 1;
    }
    return replaced;
  }

  /** Writes every record in one transaction. */
  async write(records: Rec[]): Promise<{ inserted: number; replaced: number }> {
    return this.db.transaction(async (tx) => {
      const replaced = await this.stage(tx as unknown as Record<string, TxColl>, records);
      return { inserted: records.length - replaced, replaced };
    });
  }

  /**
   * Stages `records` in a transaction that is always rolled back, forcing
   * the database to validate them. Resolves to the validation error, if any.
   */
  async probe(records: Rec[]): Promise<Error | undefined> {
    try {
      await this.db.transaction(async (tx) => {
        const t = tx as unknown as Record<string, TxColl>;
        await this.stage(t, records);
        await this.collection(t).count();
        // eslint-disable-next-line @typescript-eslint/only-throw-error -- sentinel that rolls the probe back
        throw PROBE_ROLLBACK;
      });
    } catch (err) {
      if (err === PROBE_ROLLBACK) return undefined;
      if (isRecordFailure(err)) return err;
      throw err;
    }
    return undefined;
  }

  /**
   * Finds the records the database rejects, up to `cap`. `failure` is a
   * known error for the whole set; without it the whole set is probed
   * first. Chunks are probed together and only failing chunks one record
   * at a time.
   */
  async diagnose(
    records: Rec[],
    cap: number,
    failure?: Error,
  ): Promise<{ errors: RecordError[]; stopped: boolean }> {
    const whole = failure ?? (await this.probe(records));
    if (whole === undefined) return { errors: [], stopped: false };
    const errors: RecordError[] = [];
    for (let start = 0; start < records.length; start += PROBE_CHUNK) {
      const chunk = records.slice(start, start + PROBE_CHUNK);
      if ((await this.probe(chunk)) === undefined) continue;
      for (const rec of chunk) {
        if (errors.length >= cap) return { errors, stopped: true };
        const err = await this.probe([rec]);
        if (err !== undefined) errors.push(recordError(rec, coreMessage(err)));
      }
    }
    if (errors.length === 0) {
      errors.push({ message: `the records cannot be written together: ${coreMessage(whole)}` });
    }
    return { errors, stopped: false };
  }
}

// ── Reporting ────────────────────────────────────────────────────────────────

function describe(err: RecordError): string {
  if (err.record === undefined) return err.message;
  const where =
    err.line === undefined ? `record ${err.record}` : `record ${err.record} (line ${err.line})`;
  return `${where}: ${err.message}`;
}

function plural(n: number): string {
  return `${n} ${n === 1 ? 'document' : 'documents'}`;
}

export function registerImportCommand(program: Command, ctx: ImportCmdCtx): void {
  const out = { stdout: ctx.stdout, stderr: ctx.stderr };
  const cmd = program
    .command('import <db> <file>')
    .description('Validate and write documents from a JSON, JSON Lines or CSV file, all or nothing')
    .requiredOption('--collection <name>', 'collection to import into')
    .requiredOption(
      '--schema <module>',
      'schema module exporting `schema`; every record is validated against it',
    )
    .addOption(
      new Option('--format <format>', 'input format (default: from the file extension)').choices(
        FORMATS,
      ),
    )
    .addOption(
      new Option('--mode <mode>', 'insert fails on existing ids; upsert replaces those documents')
        .choices(['insert', 'upsert'])
        .default('insert'),
    )
    .option('--dry-run', 'validate every record without writing anything', false)
    .option('--ignore-unknown', 'drop columns and fields that the schema does not declare', false)
    .option(
      '--no-escape-formulas',
      'CSV: keep a leading apostrophe before = + - @ (export adds one; by default it is dropped)',
    )
    .option('--json', 'print the summary (or the errors) as JSON', false);
  addKeyOption(cmd).action(async (db: string, file: string, opts: ImportOpts) => {
    const format = opts.format ?? formatFromPath(file);
    if (format === undefined) {
      throw new Error(
        `[invalid_arg] cannot tell the format of ${file} from its extension; pass --format json|jsonl|csv`,
      );
    }
    const schema = await loadSchemaModule(opts.schema);
    const info = collectionInfo(schema, opts.collection, opts.schema);

    const parsed = await readInput(file, format, info, opts);
    const dups = checkDuplicates(parsed.records, info);
    const records = dups.records;
    const clientErrors = [...parsed.errors, ...dups.errors].sort(
      (a, b) => (a.record ?? 0) - (b.record ?? 0),
    );
    const total = records.length + clientErrors.length;
    const base = { collection: info.name, format, mode: opts.mode, dryRun: opts.dryRun };

    const handle = await usingKey(await databaseKey(opts.keyFile, ctx.env), (key) =>
      openWithSchema(db, schema, key),
    );
    let errors: RecordError[] = [];
    let truncated = false;
    let result: { inserted: number; replaced: number } | undefined;
    try {
      const importer = new Importer(handle, info, opts.mode, schema);
      if (clientErrors.length >= MAX_ERRORS) {
        errors = clientErrors.slice(0, MAX_ERRORS);
        truncated = clientErrors.length > MAX_ERRORS || records.length > 0;
      } else if (clientErrors.length > 0 || opts.dryRun) {
        const found = await importer.diagnose(records, MAX_ERRORS - clientErrors.length);
        errors = [...clientErrors, ...found.errors].sort(
          (a, b) => (a.record ?? 0) - (b.record ?? 0),
        );
        truncated = found.stopped;
      } else {
        try {
          result = await importer.write(records);
        } catch (err) {
          if (!isRecordFailure(err)) throw err;
          const found = await importer.diagnose(records, MAX_ERRORS, err);
          errors = found.errors;
          truncated = found.stopped;
        }
      }
    } finally {
      handle.close();
    }

    if (errors.length > 0) {
      if (opts.json) printJson(out, { ...base, imported: 0, errors, truncated });
      const lines = errors.map((e) => `  ${describe(e)}`);
      if (truncated) lines.push(`  stopped after ${errors.length} errors; there may be more`);
      const count = truncated ? `${errors.length}+` : String(errors.length);
      throw new Error(
        `import into ${info.name} failed with ${count} error${errors.length === 1 && !truncated ? '' : 's'}; nothing was written\n${lines.join('\n')}`,
      );
    }

    if (opts.dryRun) {
      if (opts.json) printJson(out, { ...base, imported: 0, validated: total });
      else printLine(out, `validated ${plural(total)} for ${info.name} (dry run, nothing written)`);
      return;
    }
    const { inserted, replaced } = result ?? { inserted: 0, replaced: 0 };
    if (opts.json) {
      printJson(out, { ...base, imported: inserted + replaced, inserted, replaced });
    } else {
      const detail = opts.mode === 'upsert' ? ` (${inserted} inserted, ${replaced} replaced)` : '';
      printLine(out, `imported ${plural(inserted + replaced)} into ${info.name}${detail}`);
    }
  });
}
