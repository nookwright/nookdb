import { defineConfig } from '@todesktop/config';
import { configFor } from '../todesktop/config.js';

export default defineConfig(
  configFor('electron-todo', process.env['TODESKTOP_ELECTRON_TODO_APP_ID']),
);
