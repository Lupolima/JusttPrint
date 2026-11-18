#!/usr/bin/env node
'use strict';

// get-folder-tree answers the forest it built last time while the library's paths and roots are the
// same (the page asks after every server event), and builds it again as soon as a folder is added,
// removed or renamed, a model moves, or the roots change.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-folder-tree-cache-'));
process.env.XDG_CONFIG_HOME = tmp;
delete process.env.STL_HOME;
const database = require('../src/core/database');
database.db = new Database(path.join(tmp, 'test.db'));
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
require('../src/server/ipc/models');
const tree = require('../src/server/runtime').ipcMain._handlers.get('get-folder-tree');

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(
      () => console.log(`ok ${name}`),
      (err) => {
        console.error(`FAIL ${name}:`, err.message);
        process.exitCode = 1;
      }
    );
}

const add = (p) => database.db.prepare('INSERT INTO models (filePath, fileName) VALUES (?, ?)').run(p, path.basename(p));
const folders = (forest) => {
  const out = [];
  const walk = (nodes) => nodes.forEach((n) => (out.push(`${n.path}=${n.count}`), walk(n.children)));
  walk(forest.roots);
  return out.sort();
};

(async () => {
  database.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('stlHomeDirectories', JSON.stringify(['/lib']));
  add('/lib/Vases/a.stl');
  add('/lib/Vases/b.stl');
  add('/lib/Robots/r.stl');

  await test('asked again with nothing changed: the same forest, not built again', async () => {
    const first = await tree();
    assert.ok(first.roots.length > 0);
    assert.strictEqual(await tree(), first);
  });

  await test('a new folder shows up', async () => {
    add('/lib/Boats/s.stl');
    assert.ok(folders(await tree()).includes('/lib/Boats=1'));
  });

  await test('a new model in a folder changes its count', async () => {
    add('/lib/Vases/c.stl');
    assert.ok(folders(await tree()).includes('/lib/Vases=3'));
  });

  await test('a removed folder goes away', async () => {
    database.db.prepare("DELETE FROM models WHERE filePath LIKE '/lib/Robots/%'").run();
    assert.ok(!folders(await tree()).some((f) => f.startsWith('/lib/Robots')));
  });

  await test('a renamed folder shows its new name', async () => {
    database.db.prepare("UPDATE models SET filePath = replace(filePath, '/lib/Boats/', '/lib/Ships/')").run();
    const now = folders(await tree());
    assert.ok(now.includes('/lib/Ships=1'));
    assert.ok(!now.some((f) => f.startsWith('/lib/Boats')));
  });

  await test('a folder renamed to the same name in another case shows the new case', async () => {
    database.db.prepare("UPDATE models SET filePath = replace(filePath, '/lib/Ships/', '/lib/SHIPS/')").run();
    assert.ok(folders(await tree()).includes('/lib/SHIPS=1'));
  });

  await test('a model moved between folders moves in the counts', async () => {
    database.db.prepare("UPDATE models SET filePath = '/lib/SHIPS/c.stl' WHERE filePath = '/lib/Vases/c.stl'").run();
    const now = folders(await tree());
    assert.ok(now.includes('/lib/Vases=2'));
    assert.ok(now.includes('/lib/SHIPS=2'));
  });

  await test('another STL Home builds it again', async () => {
    add('/other/x/y.stl');
    const before = await tree();
    database.db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(['/other']), 'stlHomeDirectories');
    const after = await tree();
    assert.notStrictEqual(after, before);
    assert.strictEqual(after.roots.find((r) => r.path === '/other').label, 'STL Home');
  });

  await test('same answer as building from scratch, after all of the above', async () => {
    const { buildFolderForest } = require('../src/core/folder-tree-lib');
    const paths = database.db
      .prepare('SELECT filePath FROM models')
      .all()
      .map((r) => r.filePath);
    assert.strictEqual(JSON.stringify(await tree()), JSON.stringify(buildFolderForest(paths, { stlHome: '/other', roots: ['/other'] })));
  });

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})();
