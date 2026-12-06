// The program description, the package description, `--help`, the README
// and the CLI guide must all name every command the CLI registers.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildProgram } from '../cli.js';
import { run } from '../runtime.js';

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const program = buildProgram({
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  env: {},
});
const commands = program.commands.map((c) => c.name());

async function helpText(): Promise<string> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const chunks: Buffer[] = [];
  stdout.on('data', (c: Buffer) => chunks.push(c));
  const code = await run(['--help'], { stdout, stderr });
  expect(code).toBe(0);
  return Buffer.concat(chunks).toString('utf8');
}

describe('CLI descriptions name every command', () => {
  it('registers the expected commands', () => {
    expect([...commands].sort()).toEqual(
      ['backup', 'export', 'import', 'inspect', 'mcp', 'migrate', 'restore', 'studio'].sort(),
    );
  });

  it.each([
    ['the program description', (): string => program.description()],
    [
      'the package.json description',
      (): string =>
        (JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { description: string })
          .description,
    ],
    [
      'the README intro',
      (): string => readFileSync(join(pkgDir, 'README.md'), 'utf8').split('## ')[0] ?? '',
    ],
    [
      'the CLI guide front matter and intro',
      (): string =>
        readFileSync(
          join(pkgDir, '..', '..', 'docs/src/content/docs/guides/cli.mdx'),
          'utf8',
        ).split('## ')[0] ?? '',
    ],
  ])('%s', (_where, text) => {
    const t = text();
    for (const c of commands) expect(t).toMatch(new RegExp(`\\b${c}\\b`));
  });

  it('--help lists every command', async () => {
    const out = await helpText();
    for (const c of commands) expect(out).toMatch(new RegExp(`^\\s+${c}\\b`, 'm'));
  });

  it('the README command table has a row for every command', () => {
    const readme = readFileSync(join(pkgDir, 'README.md'), 'utf8');
    for (const c of commands) expect(readme).toContain(`| \`nookdb ${c} `);
  });
});
