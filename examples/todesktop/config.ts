import type { UserConfig } from '@todesktop/config';
export const apps = ['electron-todo', 'electron-notes', 'tauri-todo'] as const;
export type Example = (typeof apps)[number];

export function configFor(name: Example, appId: string | undefined) {
  if (!appId?.trim()) throw new Error('Set the ToDesktop app ID for ' + name);
  const tauri = name === 'tauri-todo';
  const binary = tauri ? 'nookdb-example-tauri-todo' : 'nookdb-' + name;
  const productName = tauri ? 'nookdb todo' : binary;
  return {
    appId,
    productName,
    description: 'NookDB ' + name + ' example',
    maintainer: 'Nookwright',
    version: '0.1.0',
    updates: {
      check: { every: '1h' },
      download: 'automatic',
      install: 'on-quit',
      urgent: 'check-daily',
    },
    windows: {
      apps: { x64: 'out/windows-x64' },
      executable: binary + '.exe',
      icon: '../todesktop/icons/icon.ico',
      formats: ['exe'],
    },
    linux: {
      apps: { x64: 'out/linux-x64' },
      executable: binary,
      icon: '../todesktop/icons/icon.png',
      // ToDesktop smoke tests Linux builds through the AppImage only.
      formats: tauri ? ['tar.gz'] : ['appimage', 'tar.gz'],
    },
    mac: {
      apps: { arm64: 'out/mac-arm64/' + productName + '.app' },
      ...(tauri ? {} : { entitlements: '../todesktop/electron.plist' }),
      formats: ['dmg'],
    },
  } satisfies UserConfig;
}
