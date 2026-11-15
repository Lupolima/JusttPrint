#!/usr/bin/env node
'use strict';

// Moving the pictures already in a database into files (src/server/thumbnail-files-convert.js) and
// the command line tool around it (src/server/thumbnail-files-cli.js): extract, move, compact,
// verify and inline, run as a separate process on made-up libraries, as it is run on a real one.

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-thumbnail-files-cli-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'app', 'justtprint.db');
const files = require('../src/core/thumbnail-files');
const convert = require('../src/server/thumbnail-files-convert');

const CLI = path.join(__dirname, '..', 'src', 'server', 'thumbnail-files-cli.js');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const fileSha = (file) => sha(fs.readFileSync(file));
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TYPES = ['image/png', 'image/webp', 'image/jpeg', 'image/gif'];

/** A made-up picture: its bytes depend on n, so each n is a different file. */
const picture = (n, size = 0) => {
  const body = size ? Buffer.alloc(size, n % 251) : Buffer.from(`picture number ${n}`);
  return `data:${TYPES[n % TYPES.length]};base64,${Buffer.concat([PNG_SIGNATURE, Buffer.from(String(n)), body]).toString('base64')}`;
};
/** Stays in the database: a type that is not kept as a file. */
const AVIF = `data:image/avif;base64,${Buffer.from('not kept as a file').toString('base64')}`;
const GRID_COPY = 'data:image/webp;base64,UklGRgAAAABXRUJQ';

let dirCount = 0;
const newDir = (name) => {
  const dir = path.join(tmp, `${name}-${++dirCount}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

/** The tables a library has (the parts that matter here), and the author's grid copy triggers. */
const SCHEMA = `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE);
  CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id)) WITHOUT ROWID;
  CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT, fileName TEXT, partOf TEXT, size REAL,
    has_thumb INTEGER NOT NULL DEFAULT 0, thumbnail TEXT);
  CREATE TABLE model_files (id INTEGER PRIMARY KEY, model_id INTEGER, digest BLOB);
  CREATE TABLE model_folders (path TEXT PRIMARY KEY, cover TEXT, cover_thumbnail TEXT, created_at TEXT NOT NULL);
  CREATE TABLE grid_thumbnails (model_id INTEGER PRIMARY KEY, data_url TEXT, source_chars INTEGER NOT NULL, made_at TEXT NOT NULL);
  CREATE TRIGGER grid_thumbnails_changed AFTER UPDATE OF thumbnail ON models
    WHEN OLD.thumbnail IS NOT NEW.thumbnail
    BEGIN DELETE FROM grid_thumbnails WHERE model_id = OLD.id; END;
  CREATE TRIGGER grid_thumbnails_removed AFTER DELETE ON models
    BEGIN DELETE FROM grid_thumbnails WHERE model_id = OLD.id; END;
