#!/usr/bin/env node
'use strict';

// The blocks of one library load in Portuguese each put MakerWorld's Portuguese titles on their models
// (site-details.js applyPortugueseTitles): the titles are read once until the database is written to
// (by this connection or another one), and again after any write.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-grid-cache-'));
process.env.XDG_CONFIG_HOME = tmp;
const file = path.join(tmp, 'test.db');
const database = require('../src/core/database');
database.db = new Database(file);
const db = database.db;
db.pragma('journal_mode = WAL');
db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, source TEXT,
    notes TEXT, description TEXT, printed INTEGER DEFAULT 0, print_status TEXT, print_count INTEGER DEFAULT 0, last_printed_at TEXT,
    parentModel TEXT, title TEXT, hash TEXT, size INTEGER, license TEXT, modifiedDate TEXT, dateAdded TEXT, isNew INTEGER DEFAULT 0,
    rating INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0, bundleKey TEXT, bundleLabel TEXT, bundleKind TEXT, thumbnail TEXT,
    has_thumb INTEGER DEFAULT 0, multi_thumb INTEGER DEFAULT 0, partOf INTEGER);
  CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
  CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
console.debug = () => {};
require('../src/core/categories').ensureTables(db);
db.exec(require('../src/core/makerworld').PORTUGUESE_TABLE_SQL);
const add = db.prepare("INSERT INTO models (filePath, fileName, title, modifiedDate) VALUES (?, ?, 'English', '2026-01-01')");
for (let i = 1; i <= 6; i++) add.run(`/lib/m${i}.stl`, `m${i}.stl`);
db.prepare("INSERT INTO jp_titulos_pt (model_id, titulo) VALUES (2, 'Português')").run();

// No spools: the filament check has nothing to say (its own tables are not part of this test).
require('../src/core/filament-check').fitForLibrary = () => new Map();
// Reads of the Portuguese titles table.
let titleReads = 0;
const prepare = db.prepare.bind(db);
db.prepare = (sql) => {
  if (/FROM jp_titulos_pt/.test(sql)) titleReads++;
  return prepare(sql);
};

const { getModelsFilteredHandler } = require('../src/server/ipc/models');
const page = (offset) => getModelsFilteredHandler({ language: 'pt-BR' }, { sortOption: 'name-asc', limit: 2, offset });
const byName = async () => Object.fromEntries((await getModelsFilteredHandler({ language: 'pt-BR' }, { sortOption: 'name-asc' })).map((m) => [m.fileName, m]));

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

(async () => {
  await test('the blocks of one load: the titles read once', async () => {
    const first = await page(0);
    const reads = titleReads;
    assert.ok(reads > 0);
    await page(2);
    await page(4);
    assert.strictEqual(titleReads, reads, 'Portuguese titles read again with nothing written');
    assert.deepStrictEqual(
      first.map((m) => m.title),
      ['English', 'Português']
    );
  });

  await test('a write on this connection: read again', async () => {
    db.prepare("INSERT INTO jp_titulos_pt (model_id, titulo) VALUES (3, 'Outro')").run();
    assert.strictEqual((await byName())['m3.stl'].title, 'Outro');
  });

  await test('a write elsewhere in the database: read again too', async () => {
    db.prepare('DELETE FROM jp_titulos_pt WHERE model_id = 3').run();
    db.prepare("UPDATE models SET title = 'Own' WHERE id = 3").run();
    assert.strictEqual((await byName())['m3.stl'].title, 'Own');
  });

  await test('a write by another connection: seen too', async () => {
    const other = new Database(file);
    other.prepare("UPDATE jp_titulos_pt SET titulo = 'Mudado' WHERE model_id = 2").run();
    other.close();
    assert.strictEqual((await byName())['m2.stl'].title, 'Mudado');
  });

  await test('English: titles as they are', async () => {
    const models = await getModelsFilteredHandler({ language: 'en' }, { sortOption: 'name-asc', limit: 3 });
    assert.deepStrictEqual(
      models.map((m) => m.title),
      ['English', 'English', 'Own']
    );
  });
})();
