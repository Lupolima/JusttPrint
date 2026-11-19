'use strict';

// fitForLibrary() is asked once per model shown (get-model) and once per grid page: with nothing
// written to the database since the last answer, it answers again without reading the spools,
// holds and plate tables' totals; after any write (this connection or another), or inside a
// transaction, it reads them as before and answers what a fresh check would.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const check = require('../src/core/filament-check');
const { ensureFilamentSchema } = require('../src/core/filament-schema');
const { replacePlateFilaments } = require('../src/core/plate-filaments');
const spools = require('../src/core/spools');

function test(name, fn) {
  try {
    fn();
    console.log(`ok ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err.stack || err.message);
    process.exitCode = 1;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-fit-reads-'));
let files = 0;
/** A database file (another connection can open it), with the filament tables. */
const fresh = () => {
  const file = path.join(tmp, `${++files}.db`);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, print_status TEXT, dateAdded TEXT)');
  const log = console.log;
  console.log = () => {};
  try {
    ensureFilamentSchema(db);
  } finally {
    console.log = log;
  }
  check.forgetFits();
  return { db, file };
};
const spool = (db, material, color, remaining) => spools.saveSpool(db, { material, color_hex: color, initial_weight: 1000, remaining });
const model = (db, rows) => {
  const id = Number(db.prepare('INSERT INTO models (print_status) VALUES (NULL)').run().lastInsertRowid);
  replacePlateFilaments(
    db,
    id,
    '3mf',
    rows.map(([material, color, grams], i) => ({ plate: 1, slot: i + 1, material, color, grams }))
  );
  return id;
};
/** The library's fits worked out from scratch, as plain values. */
const plain = (fits) => JSON.stringify([...fits].sort((a, b) => a[0] - b[0]));
const truth = (db) => {
  check.forgetFits();
  return plain(check.fitForLibrary(db));
};
/** How many times the totals that tell whether spools or plates changed are read. */
const countTotals = (db) => {
  const prepare = db.prepare.bind(db);
  const counter = { n: 0 };
  db.prepare = (sql) => {
    if (/FROM model_plate_reads/.test(sql) && /COUNT\(\*\)/.test(sql)) counter.n++;
    return prepare(sql);
  };
  return counter;
};

test('asked again with nothing written: the totals are not read again', () => {
  const { db } = fresh();
  spool(db, 'PLA', '#ffffff', 500);
  model(db, [['PLA', '#ffffff', 10]]);
  const first = check.fitForLibrary(db);
  const totals = countTotals(db);
  for (let i = 0; i < 50; i++) assert.strictEqual(check.fitForLibrary(db), first);
  assert.strictEqual(totals.n, 0, `read ${totals.n} times for 50 answers`);
});

test('after each kind of write, the answer is what a fresh check gives', () => {
  const { db, file } = fresh();
  db.pragma('foreign_keys = OFF');
  const white = spool(db, 'PLA', '#ffffff', 100);
  const black = spool(db, 'PLA', '#000000', 100);
  const w = model(db, [['PLA', '#ffffff', 50]]);
  model(db, [['PLA', '#000000', 50]]);
  const other = (fn) => {
    const second = new Database(file);
    try {
      fn(second);
    } finally {
      second.close();
    }
  };
  const writes = [
    ['a spool used', () => db.prepare('UPDATE spools SET used_weight = 980, updated_at = ? WHERE id = ?').run('9999', white.id)],
    ['a new spool', () => spool(db, 'PLA', '#ffffff', 900)],
    ['a hold', () => db.prepare('INSERT INTO queue_spool_holds (queue_id, spool_id, grams) VALUES (1, ?, 80)').run(black.id)],
    [
      // As the plate job does (plate-filament-job.js): the rows, then when they were read.
      'a model read again',
      () => {
        replacePlateFilaments(db, w, '3mf', [{ plate: 1, slot: 1, material: 'PETG', color: '#ff0000', grams: 5 }]);
        db.prepare("INSERT OR REPLACE INTO model_plate_reads (model_id, file_key, read_at) VALUES (?, 'k1', '2029')").run(w);
      }
    ],
    ['a new model', () => model(db, [['PLA', '#000000', 30]])],
    ['a plate read', () => db.prepare("INSERT OR REPLACE INTO model_plate_reads (model_id, file_key, read_at) VALUES (?, 'k', '2030')").run(w)],
    ['another connection uses a spool', () => other((o) => o.prepare("UPDATE spools SET used_weight = 0, updated_at = '9998' WHERE id = ?").run(white.id))],
    ['another connection reads a model', () => other((o) => o.prepare('DELETE FROM model_plate_filaments WHERE model_id = ?').run(w))],
    ['a write elsewhere', () => db.exec('CREATE TABLE IF NOT EXISTS other (x); INSERT INTO other VALUES (1)')]
  ];
  for (const [name, write] of writes) {
    check.fitForLibrary(db);
    write();
    const answer = plain(check.fitForLibrary(db));
    assert.strictEqual(answer, truth(db), name);
  }
});

test('a check inside a transaction that is rolled back is not kept', () => {
  const { db } = fresh();
  spool(db, 'PLA', '#ffffff', 100);
  const m = model(db, [['PLA', '#ffffff', 50]]);
  const before = plain(check.fitForLibrary(db));
  try {
    db.transaction(() => {
      db.prepare("UPDATE spools SET used_weight = 990, updated_at = '9999'").run();
      assert.strictEqual(check.fitForLibrary(db).get(m).ready, false, 'inside: the spool is used up');
      throw new Error('roll back');
    })();
  } catch (_) {
    /* rolled back */
  }
  assert.strictEqual(plain(check.fitForLibrary(db)), before);
  assert.strictEqual(before, truth(db));
});

test('another database connection gets its own answer', () => {
  const a = fresh().db;
  spool(a, 'PLA', '#ffffff', 100);
  const ma = model(a, [['PLA', '#ffffff', 50]]);
  const fitsA = plain(check.fitForLibrary(a));
  const b = fresh().db;
  // Same totals as `a` would give a mix-up if the answer were kept by totals alone.
  assert.strictEqual(check.fitForLibrary(b).size, 0);
  assert.strictEqual(plain(check.fitForLibrary(a)), fitsA);
  assert.strictEqual(check.fitForLibrary(a).get(ma).ready, true);
});

fs.rmSync(tmp, { recursive: true, force: true });
