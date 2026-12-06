import { createWriteStream } from 'node:fs';
import { rename, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { Option, type Command } from 'commander';
import { formatCsvRow } from '../csv.js';
import { addKeyOption, databaseKey, usingKey } from '../keys.js';
import { printJson, printLine } from '../render.js';
import {
  FORMATS,
  cellFor,
  collectionInfo,
  formatFromPath,
  openRaw,
  openWithSchema,
  type CollectionInfo,
  type DataFormat,
} from '../transfer.js';
import { isRecord, loadSchemaModule } from '../user-module.js';

export interface ExportCmdCtx {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

interface ExportOpts {
  collection: string;
  format?: DataFormat;
  out?: string;
  schema?: string;
  filter?: string;
  json?: boolean;
  escapeFormulas: boolean;
  keyFile?: string;
}

type Doc = Record<string, unknown>;

interface QueryableCollection {
  find(filter?: Doc): Promise<Doc[]>;
}

function parseFilter(raw: string): Doc {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`[invalid_arg] --filter must be a JSON object: ${reason}`);
  }
  if (!isRecord(parsed) || Array.isArray(parsed)) {
    throw new Error('[invalid_arg] --filter must be a JSON object');
  }
  return parsed;
}

/** Reads the documents with the schema: typed `find`, keys in field order. */
async function readWithSchema(
  db: string,
  opts: ExportOpts & { schema: string },
  key: Buffer | undefined,
): Promise<{ docs: Doc[]; info: CollectionInfo }> {
  const schema = await loadSchemaModule(opts.schema);
  const info = collectionInfo(schema, opts.collection, opts.schema);
  const filter = opts.filter === undefined ? {} : parseFilter(opts.filter);
  const handle = await openWithSchema(db, schema, key);
  try {
    const coll = (handle as unknown as Record<string, QueryableCollection>)[opts.collection];
    if (coll === undefined) {
      throw new Error(
        `[invalid_arg] the schema in ${opts.schema} has no collection "${opts.collection}"`,
      );
    }
    const found = await coll.find(filter);
    const order = info.fields.map((f) => f.name);
    const docs = found.map((d) => {
      const sorted: Doc = {};
      for (const k of order) if (k in d) sorted[k] = d[k];
      for (const k of Object.keys(d)) if (!(k in sorted)) sorted[k] = d[k];
      return sorted;
    });
    return { docs, info };
  } finally {
    handle.close();
  }
}

/** Reads the stored documents of a collection without a schema. */
async function readRaw(db: string, collection: string, key: Buffer | undefined): Promise<Doc[]> {
  const handle = await openRaw(db, key);
  try {
    const names = await handle.listCollectionNames();
    if (!names.includes(collection)) {
      throw new Error(`[invalid_arg] ${db} has no collection "${collection}"`);
    }
    const entries = await handle.listCollection(collection);
    return entries.map((e) => {
      let doc: unknown;
      try {
        doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(e.value));
      } catch {
        doc = undefined;
      }
      if (!isRecord(doc) || Array.isArray(doc)) {
        const key = e.key.toString('utf8');
        throw new Error(
          `[invalid_arg] entry ${JSON.stringify(key)} of "${collection}" is not a JSON document; export reads collections written through a schema`,
        );
      }
      return doc;
    });
  } finally {
    handle.close();
  }
}

/** Where the output goes: a writable that respects backpressure for files. */
interface Sink {
  write(chunk: string): Promise<void>;
  finish(): Promise<void>;
  abort(): Promise<void>;
}

function stdoutSink(stdout: NodeJS.WritableStream): Sink {
  return {
    write: (chunk) => {
      stdout.write(chunk);
      return Promise.resolve();
    },
    finish: () => Promise.resolve(),
    abort: () => Promise.resolve(),
  };
}

/** Writes to a temporary file next to `path`, renamed into place on success. */
function fileSink(path: string): Sink {
  const tmp = `${path}.${process.pid}.tmp`;
  // `wx`: never write through a file (or link) already at the temporary path.
  const stream = createWriteStream(tmp, { encoding: 'utf8', flags: 'wx' });
  let failure: Error | undefined;
  stream.on('error', (err) => {
    failure = err;
  });
  const check = (): void => {
    if (failure !== undefined)
      throw new Error(`[storage] cannot write ${path}: ${failure.message}`);
  };
  return {
    async write(chunk) {
      check();
      if (!stream.write(chunk)) await Promise.race([once(stream, 'drain'), once(stream, 'error')]);
      check();
    },
    async finish() {
      check();
      stream.end();
      await once(stream, 'close');
      check();
      await rename(tmp, path);
    },
    async abort() {
      stream.destroy();
      await rm(tmp, { force: true });
    },
  };
}