`;
/** What the app adds on top: triggers that change other tables when pictures change. */
const APP_TRIGGERS = `
  CREATE TABLE oversized_thumbnails (model_id INTEGER PRIMARY KEY);
  CREATE TRIGGER oversized_thumbnails_insert AFTER INSERT ON models WHEN length(NEW.thumbnail) > 1000000
    BEGIN INSERT OR IGNORE INTO oversized_thumbnails (model_id) VALUES (NEW.id); END;
  CREATE TRIGGER oversized_thumbnails_update AFTER UPDATE OF thumbnail ON models
    BEGIN
      DELETE FROM oversized_thumbnails WHERE model_id = NEW.id AND (NEW.thumbnail IS NULL OR length(NEW.thumbnail) <= 1000000);
      INSERT OR IGNORE INTO oversized_thumbnails (model_id) SELECT NEW.id WHERE length(NEW.thumbnail) > 1000000;
    END;
  CREATE TRIGGER models_thumb_flags_insert AFTER INSERT ON models
    BEGIN UPDATE models SET has_thumb = (NEW.thumbnail IS NOT NULL AND NEW.thumbnail != '') WHERE id = NEW.id; END;
  CREATE TRIGGER models_thumb_flags_update AFTER UPDATE OF thumbnail ON models WHEN OLD.thumbnail IS NOT NEW.thumbnail
    BEGIN UPDATE models SET has_thumb = (NEW.thumbnail IS NOT NULL AND NEW.thumbnail != '') WHERE id = NEW.id; END;
  CREATE TRIGGER cache_generation_update AFTER UPDATE OF thumbnail, filePath, partOf ON models
    WHEN OLD.thumbnail IS NOT NEW.thumbnail OR OLD.filePath IS NOT NEW.filePath OR OLD.partOf IS NOT NEW.partOf
    BEGIN INSERT INTO settings (key, value) VALUES ('cacheGeneration', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1; END;
`;

/**
 * A made-up library: galleries of 1 to 12 pictures, 30 models that share a picture with another,
 * 2 pictures of 5 MB, 3 `3d.png` parts, one picture that stays in the database, folder covers
 * (the same picture as a model's), grid copies, tags. withApp: the app's triggers too.
 */
function makeLibrary(file, { models = 200, withApp = false } = {}) {
  const db = new Database(file);
  db.exec(SCHEMA);
  if (withApp) db.exec(APP_TRIGGERS);
  db.pragma('user_version = 7');
  const insert = db.prepare('INSERT INTO models (filePath, fileName, size, thumbnail) VALUES (?, ?, ?, ?)');
  const grid = db.prepare('INSERT INTO grid_thumbnails (model_id, data_url, source_chars, made_at) VALUES (?, ?, ?, ?)');
  db.transaction(() => {
    db.prepare("INSERT INTO settings (key, value) VALUES ('cacheGeneration', '1'), ('theme', 'dark')").run();
    for (const name of ['benchy', 'tools', 'toys']) db.prepare('INSERT INTO tags (name) VALUES (?)').run(name);
    for (let i = 1; i <= models; i++) {
      const parts = [];
      for (let p = 0; p < 1 + (i % 12); p++) parts.push(picture(i * 100 + p));
      if (i <= 30 && models > 100) parts.push(picture((i + 100) * 100)); // shared with model i + 100
      if (i === 1 || i === 2) parts.unshift(picture(i, 5 * 1024 * 1024));
      if (i === 5 || i === 6) parts.splice(1, 0, '3d.png');
      if (i === 7) parts.push('3d.png');
      if (i === 8) parts.push(AVIF);
      const thumbnail = i === 9 ? null : parts.join('::');
      const { lastInsertRowid } = insert.run(`/library/model-${i}.stl`, `model-${i}.stl`, i * 1.5, thumbnail);
      if (i % 3 === 0 && thumbnail) grid.run(lastInsertRowid, i % 2 ? GRID_COPY : null, parts[0].length, '2000-01-01T00:00:00.000Z');
      if (i % 4 === 0) db.prepare('INSERT INTO model_tags (model_id, tag_id) VALUES (?, ?)').run(lastInsertRowid, 1 + (i % 3));
      if (i % 10 === 0) db.prepare('INSERT INTO model_files (model_id, digest) VALUES (?, ?)').run(lastInsertRowid, Buffer.from([i, 0, 255]));
    }
    const cover = db.prepare('INSERT INTO model_folders (path, cover, cover_thumbnail, created_at) VALUES (?, ?, ?, ?)');
    for (let f = 1; f <= 10; f++) cover.run(`/library/folder-${f}`, `model-${f * 10}.stl`, picture(f * 1000), '2000-01-01');
    cover.run('/library/own-cover', null, picture(999999), '2000-01-01');
    cover.run('/library/no-cover', null, null, '2000-01-01');
  })();
  db.close();
}

/** Every data URL part of the library that becomes a file, by its file name. */
function picturesOf(file) {
  const db = new Database(file, { readonly: true });
  const names = new Set();
  for (const sql of ['SELECT thumbnail AS v FROM models', 'SELECT cover_thumbnail AS v FROM model_folders']) {
    for (const { v } of db.prepare(sql).all()) {
      for (const part of (v || '').split('::')) {
        const ref = files.refOf(part);
        if (ref) names.add(ref.slice(files.PREFIX.length));
      }
    }
  }
  db.close();
  return names;
}

const listFiles = (dir) => {
  const found = [];
  for (const sub of fs.existsSync(dir) ? fs.readdirSync(dir) : []) for (const name of fs.readdirSync(path.join(dir, sub))) found.push(name);
  return found.sort();
};
const sideFiles = (file) => ['-wal', '-shm', '-journal'].filter((ext) => fs.existsSync(file + ext));
const rows = (file, sql) => {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
};

/** Run the tool as its own process; its report is the last line it prints. */
function cli(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 120000 });
  const last = (result.stdout || '').trim().split('\n').pop();
  let report = null;
  try {
    report = JSON.parse(last);
  } catch (_) {
    /* no report */
  }
  return { status: result.status, report, stderr: result.stderr };
}

/** A library, and a pictures folder. */
function setUp(options) {
  const dir = newDir('lib');
  const original = path.join(dir, 'original.db');
  makeLibrary(original, options);
  return { dir, original, photos: path.join(dir, 'photos', 'model') };
}
const copy = (from, to) => {
  fs.copyFileSync(from, to);
  return to;
};

// ---- the shared conversion, in this process ----

/** 60 models with 2 pictures each and a grid copy each, in memory. */
function smallLibrary() {
  const db = new Database(':memory:');
  db.exec(SCHEMA);
  for (let i = 1; i <= 60; i++) {
    db.prepare('INSERT INTO models (filePath, thumbnail) VALUES (?, ?)').run(`/m/${i}.stl`, `${picture(i * 10)}::${picture(i * 10 + 1)}`);
    db.prepare('INSERT INTO grid_thumbnails (model_id, data_url, source_chars, made_at) VALUES (?, ?, ?, ?)').run(i, GRID_COPY, 10 + i, 'then');
  }
  return db;
}
const thumbnails = (db) => db.prepare('SELECT id, thumbnail FROM models ORDER BY id').all();
const gridRows = (db) => db.prepare('SELECT * FROM grid_thumbnails ORDER BY model_id').all();

/** The database, with the UPDATE that stores the converted value replaced by `run`. */
function withUpdate(db, run) {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') {
        return (sql) => {
          const statement = target.prepare(sql);
          if (!/^UPDATE models SET thumbnail/.test(sql)) return statement;
          return { run: (...args) => run(statement, ...args) };
        };
      }
      const value = target[key];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

test('a batch converts at most `limit` models, keeps their grid copies, and says when none is left', () => {
  const db = smallLibrary();
  const dir = newDir('batch');
  const before = thumbnails(db);
  const grid = gridRows(db);
  const seen = [];
  let afterId = 0;
  for (let round = 0; round < 4; round++) {
    const result = convert.convertBatch(db, { afterId, limit: 25, dir });
    seen.push([result.rows, result.converted, result.done]);
    afterId = result.afterId;
  }
  assert.deepStrictEqual(seen, [
    [25, 25, false],
    [25, 25, false],
    [10, 10, true],
    [0, 0, true]
  ]);
  const after = thumbnails(db);
  assert.ok(
    after.every((row) => !row.thumbnail.includes('data:')),
    'nothing left in the database'
  );
  assert.deepStrictEqual(
    after.map((row) => ({ id: row.id, thumbnail: files.expand(row.thumbnail, { dir }) })),
    before,
    'the same pictures come back'
  );
  assert.deepStrictEqual(gridRows(db), grid, 'the grid copies are kept (the trigger would delete them)');
  assert.strictEqual(listFiles(dir).length, 120);
  assert.strictEqual(convert.convertRow(db, 1, { dir }), 'unchanged');
});

test('a model changed while it is being converted is read again: the newer pictures are converted, never overwritten', () => {
  const db = smallLibrary();
  const dir = newDir('cas');
  const changedTo = picture(123456);
  let changed = false;
  const racing = withUpdate(db, (statement, value, id, old) => {
    if (id === 7 && !changed) {
      changed = true;
      db.prepare('UPDATE models SET thumbnail = ? WHERE id = 7').run(changedTo); // someone saved new pictures meanwhile
    }
    return statement.run(value, id, old);
  });
  const first = convert.convertBatch(racing, { afterId: 0, limit: 25, dir });
  assert.deepStrictEqual([first.rows, first.converted, first.stuck, first.done, first.afterId], [25, 25, [], false, 25]);
  const stored = db.prepare('SELECT thumbnail FROM models WHERE id = 7').get().thumbnail;
  assert.ok(files.isRef(stored));
  assert.strictEqual(files.expand(stored, { dir }), changedTo, 'what was saved meanwhile, not the older pictures');
});

test('a model whose text never compares back the same is left as it is and reported, even in the last batch', () => {
  const db = smallLibrary();
  const dir = newDir('stuck');
  const before = thumbnails(db);
  // As with text that is not valid UTF-8: the compare-and-set never matches.
  const never = withUpdate(db, (statement, value, id, old) => statement.run(value, id, id === 55 ? `${old}x` : old));
  const seen = [];
  let afterId = null;
  for (let round = 0; round < 3; round++) {
    const result = convert.convertBatch(never, { afterId, limit: 25, dir });
    seen.push([result.rows, result.converted, result.stuck, result.done]);
    afterId = result.afterId;
  }
  assert.deepStrictEqual(seen, [
    [25, 25, [], false],
    [25, 25, [], false],
    [10, 9, [55], true]
  ]);
  assert.deepStrictEqual(db.prepare('SELECT thumbnail FROM models WHERE id = 55').get().thumbnail, before[54].thumbnail);
});

test('a failure after the files are written and before the update leaves the rows as they were; the next round reuses the files', () => {
  const db = smallLibrary();
  const dir = newDir('fail');
  const before = thumbnails(db);
  const grid = gridRows(db);
  let calls = 0;
  const failing = withUpdate(db, (statement, ...args) => {
    if (++calls === 3) throw new Error('disk gone');
    return statement.run(...args);
  });
  assert.throws(
    () => convert.convertBatch(failing, { afterId: 0, limit: 25, dir }),
    (error) => error.message === 'disk gone' && error.rowId === 3,
    'the error says which row'
  );
  assert.deepStrictEqual(thumbnails(db), before, 'the whole batch is rolled back');
  assert.deepStrictEqual(gridRows(db), grid);
  const orphans = listFiles(dir);
  assert.strictEqual(orphans.length, 6, 'the files of the 3 models reached are on disk, unused');
  const times = orphans.map((name) => fs.statSync(files.fileOf(name, dir)).mtimeMs);
  let afterId = 0;
  for (let result; !(result = convert.convertBatch(db, { afterId, limit: 25, dir })).done;) afterId = result.afterId;
  assert.deepStrictEqual(
    orphans.map((name) => fs.statSync(files.fileOf(name, dir)).mtimeMs),
    times,
    'written once'
  );
  for (const { thumbnail } of thumbnails(db)) for (const name of files.namesIn(thumbnail)) assert.ok(fs.existsSync(files.fileOf(name, dir)), name);
  assert.deepStrictEqual(gridRows(db), grid);
});

test('a batch stops once its time budget is spent (at least one model each time)', () => {
  const db = smallLibrary();
  const dir = newDir('budget');
  let clock = 0;
  const now = () => (clock += 30);
  const result = convert.convertBatch(db, { afterId: 0, limit: 25, dir, budgetMs: 50, now });
  assert.deepStrictEqual([result.rows, result.converted, result.done, result.afterId], [2, 2, false, 2]);
  const slow = convert.convertBatch(db, { afterId: 2, limit: 25, dir, budgetMs: 10, now });
  assert.deepStrictEqual([slow.rows, slow.afterId], [1, 3]);
  const short = convert.convertBatch(db, { afterId: 3, limit: 100, dir, budgetMs: 50, now });
  assert.deepStrictEqual([short.rows, short.done], [2, false], 'fewer rows than the limit, but the budget stopped it before the end');
});

test('models with an id of 0 or below are converted too', () => {
  const db = smallLibrary();
  db.prepare('INSERT INTO models (id, filePath, thumbnail) VALUES (0, ?, ?), (-5, ?, ?)').run('/z.stl', picture(900), '/n.stl', picture(901));
  const dir = newDir('ids');
  const result = convert.convertBatch(db, { limit: 100, dir });
  assert.deepStrictEqual([result.rows, result.converted, result.done], [62, 62, true]);
  assert.ok(db.prepare('SELECT thumbnail FROM models WHERE id <= 0').pluck().all().every(files.isRef));
});

test('beforeCommit runs when the files are written and the rows are not committed yet', () => {
  const file = path.join(newDir('commit'), 'library.db');
  const db = new Database(file);
  db.exec(SCHEMA);
  db.prepare('INSERT INTO models (filePath, thumbnail) VALUES (?, ?), (?, ?)').run('/a.stl', picture(1), '/b.stl', picture(2));
  const reader = new Database(file, { readonly: true });
  const dir = newDir('commit-files');
  const seen = [];
  convert.convertBatch(db, {
    afterId: 0,
    limit: 10,
    dir,
    durable: false,
    beforeCommit: () => seen.push([listFiles(dir).length, reader.prepare('SELECT thumbnail FROM models ORDER BY id').pluck().all()])
  });
  assert.deepStrictEqual(seen, [[2, [picture(1), picture(2)]]], 'both files written, the rows not yet changed for anyone else');
  assert.ok(reader.prepare('SELECT thumbnail FROM models').pluck().all().every(files.isRef));
  reader.close();
  db.close();
});

test('folder covers are converted the same way', () => {
  const db = new Database(':memory:');
  db.exec(SCHEMA);
  db.prepare("INSERT INTO model_folders VALUES ('/a', NULL, ?, 'x'), ('/b', NULL, NULL, 'x'), ('/c', NULL, '3d.png', 'x')").run(picture(5));
  const dir = newDir('covers');
  const result = convert.convertBatch(db, { table: 'model_folders', afterId: 0, limit: 10, dir });
  assert.deepStrictEqual([result.rows, result.converted, result.done], [3, 1, true]);
  const covers = db.prepare('SELECT cover_thumbnail AS c FROM model_folders ORDER BY rowid').pluck().all();
  assert.ok(files.isRef(covers[0]));
  assert.deepStrictEqual([files.expand(covers[0], { dir }), covers[1], covers[2]], [picture(5), null, '3d.png']);
});

// ---- the tool, as its own process ----

test('the tool loads nothing of the app, and a wrong command line is refused', () => {
  const probe = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(CLI)}); console.log(JSON.stringify(Object.keys(require.cache)))`], {
    encoding: 'utf8'
  });
  assert.strictEqual(probe.status, 0, probe.stderr);
  const loaded = JSON.parse(probe.stdout).map((file) => path.relative(path.join(__dirname, '..'), file));
  assert.deepStrictEqual(
    loaded.filter((file) => file.startsWith('src')).sort(),
    [
      'src/core/database.js',
      'src/core/settings.js',
      'src/core/thumbnail-files.js',
      'src/server/thumbnail-files-cli.js',
      'src/server/thumbnail-files-convert.js'
    ],
    'no runtime (it takes over SIGINT and SIGTERM), no database setup'
  );
  assert.strictEqual(cli().status, 2);
  assert.strictEqual(cli('dance').status, 2);
  assert.strictEqual(cli('move', '--db').status, 2);
  assert.strictEqual(cli('move', '--db', 'x.db').status, 2, '--photos is required');
  assert.strictEqual(cli('extract', '--db', 'x.db', '--photos', 'p', '--batch', '3').status, 2, 'not an option of extract');
});

