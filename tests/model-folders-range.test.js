'use strict';

// The files of a model folder are found by a range on the filePath index, not by LIKE (which cannot use
// the index and read the whole models table for every folder after every thumbnail job).

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const mf = require('../src/server/model-folders');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-folder-range-')));
database.db = new Database(path.join(tmp, 'test.db'));
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT);
  CREATE INDEX idx_models_filepath ON models(filePath);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
mf.reapplyAllCovers(); // makes the model_folders table

// Folders whose names LIKE would treat specially or confuse with each other.
const lib = path.join(tmp, 'lib');
const names = ['Vaso', 'Vaso 2', 'Vaso%', '100%_a\\b', 'VASO', 'vaso', 'Vaso.v2', 'Vaso0'];
const files = [];
names.forEach((name, i) => {
  const folder = path.join(lib, name);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'Model.stl'), 'x');
  files.push({ folder, file: path.join(folder, 'Model.stl'), cover: `data:image/png;base64,COVER${i}` });
});
// Deeper than the folder (not its file), and an entry inside an archive (path with "::").
const deep = path.join(lib, 'Vaso', 'sub', 'Deep.stl');
const archived = path.join(lib, 'Vaso', 'Box.zip::Inner.stl');
const insert = database.db.prepare('INSERT INTO models (filePath, fileName, thumbnail) VALUES (?, ?, ?)');
for (const f of [...files.map((x) => x.file), deep, archived]) insert.run(f, path.basename(f), 'data:image/png;base64,OWN');
const put = database.db.prepare('INSERT INTO model_folders (path, cover_thumbnail, created_at) VALUES (?, ?, ?)');
for (const f of files) put.run(f.folder, f.cover, 'now');

// Record the model-file queries to look at their plans.
const seen = [];
const prepare = database.db.prepare.bind(database.db);
database.db.prepare = (sql) => {
  const statement = prepare(sql);
  if (sql.includes("NOT LIKE '%::%'")) {
    const all = statement.all.bind(statement);
    statement.all = (...args) => {
      seen.push({ sql, args });
      return all(...args);
    };
  }
  return statement;
};

mf.reapplyAllCovers();

const thumb = (filePath) => database.db.prepare('SELECT thumbnail FROM models WHERE filePath = ?').get(filePath).thumbnail;
for (const f of files) assert.strictEqual(thumb(f.file), `${f.cover}::data:image/png;base64,OWN`, `only its own cover goes first: ${f.folder}`);
assert.strictEqual(thumb(deep), 'data:image/png;base64,OWN', "a file in a subfolder is not the folder's");
assert.strictEqual(thumb(archived), 'data:image/png;base64,OWN', 'an entry inside an archive is not a model file');

assert.strictEqual(seen.length, names.length, 'one query per folder with a cover');
for (const { sql, args } of seen) {
  const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...args)
    .map((row) => row.detail)
    .join(' | ');
  assert.ok(/idx_models_filepath \(filePath>\? AND filePath<\?\)/.test(plan), `the filePath index narrows the search: ${plan}`);
}

const [from, to] = mf.folderRange(path.join(lib, 'Vaso'));
assert.deepStrictEqual([from, to], [`${path.join(lib, 'Vaso')}${path.sep}`, `${path.join(lib, 'Vaso')}${String.fromCharCode(path.sep.charCodeAt(0) + 1)}`]);

database.db.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('model-folders-range: ok');
