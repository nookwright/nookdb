import { defineConfig } from '@todesktop/config';
import { configFor } from '../todesktop/config.js';

export default defineConfig(
  configFor('electron-notes', process.env['TODESKTOP_ELECTRON_NOTES_APP_ID']),
);
