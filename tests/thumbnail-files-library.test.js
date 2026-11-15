#!/usr/bin/env node
'use strict';

// The library reads and writes model pictures through src/core/thumbnail-files.js: with the setting
// off everything is as it was; with it on the pictures are files and every reader gets the same text.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-thumbnail-files-library-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
const database = require('../src/core/database');
const runtime = require('../src/server/runtime');
const files = require('../src/core/thumbnail-files');
const { readThumbnailColumn, getThumbnailImagePayload, parseThumbnails } = require('../src/core/thumbnails');
const { saveThumbnail } = require('../src/core/thumbnail-store');
const { getModelByFilePath } = require('../src/core/models');
const grid = require('../src/server/grid-thumbnails');
const mf = require('../src/server/model-folders');
const tidy = require('../src/server/tidy-model-folders');
require('../src/server/ipc/thumbnails');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const dataUrl = (type, bytes) => `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const GIF = dataUrl('image/gif', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1'));
const WEBP = dataUrl('image/webp', Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBP')]));
const JPEG = dataUrl('image/jpeg', [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0xff, 0xd9]);
/** A PNG of `bytes` bytes (its first bytes are what makes it one). */
const bigPng = (bytes, fill = 1) => {
  const buffer = Buffer.alloc(bytes, fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer);
  return dataUrl('image/png', buffer);
};
const call = (channel, ...args) => runtime.ipcMain._handlers.get(channel)({}, ...args);

// The columns the library reads (getModelByFilePath), like the app's models table.
database.db = new Database(process.env.JUSTTPRINT_DB_PATH);
database.db.exec(`
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, source TEXT, notes TEXT,
    printed INTEGER, print_status TEXT, print_count INTEGER, last_printed_at TEXT, parentModel TEXT, title TEXT, hash TEXT, size INTEGER,
    license TEXT, modifiedDate TEXT, dateAdded TEXT, isNew INTEGER, rating INTEGER, favorite INTEGER, bundleKey TEXT, bundleLabel TEXT,
    bundleKind TEXT, description TEXT, thumbnail TEXT);
