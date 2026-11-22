#!/usr/bin/env node
'use strict';

// Tests for organize.js: the queue puts a MakerWorld collection's models into the library collection
// with the same name. Throw-away SQLite files with a small models table, the real core collections.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const collections = require('../../core/collections');
const { mergeOnlineModel } = require('../../core/merge-online-model');
const { placeInCollection } = require('./organize');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-organize-'));
let counter = 0;

/** @param {string} name @param {() => void} fn */
function test(name, fn) {
  try {
    fn();
    console.log('ok ' + name);
  } catch (err) {
    console.error('FAIL ' + name + ': ' + (err && /** @type {any} */ (err).message));
    process.exitCode = 1;
  }
}

const T0 = new Date('2026-11-14T00:30:00Z');
const T1 = new Date('2026-11-14T01:30:00Z');
const ONLINE = 'url::https://makerworld.com/en/models/900003';

/** A library: two files, a 3MF with one part, a link-only model. */
function newDb() {
  const db = new Database(path.join(dir, `o${++counter}.db`));
  db.exec(`
    CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, license TEXT, source TEXT,
      size INTEGER, notes TEXT, print_status TEXT, print_count INTEGER, last_printed_at TEXT, printed INTEGER, rating INTEGER, favorite INTEGER,
      bundleKey TEXT, bundleLabel TEXT, bundleKind TEXT, partOf INTEGER, dateAdded TEXT);
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));
    INSERT INTO models (id, filePath, fileName) VALUES (1, '/lib/1/um.3mf', 'um.3mf'), (2, '/lib/2/dois.3mf', 'dois.3mf');
    INSERT INTO models (id, filePath, fileName) VALUES (10, '/lib/4/quatro.3mf', 'quatro.3mf');
    INSERT INTO models (id, filePath, fileName, partOf) VALUES (11, '/lib/4/quatro-b.3mf', 'quatro-b.3mf', 10);
  `);
  db.prepare('INSERT INTO models (id, filePath, fileName) VALUES (3, ?, ?)').run(ONLINE, 'tres');
  return db;
}

/** @param {any} db @param {number | null} id */
const memberIds = (db, id) =>
  db
    .prepare('SELECT model_id FROM collection_models WHERE collection_id = ? ORDER BY model_id')
    .all(id)
    .map((/** @type {any} */ r) => r.model_id);
/** @param {any} db */
const writes = (db) => db.prepare('SELECT total_changes() AS n').get().n;

test('no collection with the name: made, with the models (a link-only one too)', () => {
  const db = newDb();
  const r = placeInCollection(db, 'Exemplo 1', ['/lib/1/um.3mf', ONLINE, '/nao/existe.3mf'], T0);
  assert.deepStrictEqual({ ...r, id: undefined }, { id: undefined, name: 'Exemplo 1', created: true, added: 2, smart: false });
  const [made] = collections.listCollections(db);
  assert.strictEqual(made.name, 'Exemplo 1');
  assert.strictEqual(made.id, r.id);
  assert.deepStrictEqual(memberIds(db, made.id), [1, 3]);
});

test('an existing collection is found ignoring case and extra spaces; nothing is removed from it', () => {
  const db = newDb();
  const mine = collections.createCollection(db, { name: 'Vasos e Potes' }, T0);
  collections.addToCollection(db, mine.id, ['/lib/2/dois.3mf'], T0);
  const r = placeInCollection(db, '  vasos   E POTES ', ['/lib/1/um.3mf'], T1);
  assert.deepStrictEqual([r.name, r.created, r.added, r.id], ['Vasos e Potes', false, 1, mine.id]);
  assert.strictEqual(collections.listCollections(db).length, 1, 'no second collection');
  assert.deepStrictEqual(memberIds(db, mine.id), [1, 2], 'the one already there stays');
});

test('two collections with the same name but spacing: the one with exactly this name wins', () => {
  const db = newDb();
  collections.ensureCollectionsSchema(db);
  // an older name kept with a double space (the core cleans names it saves; one made elsewhere may not be)
  db.prepare("INSERT INTO collections (name, created_at, updated_at) VALUES ('Vasos  e Potes', 'x', 'x')").run();
  const exact = collections.createCollection(db, { name: 'Vasos e Potes' }, T0);
  const r = placeInCollection(db, 'Vasos e Potes', ['/lib/1/um.3mf'], T1);
  assert.deepStrictEqual([r.id, r.created, r.added], [exact.id, false, 1]);
});

test('a model already in any collection is left where it is; none left → no collection is made', () => {
  const db = newDb();
  const mine = collections.createCollection(db, { name: 'Minha coleção' }, T0);
  collections.addToCollection(db, mine.id, ['/lib/1/um.3mf', '/lib/4/quatro.3mf'], T0);
  const before = writes(db);
  // the part's model (10) is in "Minha coleção" too
  const none = placeInCollection(db, 'Exemplo 1', ['/lib/1/um.3mf', '/lib/4/quatro-b.3mf'], T1);
  assert.deepStrictEqual([none.created, none.added], [false, 0]);
  assert.strictEqual(writes(db), before, 'nothing written');
  assert.deepStrictEqual(
    collections.listCollections(db).map((c) => c.name),
    ['Minha coleção']
  );
  const some = placeInCollection(db, 'Exemplo 1', ['/lib/1/um.3mf', '/lib/2/dois.3mf'], T1);
  assert.deepStrictEqual([some.created, some.added], [true, 1]);
  assert.deepStrictEqual(memberIds(db, some.id), [2], 'only the one in no collection');
  assert.deepStrictEqual(memberIds(db, mine.id), [1, 10], 'the user’s collection is untouched');
});

