import { defineConfig } from '@todesktop/config';
import { configFor } from '../todesktop/config.js';

export default defineConfig(configFor('tauri-todo', process.env['TODESKTOP_TAURI_TODO_APP_ID']));
