import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { open, type SchemaShape } from 'nookdb';
import { run } from '../runtime.js';

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
export const USERS_SCHEMA = join(FIXTURES, 'users-schema.mjs');

export interface CliResult {
  code: number;
  out: string;
  err: string;
}

/** Runs the CLI in-process and captures its exit code and output. */
export async function cli(args: string[]): Promise<CliResult> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const outP = collect(stdout);
  const errP = collect(stderr);
  const code = await run(args, { stdout, stderr });
  stdout.end();
  stderr.end();
  return { code, out: await outP, err: await errP };
}

async function collect(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks).toString('utf8');
}

export type Doc = Record<string, unknown>;

interface Coll {
  find(filter?: Doc): Promise<Doc[]>;
  insert(doc: Doc): Promise<void>;
}

/** The fixture schema (`users` and `notes`). */
export async function fixtureSchema(): Promise<SchemaShape> {
  const mod = (await import(USERS_SCHEMA)) as { schema: SchemaShape };
  return mod.schema;
}

/** Opens `path` with the fixture schema, runs `fn`, and closes it. */
export async function withDb<T>(
  path: string,
  fn: (db: { users: Coll; notes: Coll }) => Promise<T>,
): Promise<T> {
  const db = await open(path, { schema: await fixtureSchema() });
  try {
    return await fn(db as unknown as { users: Coll; notes: Coll });
  } finally {
    db.close();
  }
}

/** A valid `users` document; `over` replaces fields. */
export function user(n: number, over: Doc = {}): Doc {
  return {
    id: `u${n}`,
    name: `User ${n}`,
    email: `user${n}@example.com`,
    age: 20 + n,
    score: n * 1.5,
    active: n % 2 === 0,
    role: n % 3 === 0 ? 'admin' : 'user',
    joined: new Date(Date.UTC(2024, 0, 1 + n)).toISOString(),
    nick: null,
    tags: ['a', `t${n}`],
    ratings: [n, n + 0.5],
    ...over,
  };
}