test('extract only reads the database (a WAL one too) and writes every picture once', () => {
  const { dir, original, photos } = setUp();
  const digest = fileSha(original);
  const some = cli('extract', '--db', original, '--photos', photos, '--limit', '5');
  assert.strictEqual(some.status, 0, some.stderr);
  assert.strictEqual(some.report.rows, 5);
  assert.ok(some.report.files > 0 && some.report.files < 40, `only the first models: ${some.report.files}`);
  const all = cli('extract', '--db', original, '--photos', photos);
  assert.strictEqual(all.status, 0, all.stderr);
  const expected = picturesOf(original);
  assert.deepStrictEqual(listFiles(photos), [...expected].sort());
  assert.strictEqual(all.report.files, expected.size - some.report.files, 'the files already there are not counted again');
  assert.strictEqual(all.report.kept, 1, 'the picture that stays in the database');
  assert.strictEqual(fileSha(original), digest, 'the database is not written');
  assert.deepStrictEqual(sideFiles(original), []);
  for (const name of expected) assert.strictEqual(fileSha(files.fileOf(name, photos)), name.slice(0, 64));

  const wal = copy(original, path.join(dir, 'wal.db'));
  const db = new Database(wal);
  db.pragma('journal_mode = WAL');
  db.close();
  const walDigest = fileSha(wal);
  const again = cli('extract', '--db', wal, '--photos', photos);
  assert.strictEqual(again.status, 0, again.stderr);
  assert.strictEqual(again.report.files, 0);
  assert.strictEqual(fileSha(wal), walDigest);
  assert.deepStrictEqual(sideFiles(wal), ['-wal', '-shm'], 'SQLite leaves them after a reader; the tool does not remove them');
  // The original as --before is only read too: a connection that may write would checkpoint and remove them on close.
  fs.rmSync(`${wal}-wal`);
  fs.rmSync(`${wal}-shm`);
  assert.strictEqual(cli('verify', '--before', wal, '--after', original, '--photos', photos).status, 0);
  assert.deepStrictEqual([fileSha(wal), sideFiles(wal), fs.statSync(`${wal}-wal`).size], [walDigest, ['-wal', '-shm'], 0]);
  assert.strictEqual(fs.statSync(`${wal}-wal`).size, 0);
  assert.match(
    cli('move', '--db', wal, '--photos', photos).report.error,
    /-wal is next to the database/,
    'until whoever knows the app is stopped removes them'
  );
});

