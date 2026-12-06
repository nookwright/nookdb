import type { Command } from 'commander';
import { buildProgram } from './cli.js';
import { printError } from './render.js';

export interface RunContext {
  cwd?: string;
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  env?: NodeJS.ProcessEnv;
}

interface CommanderErr {
  code?: string;
  exitCode?: number;
  message?: string;
}

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

export async function run(argv: string[], ctx?: RunContext): Promise<number> {
  const stdout = ctx?.stdout ?? process.stdout;
  const stderr = ctx?.stderr ?? process.stderr;
  const program = buildProgram({ stdout, stderr, env: ctx?.env ?? process.env });
  // Each command keeps its own copy of the output settings, so set them on
  // every subcommand too, or `nookdb <command> --help` would bypass ctx.
  const output = {
    writeOut: (str: string) => stdout.write(str),
    writeErr: (str: string) => stderr.write(str),
  };
  const configure = (cmd: Command): void => {
    cmd.configureOutput(output);
    cmd.commands.forEach(configure);
  };
  configure(program);

  try {
    await program.parseAsync(argv, { from: 'user' });
    return EXIT_OK;
  } catch (err: unknown) {
    const ce = err as CommanderErr;
    if (
      ce &&
      (ce.code === 'commander.helpDisplayed' ||
        ce.code === 'commander.version' ||
        ce.code === 'commander.help')
    ) {
      return EXIT_OK;
    }
    if (ce && typeof ce.exitCode === 'number' && ce.exitCode === 0) {
      return EXIT_OK;
    }
    if (ce?.code?.startsWith('commander.')) {
      // Parse-time errors — commander already wrote help/usage. Return USAGE.
      return EXIT_USAGE;
    }
    const debug = argv.includes('--debug');
    printError({ stdout, stderr }, err, debug);
    return EXIT_FAIL;
  }
}