async function writeDocs(
  sink: Sink,
  format: DataFormat,
  docs: Doc[],
  info: CollectionInfo | undefined,
  escapeFormulas: boolean,
): Promise<void> {
  switch (format) {
    case 'json': {
      if (docs.length === 0) {
        await sink.write('[]\n');
        return;
      }
      await sink.write('[\n');
      for (let i = 0; i < docs.length; i++) {
        const body = JSON.stringify(docs[i], null, 2).replace(/^/gm, '  ');
        await sink.write(body + (i < docs.length - 1 ? ',\n' : '\n'));
      }
      await sink.write(']\n');
      return;
    }
    case 'jsonl':
      for (const doc of docs) await sink.write(JSON.stringify(doc) + '\n');
      return;
    case 'csv': {
      let columns: string[];
      if (info !== undefined) {
        columns = info.fields.map((f) => f.name);
      } else {
        const seen = new Set<string>();
        for (const doc of docs) for (const k of Object.keys(doc)) seen.add(k);
        columns = [...seen];
      }
      if (columns.length === 0) return;
      await sink.write(formatCsvRow(columns));
      for (const doc of docs)
        await sink.write(formatCsvRow(columns.map((c) => cellFor(doc[c], escapeFormulas))));
      return;
    }
  }
}

export function registerExportCommand(program: Command, ctx: ExportCmdCtx): void {
  const out = { stdout: ctx.stdout, stderr: ctx.stderr };
  const cmd = program
    .command('export <db>')
    .description('Write the documents of a collection as JSON, JSON Lines or CSV')
    .requiredOption('--collection <name>', 'collection to export')
    .addOption(
      new Option(
        '--format <format>',
        'output format (default: from the --out extension, else json)',
      ).choices(FORMATS),
    )
    .option('--out <file>', 'write to this file instead of stdout')
    .option('--schema <module>', 'schema module; enables --filter and orders fields as declared')
    .option('--filter <json>', 'only export documents matching this filter (needs --schema)')
    .option('--json', 'print the summary as JSON (with --out)', false)
    .option(
      '--no-escape-formulas',
      'CSV: write strings starting with = + - @ as they are (by default an apostrophe goes first)',
    )
    .addHelpText(
      'after',
      '\nAttachment fields are exported as their metadata ({ id, name, mime, size, sha256 }),\n' +
        'not their content. Use `nookdb backup` / `nookdb restore` to move files.\n' +
        '\nIn CSV, a string a spreadsheet would run as a formula (it starts with = + - @, a tab\n' +
        "or a carriage return) is written with an apostrophe first ('=1+1), so a spreadsheet\n" +
        'shows it as text instead of running it; `nookdb import` drops the apostrophe again.\n' +
        'Pass --no-escape-formulas to turn this off.\n' +
        '\nThe export of an encrypted database is plain text: keep the file as safe as the key.',
    );
  addKeyOption(cmd).action(async (db: string, opts: ExportOpts) => {
    if (opts.filter !== undefined && opts.schema === undefined) {
      throw new Error('[invalid_arg] --filter needs --schema <module>');
    }
    try {
      await stat(db);
    } catch {
      throw new Error(`[invalid_arg] database not found: ${db}`);
    }
    const format =
      opts.format ?? (opts.out === undefined ? undefined : formatFromPath(opts.out)) ?? 'json';

    const { docs, info } = await usingKey(await databaseKey(opts.keyFile, ctx.env), async (key) =>
      opts.schema === undefined
        ? { docs: await readRaw(db, opts.collection, key), info: undefined }
        : await readWithSchema(db, { ...opts, schema: opts.schema }, key),
    );

    const sink = opts.out === undefined ? stdoutSink(ctx.stdout) : fileSink(opts.out);
    try {
      await writeDocs(sink, format, docs, info, opts.escapeFormulas);
      await sink.finish();
    } catch (err) {
      await sink.abort();
      throw err;
    }

    if (opts.out !== undefined) {
      if (opts.json === true) {
        printJson(out, {
          collection: opts.collection,
          format,
          out: opts.out,
          exported: docs.length,
        });
      } else {
        const word = docs.length === 1 ? 'document' : 'documents';
        printLine(out, `exported ${docs.length} ${word} from ${opts.collection} to ${opts.out}`);
      }
    }
  });
}