test("the reading commands leave another connection's -wal and -shm alone, and what it writes is kept", () => {
  const { dir, original, photos } = setUp({ models: 20 });
  // A -wal with writes in it, left by a writer that stopped without a checkpoint.
  const left = copy(original, path.join(dir, 'left.db'));
  const writer = spawnSync(
    process.execPath,
    [
      '-e',
      `const D = require('better-sqlite3'); const d = new D(${JSON.stringify(left)}); d.pragma('journal_mode = WAL'); d.pragma('wal_autocheckpoint = 0');
       d.prepare("INSERT INTO settings VALUES ('written', 'before')").run(); process.kill(process.pid, 'SIGKILL');`
    ],
    { cwd: path.join(__dirname, '..') }
  );
  assert.strictEqual(writer.signal, 'SIGKILL');
  const walSize = fs.statSync(`${left}-wal`).size;
  assert.ok(walSize > 0);
  for (const args of [
    ['extract', '--db', left],
    ['verify', '--after', left]
  ])
    assert.strictEqual(cli(...args, '--photos', photos).status, 0);
  assert.deepStrictEqual([sideFiles(left), fs.statSync(`${left}-wal`).size], [['-wal', '-shm'], walSize], 'the -wal with writes in it is where it was');

  // An app that has the database open: its files stay, and what it writes after the tool is gone is kept.
  const live = copy(original, path.join(dir, 'live.db'));
  const app = new Database(live);
  app.pragma('journal_mode = WAL');
  app.prepare("INSERT INTO settings VALUES ('app', 'one')").run();
  for (const args of [
    ['extract', '--db', live],
    ['verify', '--after', live]
  ])
    assert.strictEqual(cli(...args, '--photos', photos).status, 0);
  assert.deepStrictEqual(sideFiles(live), ['-wal', '-shm']);
  app.prepare("INSERT INTO settings VALUES ('app', 'two') ON CONFLICT(key) DO UPDATE SET value = 'two'").run();
  const other = new Database(live);
  other.prepare("INSERT INTO settings VALUES ('other', 'yes')").run();
  other.close();
  assert.deepStrictEqual(app.prepare("SELECT key, value FROM settings WHERE key IN ('app', 'other') ORDER BY key").all(), [
    { key: 'app', value: 'two' },
    { key: 'other', value: 'yes' }
  ]);
  app.close();
  assert.deepStrictEqual(
    rows(live, "SELECT key FROM settings WHERE key IN ('app', 'other') ORDER BY key").map((row) => row.key),
    ['app', 'other']
  );
});

