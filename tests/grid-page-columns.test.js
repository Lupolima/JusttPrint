#!/usr/bin/env node
'use strict';

// get-models-filtered with a page (limit/offset) works out each model's tag list and places only for
// the models on the page, and answers exactly what the single query did: the same models, in the same
// order (ties included), with the same fields in the same order.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-grid-page-'));
process.env.XDG_CONFIG_HOME = tmp;
const database = require('../src/core/database');
database.db = new Database(path.join(tmp, 'test.db'));
const db = database.db;
db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, source TEXT,
    notes TEXT, description TEXT, printed INTEGER DEFAULT 0, print_status TEXT, print_count INTEGER DEFAULT 0, last_printed_at TEXT,
    parentModel TEXT, title TEXT, hash TEXT, size INTEGER, license TEXT, modifiedDate TEXT, dateAdded TEXT, isNew INTEGER DEFAULT 0,
    rating INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0, bundleKey TEXT, bundleLabel TEXT, bundleKind TEXT, thumbnail TEXT,
    has_thumb INTEGER DEFAULT 0, multi_thumb INTEGER DEFAULT 0, partOf INTEGER);
  CREATE INDEX idx_models_filepath ON models(filePath);
  CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
  CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
// No spools: the filament check has nothing to say (its own tables are not part of this test).
require('../src/core/filament-check').fitForLibrary = () => new Map();
console.debug = () => {};

const categories = require('../src/core/categories');
categories.ensureTables(db);
const { MODEL_LIST_COLUMNS_QUALIFIED } = require('../src/core/models');
const { getModelsFilteredHandler } = require('../src/server/ipc/models');
const { applyPortugueseTitles } = require('../src/server/site-details');

