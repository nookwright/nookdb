import { readNote } from './sync.js';

const online = !process.argv.includes('--offline');
console.log(online ? 'Online' : 'Offline', await readNote('notes.db', online));