test('a move stopped with pages already written leaves a hot journal: reading commands refuse it, move rolls it back', () => {
  const { dir, original, photos } = setUp({ models: 60 });
  const work = copy(original, path.join(dir, 'hot.db'));
  // Changes past the cache reach the file before COMMIT; the process then dies.
  spawnSync(
    process.execPath,
    [
      '-e',
      `const D = require('better-sqlite3'); const d = new D(${JSON.stringify(work)}); d.pragma('cache_size = 2'); d.exec('BEGIN');
       d.exec("UPDATE models SET thumbnail = 'thumbfile:x', fileName = fileName || '-changed'"); process.kill(process.pid, 'SIGKILL');`
    ],
    { cwd: path.join(__dirname, '..') }
  );
  const header = Buffer.alloc(8);
  const fd = fs.openSync(`${work}-journal`, 'r');
  fs.readSync(fd, header, 0, 8, 0);
  fs.closeSync(fd);
  assert.strictEqual(header.toString('hex'), 'd9d505f920a163d7', 'a hot journal');
  const out = path.join(dir, 'new.db');
  for (const args of [
    ['compact', '--db', work, '--out', out],
    ['verify', '--after', work, '--photos', photos],
    ['extract', '--db', work, '--photos', photos]
  ]) {
    const refused = cli(...args);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.report.error, /-journal is next to the database/);
  }
  assert.deepStrictEqual([fs.existsSync(out), fs.existsSync(`${out}.partial`), listFiles(photos)], [false, false, []]);
  const moved = cli('move', '--db', work, '--photos', photos);
  assert.strictEqual(moved.status, 0, moved.stderr);
  assert.deepStrictEqual(sideFiles(work), []);
  assert.strictEqual(cli('verify', '--before', original, '--after', work, '--photos', photos).status, 0);
});

test('text that does not come back the same (not valid UTF-8) stops nothing: the row is left and the move fails', () => {
  const { dir, original, photos } = setUp({ models: 10 });
  const work = copy(original, path.join(dir, 'utf8.db'));
  const db = new Database(work);
  db.prepare("UPDATE models SET thumbnail = CAST(CAST(? AS BLOB) || x'3a3aff3364' AS TEXT) WHERE id = 3").run(picture(777));
  const raw = db.prepare('SELECT CAST(thumbnail AS BLOB) FROM models WHERE id = 3').pluck().get();
  db.close();
  const moved = cli('move', '--db', work, '--photos', photos, '--pause-ms', '0');
  assert.strictEqual(moved.status, 1, 'it ends, and fails');
  assert.deepStrictEqual([moved.report.stuck, moved.report.converted], [[3], 8 + 11], 'model 9 has no pictures');
  assert.deepStrictEqual(rows(work, 'SELECT CAST(thumbnail AS BLOB) AS b FROM models WHERE id = 3')[0].b, raw, 'the row is as it was');
});

test('the brake waits once for every full --pause-every-mb read, however the reads come', () => {
  const { brakeFrom } = require(CLI);
  const waits = [];
  const brake = brakeFrom({ 'pause-every-mb': '1', 'pause-ms': '10' }, (ms) => waits.push(ms));
  brake(7.5 * 1024 * 1024); // one large row: 7 pauses at once
  brake(0.4 * 1024 * 1024);
  brake(0.2 * 1024 * 1024); // 8.1 MB in all: the 8th
  brake(100);
  assert.deepStrictEqual(waits, [70, 10]);
  const off = [];
  brakeFrom({ 'pause-ms': '0' }, (ms) => off.push(ms))(500 * 1024 * 1024);
  assert.deepStrictEqual(off, []);
  const defaults = [];
  const standard = brakeFrom({}, (ms) => defaults.push(ms));
  standard(49 * 1024 * 1024);
  standard(1024 * 1024);
  assert.deepStrictEqual(defaults, [50], '50 ms every 50 MB');
  const each = [];
  const everyCall = brakeFrom({ 'pause-every-mb': '0', 'pause-ms': '20' }, (ms) => each.push(ms));
  everyCall(10);
  everyCall(5 * 1024 * 1024);
  assert.deepStrictEqual(each, [20, 20], '--pause-every-mb 0: once a call, whatever its size');
});

test('the brake is used by extract and move', () => {
  const { dir, original, photos } = setUp({ models: 10 });
  const slow = cli('extract', '--db', original, '--photos', photos, '--pause-every-mb', '1', '--pause-ms', '100');
  assert.strictEqual(slow.status, 0, slow.stderr);
  assert.ok(slow.report.ms >= 1400, `two pictures of 5 MB (7 MB of text each) make 14 pauses: ${slow.report.ms} ms`);
  const work = copy(original, path.join(dir, 'work.db'));
  const moved = cli('move', '--db', work, '--photos', photos, '--batch', '1', '--pause-every-mb', '1', '--pause-ms', '100');
  assert.strictEqual(moved.status, 0, moved.stderr);
  assert.ok(moved.report.ms >= 1400, `${moved.report.ms} ms`);
});

