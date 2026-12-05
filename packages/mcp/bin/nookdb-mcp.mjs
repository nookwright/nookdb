#!/usr/bin/env node
// Server bootstrap — the logic lives in src/main.ts so tests can exercise it
// without spawning a child process.
import { main } from '../dist/main.js';
const code = await main(process.argv.slice(2));
process.exit(code);
