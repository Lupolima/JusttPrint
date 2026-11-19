#!/usr/bin/env node
'use strict';

// get-all-tags answers the list it read last time until something is written to the database (by
// this connection or another one), and reads it again after any write.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-tags-cache-'));
process.env.XDG_CONFIG_HOME = tmp;
const file = path.join(tmp, 'test.db');
const database = require('../src/core/database');
database.db = new Database(file);
database.db.pragma('journal_mode = WAL');
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE);
  CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
  CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  INSERT INTO models (id, filePath) VALUES (1, '/a.stl'), (2, '/b.stl');
  INSERT INTO tags (name) VALUES ('vase'), ('robot');
  INSERT INTO model_tags VALUES (1, 1), (2, 1), (2, 2);`);
const { getAllTagsHandler } = require('../src/server/ipc/tags');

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

const fresh = () =>
  database.db
    .prepare(
      `SELECT t.id, t.name, COUNT(DISTINCT mt.model_id) as model_count FROM tags t LEFT JOIN model_tags mt ON t.id = mt.tag_id
       WHERE t.name != '' GROUP BY t.id, t.name ORDER BY t.name`
    )
    .all();
const counts = async () => Object.fromEntries((await getAllTagsHandler()).map((t) => [t.name, t.model_count]));

(async () => {
  await test('asked again with nothing written: the same list, not read again', async () => {
    const first = await getAllTagsHandler();
    assert.deepStrictEqual(first, fresh());
    assert.strictEqual(await getAllTagsHandler(), first);
  });

  await test('a new tag shows up', async () => {
    database.db.prepare('INSERT INTO tags (name) VALUES (?)').run('boat');
    assert.deepStrictEqual(await counts(), { boat: 0, robot: 1, vase: 2 });
  });

  await test('a tag put on a model changes its count', async () => {
    database.db.prepare('INSERT INTO model_tags VALUES (1, 2)').run();
    assert.strictEqual((await counts()).robot, 2);
  });

  await test('a renamed tag shows its new name', async () => {
    database.db.prepare("UPDATE tags SET name = 'ship' WHERE name = 'boat'").run();
    assert.deepStrictEqual(Object.keys(await counts()), ['robot', 'ship', 'vase']);
  });

  await test('a deleted tag goes away', async () => {
    database.db.prepare("DELETE FROM tags WHERE name = 'ship'").run();
    assert.deepStrictEqual(Object.keys(await counts()), ['robot', 'vase']);
  });

  await test('a write by another connection is seen', async () => {
    await getAllTagsHandler();
    const other = new Database(file);
    other.prepare('DELETE FROM model_tags WHERE tag_id = 2').run();
    other.close();
    assert.strictEqual((await counts()).robot, 0);
  });

  await test('another database opened in its place (a restore) is read', async () => {
    // Two connections opened fresh have the same version: only the connection tells them apart.
    const before = database.db;
    const copy = (name, tag) => {
      const out = path.join(tmp, name);
      before.prepare('VACUUM INTO ?').run(out);
      const writer = new Database(out);
      writer.prepare('INSERT INTO tags (name) VALUES (?)').run(tag);
      writer.close();
      return new Database(out);
    };
    const a = copy('a.db', 'only-in-a');
    const b = copy('b.db', 'only-in-b');
    database.db = a;
    assert.ok('only-in-a' in (await counts()));
    database.db = b;
    const now = await counts();
    assert.ok('only-in-b' in now && !('only-in-a' in now));
    a.close();
    b.close();
    database.db = before;
  });

  await test('a list read inside a transaction that is rolled back is not kept', async () => {
    const before = await getAllTagsHandler();
    try {
      database.db.transaction(() => {
        database.db.prepare('DELETE FROM model_tags').run();
        getAllTagsHandler();
        throw new Error('roll back');
      })();
    } catch (_) {
      /* rolled back */
    }
    assert.deepStrictEqual(await getAllTagsHandler(), before);
  });

  await test('same answer as reading it now, after all of the above', async () => {
    assert.deepStrictEqual(await getAllTagsHandler(), fresh());
  });

  await test('the same list as the grouped query, in many states, without sorting for COUNT(DISTINCT)', async () => {
    const db = database.db;
    let seed = 7;
    const rand = (n) => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
    db.exec("INSERT INTO tags (name) VALUES (''), (NULL), (NULL), ('Zed'), ('zed'), ('ünï'), ('a b')");
    for (let round = 0; round < 40; round++) {
      const tagIds = db.prepare('SELECT id FROM tags').pluck().all();
      for (let i = 0; i < 1 + rand(6); i++) {
        const what = rand(5);
        if (what === 0) db.prepare('INSERT OR IGNORE INTO tags (name) VALUES (?)').run(`t${rand(30)}`);
        else if (what === 1) db.prepare('DELETE FROM tags WHERE id = ?').run(tagIds[rand(tagIds.length)]);
        else if (what === 2) db.prepare('DELETE FROM model_tags WHERE tag_id = ?').run(tagIds[rand(tagIds.length)]);
        else if (what === 3 && rand(3) === 0) db.prepare('INSERT INTO model_tags VALUES (NULL, ?)').run(tagIds[rand(tagIds.length)]);
        // Models that are gone and tags that are gone still count, as before.
        else db.prepare('INSERT OR IGNORE INTO model_tags VALUES (?, ?)').run(1 + rand(40), tagIds[rand(tagIds.length)] + rand(2));
      }
      assert.deepStrictEqual(await getAllTagsHandler(), fresh(), `round ${round}`);
    }
    assert.ok(db.prepare('SELECT COUNT(*) FROM model_tags WHERE model_id IS NULL').pluck().get() > 0, 'rows without a model were tried');
    const prepare = db.prepare.bind(db);
    const asked = [];
    db.prepare = (sql) => {
      asked.push(sql);
      return prepare(sql);
    };
    db.exec("INSERT INTO tags (name) VALUES ('plan')");
    try {
      await getAllTagsHandler();
    } finally {
      db.prepare = prepare;
    }
    const sql = asked.find((s) => /FROM tags/.test(s));
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => row.detail);
    assert.ok(!plan.some((d) => /count\(DISTINCT\)/i.test(d)), plan.join(' | '));
  });

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})();