test('a move holds the database to itself between its batches', async () => {
  const { dir, original, photos } = setUp({ models: 30 });
  const work = copy(original, path.join(dir, 'held.db'));
  const child = spawn(process.execPath, [CLI, 'move', '--db', work, '--photos', photos, '--batch', '1', '--pause-every-mb', '0', '--pause-ms', '300'], {
    stdio: 'ignore'
  });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    while (listFiles(photos).length < 4) await new Promise((resolve) => setTimeout(resolve, 20));
    const answers = [];
    for (let i = 0; i < 5; i++) {
      const reader = new Database(work, { readonly: true, timeout: 0 });
      try {
        reader.prepare('SELECT COUNT(*) FROM models').get();
        answers.push('read');
      } catch (error) {
        answers.push(error.code);
      } finally {
        reader.close();
      }
      await new Promise((resolve) => setTimeout(resolve, 70));
    }
    assert.deepStrictEqual(answers, Array(5).fill('SQLITE_BUSY'), 'nobody reads a half-moved library, not even in the pauses');
  } finally {
    child.kill('SIGKILL');
    await exited;
  }
});

test('move, compact and verify: the new database holds references and gives back every picture', () => {
  const { dir, original, photos } = setUp();
  const digest = fileSha(original);
  assert.strictEqual(cli('extract', '--db', original, '--photos', photos).status, 0);
  const work = copy(original, path.join(dir, 'work.db'));
  const moved = cli('move', '--db', work, '--photos', photos, '--batch', '50');
  assert.strictEqual(moved.status, 0, moved.stderr);
  assert.strictEqual(moved.report.files, 0, 'extract wrote them all already');
  assert.strictEqual(moved.report.converted, 199 + 11, 'every model with a picture and every cover');
  assert.strictEqual(moved.report.kept, 1);
  assert.deepStrictEqual(sideFiles(work), []);
  const grid = 'SELECT * FROM grid_thumbnails ORDER BY model_id';
  assert.deepStrictEqual(rows(work, grid), rows(original, grid), 'grid copies kept');
  const out = path.join(dir, 'new.db');
  const compacted = cli('compact', '--db', work, '--out', out);
  assert.strictEqual(compacted.status, 0, compacted.stderr);
  assert.ok(fs.statSync(out).size < fs.statSync(original).size / 10, 'the pictures left the database');
  assert.ok(!fs.existsSync(`${out}.partial`));
  const verified = cli('verify', '--before', original, '--after', out, '--photos', photos);
  assert.strictEqual(verified.status, 0, JSON.stringify(verified.report));
  assert.deepStrictEqual(verified.report.differences, []);
  assert.strictEqual(verified.report.files.files, picturesOf(original).size);
  assert.strictEqual(fileSha(original), digest, 'the original is only read');
  assert.deepStrictEqual([...sideFiles(original), ...sideFiles(out)], []);
  assert.strictEqual(cli('compact', '--db', work, '--out', out).status, 1, 'never over an existing file');
});

test('move without extract writes the files itself; inline brings every picture back', () => {
  const { dir, original, photos } = setUp();
  const work = copy(original, path.join(dir, 'work.db'));
  const moved = cli('move', '--db', work, '--photos', photos);
  assert.strictEqual(moved.status, 0, moved.stderr);
  assert.strictEqual(moved.report.files, picturesOf(original).size);
  const back = copy(work, path.join(dir, 'back.db'));
  const inlined = cli('inline', '--db', back, '--photos', photos);
  assert.strictEqual(inlined.status, 0, inlined.stderr);
  assert.strictEqual(inlined.report.references, 0);
  const pictures = 'SELECT id, thumbnail FROM models ORDER BY id';
  assert.deepStrictEqual(rows(back, pictures), rows(original, pictures), 'the same text, byte for byte');
  assert.strictEqual(cli('verify', '--before', original, '--after', back, '--photos', photos).status, 0);

  // A missing file stops inline: it would drop the picture from the list.
  const gone = copy(work, path.join(dir, 'gone.db'));
  const name = files.namesIn(rows(work, 'SELECT thumbnail FROM models WHERE id = 3')[0].thumbnail)[0];
  fs.renameSync(files.fileOf(name, photos), path.join(dir, 'aside'));
  const stopped = cli('inline', '--db', gone, '--photos', photos);
  assert.strictEqual(stopped.status, 1);
  assert.match(stopped.report.error, /missing/);
  assert.strictEqual(
    rows(gone, 'SELECT thumbnail FROM models WHERE id = 3')[0].thumbnail,
    rows(work, 'SELECT thumbnail FROM models WHERE id = 3')[0].thumbnail
  );
});

test('verify finds a changed picture file (and names the model), a deleted model and an index more', () => {
  const { dir, original, photos } = setUp({ models: 40 });
  const work = copy(original, path.join(dir, 'work.db'));
  assert.strictEqual(cli('move', '--db', work, '--photos', photos).status, 0);
  const name = files.namesIn(rows(work, 'SELECT thumbnail FROM models WHERE id = 12')[0].thumbnail)[0];
  const file = files.fileOf(name, photos);
  const bytes = fs.readFileSync(file);
  const broken = Buffer.from(bytes);
  broken[broken.length - 1] ^= 1;
  fs.writeFileSync(file, broken);
  const bad = cli('verify', '--before', original, '--after', work, '--photos', photos);
  assert.strictEqual(bad.status, 1);
  assert.deepStrictEqual(bad.report.differences, [
    { check: 'rows', table: 'models', row: 12, id: 12, column: 'thumbnail' },
    { check: 'files', files: picturesOf(original).size, bad: 1, missing: 0 }
  ]);
  const alone = cli('verify', '--after', work, '--photos', photos);
  assert.strictEqual(alone.status, 1, 'without --before: only the files');
  assert.deepStrictEqual(alone.report.differences, [{ check: 'files', files: picturesOf(original).size, bad: 1, missing: 0 }]);
  fs.writeFileSync(file, bytes);
  assert.strictEqual(cli('verify', '--after', work, '--photos', photos).status, 0);
  fs.rmSync(file);
  assert.deepStrictEqual(cli('verify', '--after', work, '--photos', photos).report.differences, [
    { check: 'files', files: picturesOf(original).size, bad: 0, missing: 1 }
  ]);
  fs.writeFileSync(file, bytes);

  const deleted = copy(work, path.join(dir, 'deleted.db'));
  const db = new Database(deleted);
  db.prepare('DELETE FROM models WHERE id = 20').run();
  db.close();
  const missing = cli('verify', '--before', original, '--after', deleted, '--photos', photos);
  assert.strictEqual(missing.status, 1);
  assert.deepStrictEqual(missing.report.differences[0], { check: 'rows', table: 'models', row: 20, id: 20, column: 'id' });

  const last = copy(work, path.join(dir, 'last.db'));
  const db3 = new Database(last);
  db3.prepare('DELETE FROM models WHERE id = 40').run();
  db3.close();
  assert.deepStrictEqual(cli('verify', '--before', original, '--after', last, '--photos', photos).report.differences, [
    { check: 'rows', table: 'models', row: 40, id: 40, column: 'missing' }
  ]);

  const versioned = copy(work, path.join(dir, 'versioned.db'));
  const db4 = new Database(versioned);
  db4.pragma('user_version = 8');
  db4.close();
  assert.deepStrictEqual(cli('verify', '--before', original, '--after', versioned, '--photos', photos).report.differences, [{ check: 'user_version' }]);

  const indexed = copy(work, path.join(dir, 'indexed.db'));
  const db2 = new Database(indexed);
  db2.exec('CREATE INDEX extra ON models (fileName)');
  db2.close();
  const schema = cli('verify', '--before', original, '--after', indexed, '--photos', photos);
  assert.strictEqual(schema.status, 1);
  assert.deepStrictEqual(schema.report.differences, [{ check: 'schema', name: 'extra' }]);
});