test('a smart collection with the name: not used, no other made, nothing written', () => {
  const db = newDb();
  collections.createCollection(db, { name: 'Exemplo 1', smart: { filters: { searchTerm: 'x' } } }, T0);
  const before = writes(db);
  const r = placeInCollection(db, 'EXEMPLO 1', ['/lib/1/um.3mf'], T1);
  assert.deepStrictEqual([r.smart, r.created, r.added], [true, false, 0]);
  assert.strictEqual(writes(db), before);
  assert.strictEqual(collections.listCollections(db).length, 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM collection_models').get().n, 0);
});

test('a second time with the same models writes nothing (not even the collection date)', () => {
  const db = newDb();
  const first = placeInCollection(db, 'Exemplo 1', ['/lib/1/um.3mf', ONLINE], T0);
  const before = writes(db);
  const updated = db.prepare('SELECT updated_at FROM collections WHERE id = ?').get(first.id).updated_at;
  const again = placeInCollection(db, 'exemplo 1', [ONLINE, '/lib/1/um.3mf'], T1);
  assert.deepStrictEqual([again.created, again.added, again.id], [false, 0, first.id]);
  assert.strictEqual(writes(db), before, 'zero writes');
  assert.strictEqual(db.prepare('SELECT updated_at FROM collections WHERE id = ?').get(first.id).updated_at, updated);
});

test('none of the models in the library: no empty collection is made', () => {
  const db = newDb();
  const before = writes(db);
  const r = placeInCollection(db, 'Exemplo 1', ['/nao/existe.3mf'], T0);
  assert.deepStrictEqual([r.created, r.added], [false, 0]);
  assert.strictEqual(collections.listCollections(db).length, 0);
  assert.strictEqual(writes(db), before);
});

test('a part goes in as its model (the one the library shows; "no collection" looks at it)', () => {
  const db = newDb();
  const r = placeInCollection(db, 'Exemplo 1', ['/lib/4/quatro-b.3mf'], T0);
  assert.deepStrictEqual(memberIds(db, r.id), [10]);
  assert.strictEqual(placeInCollection(db, 'Exemplo 1', ['/lib/4/quatro.3mf', '/lib/4/quatro-b.3mf'], T1).added, 0);
});

test('a link-only model downloaded later stays in the collection (as its files), and placing again writes nothing', () => {
  const db = newDb();
  const r = placeInCollection(db, 'Exemplo 1', [ONLINE], T0);
  assert.deepStrictEqual(memberIds(db, r.id), [3]);
  // what the download does (site-details.js finishFolder): new rows for the files, then the online one is folded into them
  db.exec("INSERT INTO models (id, filePath, fileName) VALUES (20, '/lib/3/tres.3mf', 'tres.3mf'), (21, '/lib/3/tres-b.3mf', 'tres-b.3mf')");
  db.exec('UPDATE models SET partOf = 20 WHERE id = 21');
  assert.strictEqual(mergeOnlineModel(db, ONLINE, ['/lib/3/tres.3mf', '/lib/3/tres-b.3mf'], '/lib/3/tres.3mf'), true);
  assert.ok(!db.prepare('SELECT 1 FROM models WHERE id = 3').get(), 'the online model (id 3) is gone: the id changed');
  assert.deepStrictEqual(memberIds(db, r.id), [20, 21], 'its collection went with it to the files');
  const before = writes(db);
  assert.strictEqual(placeInCollection(db, 'Exemplo 1', ['/lib/3/tres.3mf'], T1).added, 0);
  assert.strictEqual(writes(db), before);
});

test('a name the library refuses (too long) throws and writes nothing', () => {
  const db = newDb();
  const before = writes(db);
  assert.throws(() => placeInCollection(db, 'x'.repeat(121), ['/lib/1/um.3mf'], T0), /at most 120/);
  assert.throws(() => placeInCollection(db, '   ', ['/lib/1/um.3mf'], T0), /name/);
  assert.strictEqual(writes(db), before);
  assert.strictEqual(collections.listCollections(db).length, 0);
});

test('making the collection and adding to it is one transaction: a failure in the middle leaves no empty collection', () => {
  const db = newDb();
  collections.ensureCollectionsSchema(db);
  db.exec("CREATE TRIGGER falha BEFORE INSERT ON collection_models BEGIN SELECT RAISE(ABORT, 'disco cheio'); END");
  assert.throws(() => placeInCollection(db, 'Exemplo 1', ['/lib/1/um.3mf'], T0), /disco cheio/);
  assert.strictEqual(collections.listCollections(db).length, 0);
});

fs.rmSync(dir, { recursive: true, force: true });
