'use strict';

// fitForLibrary() matches each (material, color) with the spools once, not once per model, and keeps
// that while only plate filaments change (a new model must not make every color be matched again).

const assert = require('assert');
const Database = require('better-sqlite3');
const check = require('../src/core/filament-check');
const { ensureFilamentSchema } = require('../src/core/filament-schema');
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

const fresh = () => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec('CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, print_status TEXT, dateAdded TEXT)');
  const log = console.log;
  console.log = () => {};
  try {
    ensureFilamentSchema(db);
  } finally {
    console.log = log;
  }
  check.forgetFits();
  return db;
};
const spool = (db, material, color, remaining) => spools.saveSpool(db, { material, color_hex: color, initial_weight: 1000, remaining });
const model = (db, rows) => {
  const id = Number(db.prepare('INSERT INTO models (print_status) VALUES (NULL)').run().lastInsertRowid);
  rows.forEach(([material, color, grams], i) =>
    db
      .prepare('INSERT INTO model_plate_filaments (model_id, plate_index, slot, material, color_hex, grams) VALUES (?, 1, ?, ?, ?, ?)')
      .run(id, i + 1, material, color, grams)
  );
  return id;
};

test('the same color with different grams per model: each model keeps its own left/short', () => {
  const db = fresh();
  spool(db, 'PLA', '#ffffff', 100);
  const small = model(db, [['PLA', '#ffffff', 40]]);
  const big = model(db, [['PLA', '#ffffff', 150]]);
  const twice = model(db, [
    ['PLA', '#ffffff', 60],
    ['PLA', '#fafafa', 60]
  ]);
  const fits = check.fitForLibrary(db);
  assert.strictEqual(fits.get(small).ready, true);
  assert.strictEqual(fits.get(big).ready, false, 'the first model using the white must not spend it for the next');
  assert.strictEqual(fits.get(twice).ready, false, 'two needs of one model still share the spool');
  assert.deepStrictEqual(
    fits.get(twice).colors.map((c) => c.ok),
    [true, false]
  );
});

test('same color, different material; a need without color or material', () => {
  const db = fresh();
  spool(db, 'PETG', '#2f6fdf', 500);
  const pla = model(db, [['PLA', '#2f6fdf', 10]]);
  const petg = model(db, [['PETG Basic', '#2f6fdf', 10]]);
  const anyMaterial = model(db, [[null, '#2f6fdf', 10]]);
  const noColor = model(db, [['PETG', null, 10]]);
  const fits = check.fitForLibrary(db);
  assert.deepStrictEqual(
    [pla, petg, anyMaterial, noColor].map((id) => fits.get(id).ready),
    [false, true, true, true]
  );
  assert.deepStrictEqual(fits.get(pla).missing, ['blue']);
  assert.strictEqual(fits.get(noColor).colors[0].name, 'filament');
});

test('a memo gives the same answer as none, and is filled once per (material, color)', () => {
  const db = fresh();
  spool(db, 'PLA', '#111111', 20);
  spool(db, 'PLA', '#0a0a0a', 500);
  const available = check.availableSpools(db);
  const memo = new Map();
  for (const grams of [10, 30, 600, null]) {
    const needs = [
      { slot: 1, material: 'PLA Basic', color: '#000000', grams },
      { slot: 2, material: 'PLA', color: null, grams: 5 }
    ];
    assert.deepStrictEqual(check.checkNeeds(needs, available, { memo }), check.checkNeeds(needs, available));
  }
  assert.strictEqual(memo.size, 2);
});

test('only plate filaments changed: the spools are not read again, and the new model is checked', () => {
  const db = fresh();
  spool(db, 'PLA', '#ffffff', 500);
  const a = model(db, [['PLA', '#ffffff', 10]]);
  check.fitForLibrary(db);
  const prepare = db.prepare.bind(db);
  let spoolReads = 0;
  db.prepare = (sql) => {
    if (/FROM spools s LEFT JOIN/.test(sql)) spoolReads++;
    return prepare(sql);
  };
  const b = model(db, [['PLA', '#ffffff', 10]]);
  const fits = check.fitForLibrary(db);
  assert.strictEqual(spoolReads, 0, 'spools unchanged: not worked out again');
  assert.deepStrictEqual([fits.has(a), fits.get(b).ready], [true, true]);
  // A spool change does rebuild with the new spools.
  db.prepare('UPDATE spools SET used_weight = 995, updated_at = ?').run('9999');
  assert.strictEqual(check.fitForLibrary(db).get(b).ready, false);
  assert.strictEqual(spoolReads, 1);
});

test('a hold moved to another spool with the same total is noticed', () => {
  const db = fresh();
  db.pragma('foreign_keys = OFF');
  const white = spool(db, 'PLA', '#ffffff', 100);
  const black = spool(db, 'PLA', '#000000', 100);
  const w = model(db, [['PLA', '#ffffff', 50]]);
  const k = model(db, [['PLA', '#000000', 50]]);
  db.prepare('INSERT INTO queue_spool_holds (queue_id, spool_id, grams) VALUES (1, ?, 80)').run(white.id);
  let fits = check.fitForLibrary(db);
  assert.deepStrictEqual([fits.get(w).ready, fits.get(k).ready], [false, true]);
  // The queue rewrites its holds: same count and grams, another spool.
  db.prepare('DELETE FROM queue_spool_holds').run();
  db.prepare('INSERT INTO queue_spool_holds (queue_id, spool_id, grams) VALUES (1, ?, 80)').run(black.id);
  model(db, [['PLA', '#ffffff', 1]]);
  fits = check.fitForLibrary(db);
  assert.deepStrictEqual([fits.get(w).ready, fits.get(k).ready], [true, false]);
});

test('the memo is keyed by printer and its lists are never reordered', () => {
  const db = fresh();
  const a = spool(db, 'PLA', '#101010', 900);
  const b = spool(db, 'PLA', '#000000', 50);
  const available = check.availableSpools(db);
  const memo = new Map();
  const need = [{ slot: 1, material: 'PLA', color: '#000000', grams: 10 }];
  const [first] = [check.checkNeeds(need, available, { memo }), check.checkNeeds(need, available, { memo, printerId: 7 })];
  assert.strictEqual(memo.size, 2, 'one entry per printer');
  const [entry] = [...memo.values()];
  assert.deepStrictEqual(
    entry.matches.map((m) => m.spool.id),
    [a.id, b.id],
    'kept in spool order, not sorted in place'
  );
  assert.strictEqual(first.needs[0].spool.id, b.id, 'the nearest color first');
});