test('verify sees every kind of difference: covers, rows, the schema, BLOBs, WITHOUT ROWID tables, a damaged index', () => {
  const { dir, original, photos } = setUp();
  const work = copy(original, path.join(dir, 'work.db'));
  assert.strictEqual(cli('move', '--db', work, '--photos', photos).status, 0);
  assert.strictEqual(cli('verify', '--before', original, '--after', work, '--photos', photos).status, 0);
  const differences = (name, sql) => {
    const file = copy(work, path.join(dir, `${name}.db`));
    const db = new Database(file);
    db.exec(sql);
    db.close();
    const result = cli('verify', '--before', original, '--after', file, '--photos', photos);
    assert.strictEqual(result.status, 1, name);
    return result.report.differences;
  };
  const cover = { check: 'rows', table: 'model_folders', row: 1, column: 'cover_thumbnail' };
  assert.deepStrictEqual(
    differences(
      'cover',
      "UPDATE model_folders SET cover_thumbnail = (SELECT cover_thumbnail FROM model_folders WHERE path = '/library/folder-2') WHERE path = '/library/folder-1'"
    ),
    [cover]
  );
  assert.deepStrictEqual(differences('no-cover', "UPDATE model_folders SET cover_thumbnail = NULL WHERE path = '/library/folder-1'"), [cover]);
  assert.deepStrictEqual(differences('folder', "DELETE FROM model_folders WHERE path = '/library/folder-2'"), [
    { check: 'rows', table: 'model_folders', row: 2, column: 'path' }
  ]);
  assert.deepStrictEqual(differences('extra', "INSERT INTO models (filePath) VALUES ('/library/extra.stl')"), [
    { check: 'rows', table: 'models', row: 201, column: 'added' },
    { check: 'rows', table: 'sqlite_sequence', row: 2, column: 'seq' }
  ]);
  assert.deepStrictEqual(differences('dropped', 'DROP TRIGGER grid_thumbnails_removed'), [{ check: 'schema', name: 'grid_thumbnails_removed' }]);
  assert.deepStrictEqual(
    differences(
      'trigger',
      'DROP TRIGGER grid_thumbnails_removed; CREATE TRIGGER grid_thumbnails_removed AFTER DELETE ON models BEGIN DELETE FROM grid_thumbnails WHERE model_id = OLD.id + 1; END;'
    ),
    [{ check: 'schema', name: 'grid_thumbnails_removed' }]
  );
  assert.deepStrictEqual(differences('blob', "UPDATE model_files SET digest = x'140001' WHERE id = 2"), [
    { check: 'rows', table: 'model_files', row: 2, id: 2, column: 'digest' }
  ]);
  assert.deepStrictEqual(differences('without-rowid', 'UPDATE model_tags SET tag_id = 3 WHERE model_id = 4'), [
    { check: 'rows', table: 'model_tags', row: 1, column: 'tag_id' }
  ]);

  // A key changed inside a page of an index: the rows read the same, only integrity_check sees it.
  const damaged = copy(work, path.join(dir, 'damaged.db'));
  const db = new Database(damaged, { readonly: true });
  const page = db.prepare("SELECT pageno FROM dbstat WHERE name = 'sqlite_autoindex_tags_1' AND pagetype = 'leaf'").pluck().get();
  const size = db.pragma('page_size', { simple: true });
  db.close();
  const bytes = fs.readFileSync(damaged);
  const at = bytes.indexOf(Buffer.from('benchy'), (page - 1) * size);
  assert.ok(at >= (page - 1) * size && at < page * size, 'the key is in that page');
  bytes.write('zzz', at);
  fs.writeFileSync(damaged, bytes);
  assert.deepStrictEqual(cli('verify', '--before', original, '--after', damaged, '--photos', photos).report.differences, [{ check: 'integrity' }]);
  assert.deepStrictEqual(cli('verify', '--after', damaged, '--photos', photos).report.differences, [{ check: 'integrity' }]);

  const ignored = cli('verify', '--before', original, '--after', work, '--photos', photos, '--allow', 'models');
  assert.strictEqual(ignored.status, 0);
  assert.deepStrictEqual([ignored.report.warnings, ignored.report.allowed], [['--allow models is not used: models is always compared row by row'], []]);
  const stillCompared = cli('verify', '--before', original, '--after', path.join(dir, 'extra.db'), '--photos', photos, '--allow', 'models');
  assert.deepStrictEqual(stillCompared.report.differences[0], { check: 'rows', table: 'models', row: 201, column: 'added' });
});