// 60 models: few distinct dates, sizes and names (many ties), tags given in a mixed order, some
// with places, some parts, some with a Portuguese title.
const N = 60;
const addModel = db.prepare(
  `INSERT INTO models (filePath, fileName, designer, title, size, modifiedDate, dateAdded, rating, print_status, print_count, partOf, has_thumb)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
);
const addTag = db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)');
const tagId = db.prepare('SELECT id FROM tags WHERE name = ?').pluck();
const tagModel = db.prepare('INSERT INTO model_tags (model_id, tag_id) VALUES (?, ?)');
for (const name of ['zeta', 'alpha', 'mid', 'beta', 'omega']) addTag.run(name);
const sub = db.prepare('SELECT id FROM categories WHERE parent_id IS NOT NULL ORDER BY id LIMIT 2').pluck().all();
const top = db.prepare('SELECT id FROM categories WHERE parent_id IS NULL ORDER BY id LIMIT 1').pluck().get();
db.transaction(() => {
  for (let i = 0; i < N; i++) {
    const folder = i % 3 === 0 ? '/lib/a' : '/lib/b';
    const { lastInsertRowid: id } = addModel.run(
      `${folder}/m${(i * 37) % N}.stl`,
      `m${i % 7}.stl`,
      i % 4 ? `designer ${i % 3}` : null,
      i % 5 ? `title ${i % 4}` : null,
      1000 * (i % 6),
      `2026-01-0${1 + (i % 3)}T00:00:00.000Z`,
      `2026-02-0${1 + (i % 2)}T00:00:00.000Z`,
      i % 6,
      i % 4 === 1 ? 'printed' : null,
      i % 3,
      i > 50 && i % 2 ? 1 : null,
      i % 2
    );
    const names = [['zeta', 'alpha', 'mid'], ['beta'], [], ['omega', 'beta', 'alpha']][i % 4];
    for (const name of names) tagModel.run(id, tagId.get(name));
    if (i % 5 === 1) db.prepare('INSERT INTO model_categories (model_id, category_id) VALUES (?, ?)').run(id, sub[i % 2]);
    if (i % 7 === 2) db.prepare('INSERT INTO model_categories (model_id, category_id) VALUES (?, ?)').run(id, top);
  }
  db.exec(require('../src/core/makerworld').PORTUGUESE_TABLE_SQL);
  db.prepare("INSERT INTO jp_titulos_pt (model_id, titulo) SELECT id, 'título ' || id FROM models WHERE id % 4 = 0").run();
})();

// The single query as it was: every column worked out for each matching model, then sorted and cut.
const TAG_LIST = '(SELECT GROUP_CONCAT(t.name, char(31)) FROM model_tags mt JOIN tags t ON t.id = mt.tag_id WHERE mt.model_id = models.id) AS tagList';
const ORDER = {
  'date-desc': 'ORDER BY modifiedDate DESC',
  'date-asc': 'ORDER BY modifiedDate ASC',
  'name-asc': 'ORDER BY fileName ASC',
  'size-desc': 'ORDER BY size DESC',
  'rating-desc': 'ORDER BY rating DESC, fileName ASC',
  'printcount-asc': 'ORDER BY COALESCE(print_count, 0) ASC, fileName ASC',
  'designer-asc': 'ORDER BY designer ASC',
  'title-desc': 'ORDER BY title DESC',
  'directory-asc': 'ORDER BY filePath ASC'
};
function before(filters, language) {
  const where = ['partOf IS NULL'];
  const params = [];
  if (filters.tags) {
    where.push(
      `EXISTS (SELECT 1 FROM model_tags mt INNER JOIN tags t ON t.id = mt.tag_id WHERE mt.model_id = models.id AND t.name IN (${filters.tags.map(() => '?').join(', ')}))`
    );
    params.push(...filters.tags);
  }
  let sql = `SELECT ${MODEL_LIST_COLUMNS_QUALIFIED}, ${categories.PLACE_COLUMNS}, ${TAG_LIST} FROM models WHERE ${where.join(' AND ')} ${ORDER[filters.sortOption]}`;
  if (filters.limit != null) sql += ` LIMIT ${filters.limit}${filters.offset != null ? ` OFFSET ${filters.offset}` : ''}`;
  else if (filters.offset != null) sql += ` LIMIT 999999 OFFSET ${filters.offset}`;
  const rows = applyPortugueseTitles(db.prepare(sql).all(...params), language);
  for (const row of rows) {
    row.tags = row.tagList ? String(row.tagList).split('\x1f') : [];
    row.tagsLoaded = true;
    delete row.tagList;
  }
  return rows;
}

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
  await test('every page, sort and filter: the same JSON as the single query', async () => {
    let compared = 0;
    for (const sortOption of Object.keys(ORDER))
      for (const extra of [{}, { tags: ['alpha', 'beta'] }])
        for (const language of ['en', 'pt-BR'])
          for (const page of [{ limit: 7 }, { limit: 7, offset: 7 }, { limit: 7, offset: 49 }, { limit: 500 }, { limit: 7, offset: 200 }, { offset: 9 }, {}]) {
            const filters = { sortOption, ...extra, ...page };
            const got = JSON.stringify(await getModelsFilteredHandler({ language }, filters));
            assert.strictEqual(got, JSON.stringify(before(filters, language)), JSON.stringify(filters));
            compared++;
          }
    assert.ok(compared > 200);
  });

  await test('the pages put together are the whole list, in order', async () => {
    const whole = await getModelsFilteredHandler({}, { sortOption: 'date-desc' });
    const pages = [];
    for (let offset = 0; offset < whole.length + 7; offset += 7)
      pages.push(...(await getModelsFilteredHandler({}, { sortOption: 'date-desc', limit: 7, offset })));
    assert.deepStrictEqual(
      pages.map((m) => m.id),
      before({ sortOption: 'date-desc', limit: 999999 }, 'en').map((m) => m.id)
    );
  });

  await test('an index that holds all the ids need (read in another order): the same order as the single query', async () => {
    // Reading only the ids, SQLite would rather walk this index than the table: ties would come in
    // its order (by name), not the table's.
    db.exec('CREATE INDEX idx_test_name_size ON models(fileName, size)');
    try {
      const plan = (select) =>
        db
          .prepare(`EXPLAIN QUERY PLAN SELECT ${select} FROM models WHERE LOWER(fileName) LIKE ? ORDER BY size DESC LIMIT 7`)
          .all('%.stl')
          .map((row) => row.detail)
          .join(' ');
      assert.match(plan('models.id'), /COVERING INDEX idx_test_name_size/, 'the test needs the ids read from the index');
      assert.doesNotMatch(plan(MODEL_LIST_COLUMNS_QUALIFIED), /idx_test_name_size/, 'the test needs the page read from the table');
      const ids = (select, offset) =>
        db
          .prepare(`SELECT ${select} FROM models WHERE LOWER(fileName) LIKE ? ORDER BY size DESC LIMIT 7 OFFSET ${offset}`)
          .all('%.stl')
          .map((row) => row.id);
      let differs = false;
      for (const offset of [0, 7, 14, 21, 28]) {
        const got = await getModelsFilteredHandler({}, { includeParts: true, fileType: 'stl', sortOption: 'size-desc', limit: 7, offset });
        const want = ids(MODEL_LIST_COLUMNS_QUALIFIED, offset);
        assert.deepStrictEqual(
          got.map((m) => m.id),
          want,
          `offset ${offset}`
        );
        if (JSON.stringify(ids('models.id', offset)) !== JSON.stringify(want)) differs = true;
      }
      assert.ok(differs, 'the test needs the ids alone to come in another order');
    } finally {
      db.exec('DROP INDEX idx_test_name_size');
    }
  });

  await test('a page works out the tag lists of its own models only, not of every model that matches', async () => {
    let calls = 0;
    // char(31) is the tag list's separator: SQLite calls it once for each tag it puts in a list.
    db.function('char', { deterministic: false }, (code) => {
      calls++;
      return String.fromCharCode(code);
    });
    try {
      const page = await getModelsFilteredHandler({}, { sortOption: 'date-desc', limit: 5, offset: 40 });
      const onPage = page.reduce((n, m) => n + m.tags.length, 0);
      const everywhere = db.prepare('SELECT COUNT(*) FROM model_tags mt JOIN models m ON m.id = mt.model_id WHERE m.partOf IS NULL').pluck().get();
      assert.ok(onPage < everywhere / 4, 'the test needs a page with few of the tags');
      assert.ok(calls <= onPage, `tag lists worked out for ${calls} tags; the page has ${onPage}`);
    } finally {
      db.function('char', { deterministic: true }, (code) => String.fromCharCode(code));
    }
  });

  await test('a model removed by another connection while a page is read: the page is read as it was', async () => {
    db.pragma('journal_mode = WAL'); // as the app runs: another connection can write while this one reads
    const other = new Database(path.join(tmp, 'test.db'));
    const filters = { sortOption: 'date-desc', limit: 7, offset: 7 };
    const want = (await getModelsFilteredHandler({}, filters)).map((m) => m.id);
    const prepare = db.prepare;
    let removed = false;
    // Just before the page's columns are read (after its ids), the other connection removes one of them.
    db.prepare = function (sql) {
      if (!removed && /json_each/.test(sql)) {
        removed = true;
        other.prepare('DELETE FROM models WHERE id = ?').run(want[3]);
      }
      return prepare.call(this, sql);
    };
    try {
      const got = await getModelsFilteredHandler({}, filters);
      assert.ok(removed, 'the test needs the removal between the queries');
      assert.deepStrictEqual(
        got.map((m) => m.id),
        want
      );
    } finally {
      db.prepare = prepare;
      other.close();
    }
  });
})();
