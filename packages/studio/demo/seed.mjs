// Writes a demo database for nookdb Studio: node demo/seed.mjs [path]
// Then: nookdb studio demo/demo.db --schema demo/schema.mjs --change-log --write
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { open } from 'nookdb';
import { schema } from './schema.mjs';

const path = process.argv[2] ?? fileURLToPath(new URL('./demo.db', import.meta.url));
rmSync(path, { force: true });
const db = await open(path, { schema, changeLog: true });

const first = [
  'Ada',
  'Grace',
  'Linus',
  'Margaret',
  'Ken',
  'Barbara',
  'Dennis',
  'Frances',
  'Alan',
  'Radia',
  'Edsger',
  'Katherine',
  'Donald',
  'Hedy',
  'Tim',
  'Joan',
  'Leslie',
  'Sophie',
  'Niklaus',
  'Anita',
  'Ömer',
  'Elif',
  'Can',
  'Zeynep',
];
const last = [
  'Lovelace',
  'Hopper',
  'Torvalds',
  'Hamilton',
  'Thompson',
  'Liskov',
  'Ritchie',
  'Allen',
  'Turing',
  'Perlman',
  'Dijkstra',
  'Johnson',
  'Knuth',
  'Lamarr',
  'Berners-Lee',
  'Clarke',
  'Lamport',
  'Wilson',
  'Wirth',
  'Borg',
  'Arslan',
  'Yılmaz',
  'Demir',
  'Kaya',
];
const roles = ['admin', 'editor', 'viewer', 'viewer', 'editor'];
const bios = [
  'writes compilers for fun',
  'local first, always',
  'keeps the build green',
  'ships desktop apps',
  'likes small databases',
  'reads the whole changelog',
  undefined,
];

const users = [];
for (let i = 0; i < 48; i++) {
  const name = `${first[i % first.length]} ${last[(i * 7) % last.length]}`;
  const doc = {
    id: `u${String(i + 1).padStart(3, '0')}`,
    name,
    email: `${name
      .toLowerCase()
      .replace(/ı/g, 'i')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/[^a-z]+/g, '.')}${i}@example.com`,
    role: roles[i % roles.length],
    age: 19 + ((i * 13) % 47),
  };
  const bio = bios[i % bios.length];
  if (bio !== undefined) doc.bio = bio;
  users.push(doc);
}
await db.users.insertMany(users);

const topics = [
  'Local first sync',
  'Undo that works',
  'Indexes explained',
  'Live queries in React',
  'Electron windows',
  'Full-text search',
  'Backups',
  'Migrations without fear',
  'Change log',
  'Schema design',
];
const notes = [];
for (let i = 0; i < 160; i++) {
  notes.push({
    authorId: users[(i * 5) % users.length].id,
    title: `${topics[i % topics.length]} #${i + 1}`,
    body: `Notes on ${topics[(i + 3) % topics.length].toLowerCase()} and ${topics[(i + 6) % topics.length].toLowerCase()}.`,
    tags: [['db', 'electron'], ['sync'], ['react', 'ui'], [], ['search']][i % 5],
    pinned: i % 7 === 0,
    stars: (i * 37) % 120,
  });
}
await db.notes.insertMany(notes);

await db.todos.insertMany([
  { text: 'Record the Studio demo', done: false },
  { text: 'Write the launch post', done: false },
  { text: 'Try nookdb studio --write', done: true },
]);
db.close();
console.log(`wrote ${path}`);