test("move refuses the app's own database, one with -wal next to it and one another process holds, and changes nothing", () => {
  const { dir, original, photos } = setUp({ models: 20 });
  const live = copy(original, path.join(newDir('app'), 'justtprint.db'));
  const digest = fileSha(original);
  const named = cli('move', '--db', live, '--photos', photos);
  assert.strictEqual(named.status, 1);
  assert.match(named.report.error, /copy/);
  assert.strictEqual(cli('inline', '--db', live, '--photos', photos).status, 1);
  assert.strictEqual(fileSha(live), digest);

  const work = copy(original, path.join(dir, 'work.db'));
  for (const ext of ['-wal', '-shm']) {
    fs.writeFileSync(work + ext, '');
    const refused = cli('move', '--db', work, '--photos', photos);
    assert.strictEqual(refused.status, 1);
    assert.match(refused.report.error, new RegExp(ext));
    assert.strictEqual(cli('compact', '--db', work, '--out', path.join(dir, 'x.db')).status, 1);
    fs.rmSync(work + ext);
  }
  const holder = new Database(work);
  holder.exec('BEGIN IMMEDIATE');
  const held = cli('move', '--db', work, '--photos', photos);
  holder.exec('ROLLBACK');
  holder.close();
  assert.strictEqual(held.status, 1);
  assert.match(held.report.error, /another process/);
  assert.ok(held.report.ms < 3000, `refused at once, not after waiting for the lock: ${held.report.ms} ms`);
  assert.strictEqual(fileSha(work), digest);
  assert.deepStrictEqual(listFiles(photos), [], 'no picture written either');
});

test('a move killed in the middle leaves a rollback journal (not a WAL), and run again it ends the same', async () => {
  const { dir, original, photos } = setUp();
  const whole = copy(original, path.join(dir, 'whole.db'));
  assert.strictEqual(cli('move', '--db', whole, '--photos', newDir('whole')).status, 0);
  const pictures = 'SELECT id, thumbnail FROM models ORDER BY id';

  let work = null;
  for (let attempt = 1; attempt <= 5 && !work; attempt++) {
    const candidate = copy(original, path.join(dir, `killed-${attempt}.db`));
    // WAL as the app leaves it: the tool turns it into a rollback journal first.
    const db = new Database(candidate);
    db.pragma('journal_mode = WAL');
    db.close();
    const child = spawn(process.execPath, [CLI, 'move', '--db', candidate, '--photos', photos, '--batch', '20', '--pause-ms', '0'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => child.on('exit', resolve));
    let caught = false;
    const watch = () => {
      if (child.exitCode !== null) return;
      if (fs.existsSync(`${candidate}-journal`)) {
        caught = child.kill('SIGKILL');
        return;
      }
      setImmediate(watch);
    };
    watch();
    await exited;
    if (caught && fs.existsSync(`${candidate}-journal`)) work = candidate;
  }
  assert.ok(work, 'the move was caught in the middle of a batch');
  assert.ok(!fs.existsSync(`${work}-wal`), 'a rollback journal, not a WAL');
  const again = cli('move', '--db', work, '--photos', photos);
  assert.strictEqual(again.status, 0, again.stderr);
  assert.deepStrictEqual(sideFiles(work), []);
  assert.deepStrictEqual(rows(work, pictures), rows(whole, pictures), 'the same references as a move that was never stopped');
  assert.strictEqual(cli('verify', '--before', original, '--after', work, '--photos', photos).status, 0);
});

test("verify of a library with the app's triggers: what they change is allowed only when listed", () => {
  const { dir, original, photos } = setUp({ withApp: true });
  assert.strictEqual(rows(original, 'SELECT COUNT(*) AS n FROM oversized_thumbnails')[0].n, 2, 'the two 5 MB galleries');
  const work = copy(original, path.join(dir, 'work.db'));
  assert.strictEqual(cli('move', '--db', work, '--photos', photos).status, 0);
  const out = path.join(dir, 'new.db');
  assert.strictEqual(cli('compact', '--db', work, '--out', out).status, 0);
  const strict = cli('verify', '--before', original, '--after', out, '--photos', photos);
  assert.strictEqual(strict.status, 1);
  assert.deepStrictEqual(
    strict.report.differences.map((difference) => difference.table),
    ['oversized_thumbnails', 'settings']
  );
  const allowed = cli(
    'verify',
    '--before',
    original,
    '--after',
    out,
    '--photos',
    photos,
    '--allow',
    'settings:cacheGeneration',
    '--allow',
    'oversized_thumbnails'
  );
  assert.strictEqual(allowed.status, 0, JSON.stringify(allowed.report));
  assert.deepStrictEqual(allowed.report.allowed, [
    { allow: 'oversized_thumbnails', rowsBefore: 2, rowsAfter: 0 },
    { allow: 'settings:cacheGeneration', changed: true }
  ]);
  const onlyOne = cli('verify', '--before', original, '--after', out, '--photos', photos, '--allow', 'settings:cacheGeneration');
  assert.strictEqual(onlyOne.status, 1);
  assert.deepStrictEqual(
    onlyOne.report.differences.map((difference) => difference.table),
    ['oversized_thumbnails']
  );
  assert.deepStrictEqual(rows(out, "SELECT value FROM settings WHERE key = 'theme'"), [{ value: 'dark' }]);
  // Allowing one key leaves the other rows of the table compared.
  const db = new Database(out);
  db.prepare("UPDATE settings SET value = 'light' WHERE key = 'theme'").run();
  db.close();
  const other = cli(
    'verify',
    '--before',
    original,
    '--after',
    out,
    '--photos',
    photos,
    '--allow',
    'settings:cacheGeneration',
    '--allow',
    'oversized_thumbnails'
  );
  assert.deepStrictEqual(other.report.differences, [{ check: 'rows', table: 'settings', row: 1, column: 'value' }]);
});

(async () => {
  try {
    for (const [name, fn] of tests) {
      try {
        await fn();
        console.log(`ok ${name}`);
      } catch (err) {
        console.error(`FAIL ${name}:`, err.stack || err.message);
        process.exitCode = 1;
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
