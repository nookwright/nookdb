// Narrow only known paths. Missing history or a new kind of input runs everything.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const full = { rust: true, js: true, bindings: 'full' };

export function classify(files) {
  if (!files.length) return full;
  let js = false;
  let bindings = 'none';
  for (const file of files) {
    if (
      file.endsWith('.rs') ||
      /(?:^|\/)(?:package\.json|Cargo\.(?:toml|lock)|pnpm-lock\.yaml)$/.test(file)
    )
      return full;
    if (
      /^(?:[^/]+\.md|LICENSE|\.github\/[^/]+\.md)$/.test(file) ||
      /^(?:docs\/(?:src|public|landing)|\.github\/(?:assets|ISSUE_TEMPLATE))\//.test(file) ||
      /^(?:packages|examples|crates)\/[^/]+\/README\.md$/.test(file)
    )
      continue;
    if (file.startsWith('packages/')) {
      js = true;
      bindings = 'desktop';
    } else if (
      /^(?:benchmarks|examples\/(?:electron-notes|electron-todo|migrate-from-sehawq-v5))\//.test(
        file,
      )
    ) {
      js = true;
    } else {
      return full;
    }
  }
  return { rust: false, js, bindings };
}

const valid = (sha) => /^[0-9a-f]{40}$/.test(sha) && !/^0+$/.test(sha);

export function scopeForEvent({ EVENT_NAME, BASE, HEAD }, run = execFileSync) {
  if (!['pull_request', 'push'].includes(EVENT_NAME) || !valid(BASE) || !valid(HEAD)) return full;
  const revisions = EVENT_NAME === 'pull_request' ? [BASE + '...' + HEAD] : [BASE, HEAD];
  try {
    // Keep both sides of renames, including moves from code to docs.
    const diff = run('git', ['diff', '--name-only', '--no-renames', '-z', ...revisions, '--'], {
      encoding: 'utf8',
    });
    return classify(diff.split('\0').filter(Boolean));
  } catch {
    console.warn('Unable to compare revisions. Selecting all checks.');
    return full;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scope = scopeForEvent(process.env);
  const output = Object.entries(scope)
    .map(([key, value]) => key + '=' + value + '\n')
    .join('');
  process.stdout.write(output);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, output);
}
