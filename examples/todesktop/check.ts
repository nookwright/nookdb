import { execSync } from 'node:child_process';
import { apps } from './config.js';

// These identifiers are scoped to validation and never used for uploads.
for (const name of apps) {
  const key = 'TODESKTOP_' + name.replaceAll('-', '_').toUpperCase() + '_APP_ID';
  const result = execSync('pnpm exec todesktop config check --goal test --dir ../' + name, {
    env: { ...process.env, [key]: 'local-' + name },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const report = JSON.parse(result);
  const target =
    process.platform === 'darwin'
      ? 'mac/arm64'
      : process.platform === 'win32'
        ? 'windows/x64'
        : 'linux/x64';
  if (
    !report.ok ||
    !report.data.checks.some(
      (check: { name: string; ok: boolean | null }) => check.name === target && check.ok === true,
    )
  ) {
    throw new Error(name + ' did not pass validation for ' + target + '\n' + result);
  }
  console.log(name, target, 'local files verified');
}