`);
const lib = path.join(tmp, 'lib');
let modelCount = 0;
/** A model file in the library with these thumbnails stored as they are. */
const addModel = (thumbnail = null, folder = lib) => {
  const filePath = path.join(folder, `model-${++modelCount}.stl`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(filePath, 'solid x');
  database.db.prepare('INSERT INTO models (filePath, fileName, thumbnail) VALUES (?, ?, ?)').run(filePath, path.basename(filePath), thumbnail);
  return filePath;
};
const raw = (filePath) => database.db.prepare('SELECT thumbnail FROM models WHERE filePath = ?').get(filePath).thumbnail;
const setStored = (filePath, value) => database.db.prepare('UPDATE models SET thumbnail = ? WHERE filePath = ?').run(value, filePath);
const setting = (value) =>
  value === null
    ? database.db.prepare("DELETE FROM settings WHERE key = 'thumbnailFiles'").run()
    : database.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('thumbnailFiles', ?)").run(value);
const picturesDir = path.join(tmp, 'photos', 'model');
const changes = () => database.db.prepare('SELECT total_changes() AS n').get().n;

/** Capture console output of one kind for the length of fn. */
async function quiet(kind, fn) {
  const seen = [];
  const before = console[kind];
  console[kind] = (...args) => seen.push(args.join(' '));
  try {
    await fn();
  } finally {
    console[kind] = before;
  }
  return seen;
}

/** Make one file unreadable (EACCES) for fs reads and checks during fn. */
async function denied(file, fn) {
  const saved = { readFileSync: fs.readFileSync, accessSync: fs.accessSync, statSync: fs.statSync };
  for (const name of Object.keys(saved)) {
    fs[name] = (target, ...rest) => {
      if (target === file) throw Object.assign(new Error(`EACCES: permission denied, open '${target}'`), { code: 'EACCES' });
      return saved[name](target, ...rest);
    };
  }
  try {
    await fn();
  } finally {
    Object.assign(fs, saved);
  }
}

test('with the setting off, thumbnails are stored and read exactly as before, and no file is made', async () => {
  setting(null);
  const value = `${PNG}::3d.png::${GIF}`;
  const filePath = addModel('');
  await saveThumbnail(filePath, value);
  assert.strictEqual(raw(filePath), value);
  assert.strictEqual(readThumbnailColumn(filePath), value);
  await saveThumbnail(filePath, 'thumbfile:../../etc/passwd.png');
  assert.strictEqual(readThumbnailColumn(filePath), 'thumbfile:../../etc/passwd.png', 'text that only looks like a reference is text');
  setting('0');
  await saveThumbnail(filePath, value);
  assert.strictEqual(raw(filePath), value);
  assert.strictEqual(fs.existsSync(picturesDir), false);
});

test('with the setting on, pictures are files and every reader gets the same text', async () => {
  setting('1');
  const value = `${PNG}::3d.png::${WEBP}`;
  const filePath = addModel('');
  await saveThumbnail(filePath, value);
  assert.strictEqual(raw(filePath), `${files.refOf(PNG)}::3d.png::${files.refOf(WEBP)}`);
  assert.strictEqual(readThumbnailColumn(filePath), value);
  assert.deepStrictEqual(await call('get-all-thumbnails', filePath), parseThumbnails(value));
  assert.strictEqual(await call('getThumbnail', filePath), PNG);
  assert.strictEqual(getModelByFilePath(filePath, { includeThumbnail: true }).thumbnail, value);
  assert.deepStrictEqual(getThumbnailImagePayload(readThumbnailColumn(filePath)), getThumbnailImagePayload(value));
  // Pictures still in the database (from before) are read as they are, mixed or not.
  const mixed = addModel(`${files.refOf(PNG)}::${GIF}::3d.png`);
  assert.strictEqual(readThumbnailColumn(mixed), `${PNG}::${GIF}::3d.png`);
});

test('a list kept in files is loaded up to 64M characters; one in the database still up to 8M', () => {
  setting('1');
  const nine = bigPng(6_750_000);
  assert.ok(nine.length > 9_000_000);
  const ref = files.toFile(nine);
  const filePath = addModel(`${ref}::${files.toFile(PNG)}`);
  assert.strictEqual(readThumbnailColumn(filePath), `${nine}::${PNG}`, 'over 8M expanded: loaded');
  setStored(filePath, Array(8).fill(ref).join('::'));
  assert.strictEqual(readThumbnailColumn(filePath), null, 'over 64M expanded: not loaded');
  setStored(filePath, nine);
  assert.strictEqual(readThumbnailColumn(filePath), null, 'in the database: the 8M guard as before');
});

test('a missing file drops out; another error fails the read; edits keep what could not be read', async () => {
  setting('1');
  const filePath = addModel('');
  await saveThumbnail(filePath, `${PNG}::${GIF}::${WEBP}`);
  const [pngRef, gifRef, webpRef] = raw(filePath).split('::');
  fs.unlinkSync(files.fileOf(files.namesIn(gifRef)[0]));
  const warned = await quiet('warn', () => {
    assert.strictEqual(readThumbnailColumn(filePath), `${PNG}::${WEBP}`);
    assert.strictEqual(readThumbnailColumn(filePath), `${PNG}::${WEBP}`);
  });
  assert.strictEqual(warned.filter((line) => line.includes('[Thumbnail files] missing')).length, 1);

  // Add, make default, delete (index 1 of what the screen shows): the missing one stays, at the end.
  await call('add-thumbnail', filePath, JPEG);
  assert.strictEqual(raw(filePath), `${files.refOf(JPEG)}::${pngRef}::${webpRef}::${gifRef}`);
  await call('set-default-thumbnail', filePath, 2);
  assert.strictEqual(raw(filePath), `${webpRef}::${files.refOf(JPEG)}::${pngRef}::${gifRef}`);
  await call('delete-thumbnail', filePath, 1);
  assert.strictEqual(raw(filePath), `${webpRef}::${pngRef}::${gifRef}`);
  await call('add-multiple-thumbnails', filePath, [JPEG]);
  assert.strictEqual(raw(filePath), `${webpRef}::${pngRef}::${files.refOf(JPEG)}::${gifRef}`);

  // The last picture the screen shows cannot be deleted; with none to show nothing is written.
  const one = addModel(`${pngRef}::${gifRef}`);
  await assert.rejects(call('delete-thumbnail', one, 0), /at least one thumbnail/);
  assert.strictEqual(raw(one), `${pngRef}::${gifRef}`);
  const none = addModel(gifRef);
  assert.strictEqual(readThumbnailColumn(none), '');
  assert.strictEqual(await call('delete-thumbnail', none, 0), false);
  assert.strictEqual(await call('set-default-thumbnail', none, 0), false);
  assert.strictEqual(raw(none), gifRef);

  // A file that cannot be read (not missing): the read fails as a database read does, and an edit
  // made from that failed read is refused, so the readable pictures are not dropped.
  const before = raw(filePath);
  await denied(files.fileOf(files.namesIn(pngRef)[0]), async () => {
    const errors = await quiet('error', () => assert.strictEqual(readThumbnailColumn(filePath), null));
    assert.ok(
      errors.some((line) => /permission denied/.test(line)),
      errors.join('\n')
    );
    await quiet('error', () => assert.rejects(call('add-thumbnail', filePath, GIF), /cannot be read/));
  });
  assert.strictEqual(raw(filePath), before);
});

test('folder covers are references too, and come back first after a job replaced the list', async () => {
  setting('1');
  const folder = mf.makeFolder(lib, 'Covered');
  const first = addModel('', folder);
  const second = addModel('', folder);
  await saveThumbnail(first, `${GIF}::${WEBP}`);
  fs.mkdirSync(path.join(folder, 'image'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'image', 'cover.png'), Buffer.from(PNG.slice(PNG.indexOf(',') + 1), 'base64'));
  await mf.setCover(folder, 'cover.png', { resize: async () => null });
  const coverRef = files.refOf(PNG);
  const coverRow = () => database.db.prepare('SELECT cover_thumbnail FROM model_folders WHERE path = ?').get(folder).cover_thumbnail;
  assert.strictEqual(coverRow(), coverRef);
  assert.strictEqual(raw(first), `${coverRef}::${files.refOf(GIF)}::${files.refOf(WEBP)}`);
  assert.strictEqual(raw(second), coverRef);
  const unchanged = changes();
  mf.reapplyCover(folder);
  mf.reapplyAllCovers();
  assert.strictEqual(changes(), unchanged, 'the cover already first: nothing written');

  // A thumbnail job saves a whole new list without the cover (the same length in references).
  await saveThumbnail(first, `${JPEG}::${GIF}::${WEBP}`);
  mf.reapplyAllCovers();
  assert.strictEqual(raw(first), `${coverRef}::${files.refOf(JPEG)}::${files.refOf(GIF)}::${files.refOf(WEBP)}`);

  // A cover kept as a file always has its files looked at, even with the setting off.
  setting('0');
  setStored(second, 'x'.repeat(coverRef.length));
  mf.reapplyAllCovers();
  assert.strictEqual(raw(second), `${coverRef}::${'x'.repeat(coverRef.length)}`);
  setStored(second, 'z'.repeat(raw(second).length));
  mf.reapplyAllCovers();
  assert.ok(raw(second).startsWith(`${coverRef}::`), 'the same size again: still put first');
  setStored(second, coverRef);
  setting('1');

  assert.deepStrictEqual(mf.ownPictures(first, readThumbnailColumn(first)), [JPEG, GIF, WEBP]);
  const onlyCover = database.db
    .prepare(`SELECT filePath FROM models WHERE 0 ${mf.onlyCoverSql()}`)
    .all()
    .map((row) => row.filePath);
  assert.deepStrictEqual(onlyCover, [second]);

  // A cover still in the database with the same picture as a file in the list: not twice.
  database.db.prepare('UPDATE model_folders SET cover_thumbnail = ? WHERE path = ?').run(PNG, folder);
  setStored(first, `${files.refOf(GIF)}::${coverRef}`);
  mf.reapplyAllCovers();
  assert.strictEqual(raw(first), `${PNG}::${files.refOf(GIF)}`);
  // The list replaced again with one of the same size: still looked at, as it holds references.
  const sameLength = raw(first).length;
  setStored(first, `${files.refOf(GIF)}::${'q'.repeat(sameLength - files.refOf(GIF).length - 2)}`);
  mf.reapplyAllCovers();
  assert.ok(raw(first).startsWith(`${PNG}::`));
});

test('the grid finds a large first picture kept as a file without reading it, and copies it', async () => {
  setting('1');
  const large = bigPng(52_000, 2);
  assert.ok(large.length > 69_000 && large.length > grid.SMALL_ENOUGH_CHARS);
  const filePath = addModel(`${files.toFile(large)}::${files.toFile(PNG)}`);
  const small = addModel(files.toFile(GIF));
  const readFileSync = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = (...args) => (reads++, readFileSync(...args));
  let found;
  try {
    found = grid._internal.missing().map((row) => row.filePath);
  } finally {
    fs.readFileSync = readFileSync;
  }
  assert.strictEqual(reads, 0, 'no picture read');
  assert.ok(found.includes(filePath) && !found.includes(small), JSON.stringify(found));
  const resized = [];
  const result = await grid.run({ resize: async (image) => (resized.push(image), { dataUrl: PNG }) });
  assert.ok(result.made >= 1 && resized.includes(large), JSON.stringify(result));
  assert.strictEqual(grid.copyFor(filePath).dataUrl, PNG);
  const another = addModel(files.toFile(bigPng(52_000, 3)));
  assert.ok(grid._internal.missing().some((row) => row.filePath === another));
  setting('0');
  assert.ok(!grid._internal.missing().some((row) => row.filePath === another), 'setting off: references are not looked at');
});

test('Tidy writes the folder picture from a first picture kept as a file', async () => {
  setting('1');
  const roots = [path.join(tmp, 'tidy')];
  const filePath = addModel('', roots[0]);
  await saveThumbnail(filePath, `${PNG}::${GIF}`);
  const result = await tidy.apply({ under: roots[0], roots, covers: true });
  assert.deepStrictEqual(result.failed, []);
  assert.strictEqual(result.folders.length, 1);
  const folder = result.folders[0];
  const pictures = fs.readdirSync(path.join(folder, 'image'));
  assert.strictEqual(pictures.length, 1, pictures.join());
  assert.ok(fs.readFileSync(path.join(folder, 'image', pictures[0])).equals(Buffer.from(PNG.slice(PNG.indexOf(',') + 1), 'base64')));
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
    database.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
