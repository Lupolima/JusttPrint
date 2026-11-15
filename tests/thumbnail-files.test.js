#!/usr/bin/env node
'use strict';

// Model pictures kept as files next to the database (opt-in, setting thumbnailFiles): the stored
// reference, writing a file safely, reading it back to the very same text, and what is left alone.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-thumbnail-files-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
const database = require('../src/core/database');
const files = require('../src/core/thumbnail-files');
const { settingsFromEnv } = require('../src/core/env-settings');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// The smallest pictures of each kind (only the bytes matter: nothing here decodes them).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const webpBytes = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([26, 0, 0, 0]),
  Buffer.from('WEBPVP8L'),
  Buffer.from([13, 0, 0, 0, 0x2f, 0, 0, 0, 0x10, 7, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0])
]);
const WEBP = `data:image/webp;base64,${webpBytes.toString('base64')}`;
const GIF = `data:image/gif;base64,${Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1').toString('base64')}`;
const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]).toString('base64')}`;

const bytesOf = (dataUrl) => Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const refFor = (dataUrl, ext) => `thumbfile:${sha(bytesOf(dataUrl))}.${ext}`;

let dirCount = 0;
/** A new, empty pictures folder for each test. */
const freshDir = () => path.join(tmp, `pictures-${++dirCount}`);
/** Every file under a pictures folder, as paths relative to it. */
const listFiles = (dir) => {
  const found = [];
  const walk = (at) => {
    let entries;
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) walk(path.join(at, entry.name));
      else found.push(path.relative(dir, path.join(at, entry.name)));
    }
  };
  walk(dir);
  return found.sort();
};

/** Replace fs methods for the length of fn; answers how many times each was called. */
async function spyOnFs(names, fn, replacements = {}) {
  const saved = {};
  const calls = Object.fromEntries(names.map((name) => [name, 0]));
  for (const name of names) {
    saved[name] = fs[name];
    fs[name] = (...args) => {
      calls[name]++;
      return (replacements[name] || saved[name])(...args);
    };
  }
  try {
    await fn(saved);
  } finally {
    Object.assign(fs, saved);
  }
  return calls;
}

/** Capture console.warn for the length of fn. */
function warnings(fn) {
  const seen = [];
  const warn = console.warn;
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    fn();
  } finally {
    console.warn = warn;
  }
  return seen;
}

/** A library database with the setting, as the app has it. */
function withSetting(value, fn) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  if (value !== undefined) db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('thumbnailFiles', value);
  const before = database.db;
  database.db = db;
  try {
    return fn(db);
  } finally {
    database.db = before;
    db.close();
  }
}

test('each picture type becomes a reference named by the hash of its bytes, and reads back the same', () => {
  const dir = freshDir();
  for (const [dataUrl, ext] of [
    [PNG, 'png'],
    [WEBP, 'webp'],
    [GIF, 'gif'],
    [JPEG, 'jpg']
  ]) {
    const stored = files.toStored(dataUrl, { force: true, dir });
    assert.strictEqual(stored, refFor(dataUrl, ext));
    assert.ok(files.isRef(stored));
    const name = stored.slice('thumbfile:'.length);
    assert.strictEqual(files.fileOf(name, dir), path.join(dir, name.slice(0, 2), name));
    assert.ok(fs.readFileSync(files.fileOf(name, dir)).equals(bytesOf(dataUrl)));
    assert.strictEqual(files.expand(stored, { dir }), dataUrl);
  }
  assert.strictEqual(listFiles(dir).length, 4);
});

test('the pictures folder is photos/model next to the database', () => {
  assert.strictEqual(files.filesDir(), path.join(tmp, 'photos', 'model'));
  assert.strictEqual(files.filesDir('/library/data/justtprint.db'), path.join('/library/data', 'photos', 'model'));
});

test('a list keeps its order and what is not a picture stays as it is', () => {
  const dir = freshDir();
  const value = `${PNG}::3d.png::${WEBP}`;
  const stored = files.toStored(value, { force: true, dir });
  assert.strictEqual(stored, `${refFor(PNG, 'png')}::3d.png::${refFor(WEBP, 'webp')}`);
  assert.strictEqual(files.expand(stored, { dir }), value);
  assert.deepStrictEqual(
    files.namesIn(stored),
    [refFor(PNG, 'png'), refFor(WEBP, 'webp')].map((ref) => ref.slice('thumbfile:'.length))
  );
  for (const plain of [null, undefined, '', '3d.png']) {
    assert.strictEqual(files.toStored(plain, { force: true, dir }), plain);
    assert.strictEqual(files.expand(plain, { dir }), plain);
  }
});

test('the extension follows the declared type, so the text comes back byte for byte', () => {
  const dir = freshDir();
  const mislabelled = `data:image/jpeg;base64,${webpBytes.toString('base64')}`;
  const stored = files.toStored(mislabelled, { force: true, dir });
  assert.strictEqual(stored, `thumbfile:${sha(webpBytes)}.jpg`);
  assert.strictEqual(files.expand(stored, { dir }), mislabelled);
});

test('text that only looks like a reference is never a path and never read', async () => {
  const dir = freshDir();
  const fakes = [
    'thumbfile:../../x.png',
    'thumbfile:ABC.png',
    `thumbfile:${'a'.repeat(64)}.exe`,
    `thumbfile:${'A'.repeat(64)}.png`,
    `thumbfile:${'a'.repeat(63)}.png`,
    `thumbfile:../${'a'.repeat(64)}.png`,
    `thumbfile:x${'a'.repeat(64)}.png`,
    `thumbfile:${'a'.repeat(64)}.png/../x`,
    `thumbfile:${'a'.repeat(64)}.png\n`
  ];
  const calls = await spyOnFs(['readFileSync', 'statSync', 'openSync', 'accessSync', 'existsSync'], () => {
    for (const fake of fakes) {
      assert.strictEqual(files.isRef(fake), false, fake);
      assert.strictEqual(files.expand(fake, { dir }), fake);
      assert.strictEqual(files.expandFirst(fake, { dir }), fake);
      assert.strictEqual(files.expandedLength(fake, { dir }), fake.length);
      assert.deepStrictEqual(files.namesIn(fake), []);
    }
    assert.strictEqual(files.expand(fakes.join('::'), { dir }), fakes.join('::'));
  });
  assert.deepStrictEqual(calls, { readFileSync: 0, statSync: 0, openSync: 0, accessSync: 0, existsSync: 0 });
  for (const fake of fakes) assert.throws(() => files.fileOf(fake.slice('thumbfile:'.length), dir), /not a picture file name/, fake);
});

test('pictures that would not come back the same stay in the database', () => {
  const dir = freshDir();
  const base64 = PNG.slice(PNG.indexOf(',') + 1);
  const kept = [
    `data:image/png;base64,${base64.slice(0, 20)}\n${base64.slice(20)}`,
    `data:image/png;charset=utf-8;base64,${base64}`,
    `data:image/avif;base64,${base64}`,
    'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'data:image/png;base64,',
    `data:image/png;base64,${base64.slice(0, -2)}`
  ];
  for (const value of kept) {
    assert.strictEqual(files.refOf(value), null, value.slice(0, 40));
    assert.strictEqual(files.toStored(value, { force: true, dir }), value);
  }
  assert.deepStrictEqual(listFiles(dir), []);
});

test('with the setting off nothing is converted; it is read on every call', () => {
  const dir = freshDir();
  assert.strictEqual(files.enabled(), false, 'no database: off');
  assert.strictEqual(files.toStored(PNG, { dir }), PNG);
  withSetting(undefined, () => {
    assert.strictEqual(files.enabled(), false);
    assert.strictEqual(files.toStored(PNG, { dir }), PNG);
  });
  withSetting('0', () => assert.strictEqual(files.toStored(PNG, { dir }), PNG));
  assert.deepStrictEqual(listFiles(dir), []);
  withSetting('1', (db) => {
    assert.strictEqual(files.enabled(), true);
    assert.strictEqual(files.toStored(PNG, { dir }), refFor(PNG, 'png'));
    db.prepare("UPDATE settings SET value = '0' WHERE key = 'thumbnailFiles'").run();
    assert.strictEqual(files.enabled(), false);
    assert.strictEqual(files.toStored(WEBP, { dir }), WEBP);
  });
  // Reading works whether the setting is on or not.
  assert.strictEqual(files.expand(refFor(PNG, 'png'), { dir }), PNG);
});

test('JUSTTPRINT_THUMBNAIL_FILES switches the setting', () => {
  const ctx = { fileTypeIds: [] };
  const byKey = (env) => Object.fromEntries(settingsFromEnv(env, ctx).settings.map((s) => [s.key, s.value]));
  assert.strictEqual(byKey({ JUSTTPRINT_THUMBNAIL_FILES: 'true' }).thumbnailFiles, '1');
  assert.strictEqual(byKey({ JUSTTPRINT_THUMBNAIL_FILES: 'off' }).thumbnailFiles, '0');
  assert.match(settingsFromEnv({ JUSTTPRINT_THUMBNAIL_FILES: 'maybe' }, ctx).errors[0], /JUSTTPRINT_THUMBNAIL_FILES: expected true or false/);
  withSetting(byKey({ JUSTTPRINT_THUMBNAIL_FILES: 'yes' }).thumbnailFiles, () => assert.strictEqual(files.enabled(), true));
});

test('a 50 MB picture is a file of the same size and reads back the same', () => {
  const dir = freshDir();
  const bytes = Buffer.alloc(50 * 1024 * 1024, 7);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  const dataUrl = `data:image/png;base64,${bytes.toString('base64')}`;
  const stored = files.toStored(dataUrl, { force: true, dir });
  assert.strictEqual(stored, `thumbfile:${sha(bytes)}.png`);
  assert.strictEqual(fs.statSync(files.fileOf(files.namesIn(stored)[0], dir)).size, 52_428_800);
  assert.strictEqual(sha(Buffer.from(files.expand(stored, { dir }))), sha(Buffer.from(dataUrl)));
  assert.strictEqual(files.expandedLength(stored, { dir }), 22 + 4 * Math.ceil(52_428_800 / 3));
  assert.strictEqual(files.expandedLength(stored, { dir }), dataUrl.length);
  assert.strictEqual(files.FILE_LIST_MAX_CHARS, 64_000_000);
});

test('the length of a list is counted without reading the files', async () => {
  const dir = freshDir();
  const value = `${PNG}::3d.png::${GIF}`;
  const stored = files.toStored(value, { force: true, dir });
  const calls = await spyOnFs(['readFileSync', 'openSync'], () => assert.strictEqual(files.expandedLength(stored, { dir }), value.length));
  assert.deepStrictEqual(calls, { readFileSync: 0, openSync: 0 });
  assert.strictEqual(files.expandedLength(value, { dir }), value.length);
  assert.strictEqual(files.expandedLength(null, { dir }), 0);
});

test('the same picture in two models is one file, and stays while one of them uses it', () => {
  const dir = freshDir();
  const db = new Database(':memory:');
  db.exec('CREATE TABLE models (id INTEGER PRIMARY KEY, thumbnail TEXT)');
  db.prepare('INSERT INTO models (id, thumbnail) VALUES (1, ?), (2, ?)').run(
    files.toStored(`${PNG}::${GIF}`, { force: true, dir }),
    files.toStored(`${WEBP}::${PNG}`, { force: true, dir })
  );
  assert.strictEqual(listFiles(dir).length, 3);
  db.prepare('DELETE FROM models WHERE id = 1').run();
  assert.strictEqual(listFiles(dir).length, 3);
  assert.strictEqual(files.expand(db.prepare('SELECT thumbnail FROM models WHERE id = 2').get().thumbnail, { dir }), `${WEBP}::${PNG}`);
  db.close();
});

test('a file is written under a temporary name and only then renamed', () => {
  const dir = freshDir();
  const final = files.fileOf(files.namesIn(files.refOf(PNG))[0], dir);
  const seen = [];
  const writeSync = fs.writeSync;
  // A disk that fills up in the middle of the write.
  fs.writeSync = (fd, buffer) => {
    seen.push({ final: fs.existsSync(final), temporary: listFiles(dir).filter((name) => name.endsWith('.tmp')) });
    writeSync(fd, buffer, 0, 3);
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  try {
    assert.throws(() => files.toFile(PNG, { dir }), /disk full/);
  } finally {
    fs.writeSync = writeSync;
  }
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].final, false);
  assert.match(seen[0].temporary[0] || '', /^[0-9a-f]{2}\/\.[0-9a-f]{64}\.png\.\d+-[0-9a-f]+\.tmp$/);
  assert.strictEqual(fs.existsSync(final), false, 'no file with the final name after a failed write');
  assert.deepStrictEqual(listFiles(dir), [], 'the temporary file is removed');
});

test('a write that takes only part of the picture goes on, and one that takes nothing fails', () => {
  const dir = freshDir();
  const final = files.fileOf(files.namesIn(files.refOf(PNG))[0], dir);
  const writeSync = fs.writeSync;
  // A nearly full disk: each write takes 5 bytes at most, without an error.
  fs.writeSync = (fd, buffer, offset, length) => writeSync(fd, buffer, offset, Math.min(length, 5));
  try {
    assert.strictEqual(files.toFile(PNG, { dir }), files.refOf(PNG));
  } finally {
    fs.writeSync = writeSync;
  }
  assert.ok(fs.readFileSync(final).equals(bytesOf(PNG)), 'the whole picture is in the file');
  fs.unlinkSync(final);
  let calls = 0;
  fs.writeSync = (fd, buffer, offset) => (++calls === 1 ? writeSync(fd, buffer, offset, 3) : 0);
  try {
    assert.throws(() => files.toFile(PNG, { dir }), /could not write/);
  } finally {
    fs.writeSync = writeSync;
  }
  assert.strictEqual(fs.existsSync(final), false, 'a file cut short never gets the final name');
  assert.deepStrictEqual(listFiles(dir), []);
});

test('a file is flushed before the rename unless the caller flushes later', async () => {
  const { fsyncSync, renameSync } = fs;
  const dir = freshDir();
  const final = files.fileOf(files.namesIn(files.refOf(PNG))[0], dir);
  const order = [];
  const durable = await spyOnFs(['fsyncSync', 'renameSync'], () => assert.strictEqual(files.toFile(PNG, { dir }), files.refOf(PNG)), {
    fsyncSync: (fd) => (order.push('fsync'), fsyncSync(fd)),
    renameSync: (from, to) => (order.push('rename'), renameSync(from, to))
  });
  assert.deepStrictEqual(order, ['fsync', 'rename', 'fsync'], 'the file before the rename, then its folder');
  assert.strictEqual(durable.renameSync, 1);
  assert.ok(fs.readFileSync(final).equals(bytesOf(PNG)));
  const quick = await spyOnFs(['fsyncSync'], () => files.toFile(GIF, { dir, durable: false }));
  assert.strictEqual(quick.fsyncSync, 0, 'durable: false leaves flushing to the caller');
});

test('a file already there is kept, and rewritten only when it is not the same picture', async () => {
  const dir = freshDir();
  const ref = files.toFile(PNG, { dir });
  const file = files.fileOf(files.namesIn(ref)[0], dir);
  const old = new Date('2020-01-01T00:00:00Z');
  fs.utimesSync(file, old, old);
  const calls = await spyOnFs(['writeSync', 'renameSync'], () => assert.strictEqual(files.toFile(PNG, { dir }), ref));
  assert.deepStrictEqual(calls, { writeSync: 0, renameSync: 0 });
  assert.strictEqual(fs.statSync(file).mtimeMs, old.getTime());
  fs.truncateSync(file, 3);
  assert.strictEqual(files.toFile(PNG, { dir, durable: false }), ref);
  assert.ok(fs.readFileSync(file).equals(bytesOf(PNG)), 'a truncated file is written again, also in a bulk move');
  assert.deepStrictEqual(listFiles(dir), [path.relative(dir, file)]);
  // Same size, other bytes: the app writes it again; a bulk move (durable: false) goes by the size.
  const spoilt = Buffer.from(bytesOf(PNG));
  spoilt[spoilt.length - 1] ^= 0xff;
  fs.writeFileSync(file, spoilt);
  assert.strictEqual(files.toFile(PNG, { dir, durable: false }), ref);
  assert.ok(fs.readFileSync(file).equals(spoilt), 'durable: false trusts the size');
  assert.strictEqual(files.toFile(PNG, { dir }), ref);
  assert.ok(fs.readFileSync(file).equals(bytesOf(PNG)), 'the app compares the bytes');
  // A file that cannot be looked at is not written over.
  const denied = await spyOnFs(['openSync', 'statSync'], () => assert.throws(() => files.toFile(PNG, { dir }), /permission denied/), {
    statSync: () => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
  });
  assert.deepStrictEqual(denied, { openSync: 0, statSync: 1 });
});

test('a missing file drops out of the list with one warning; other errors are thrown', async () => {
  const dir = freshDir();
  const stored = files.toStored(`${PNG}::${GIF}::${WEBP}`, { force: true, dir });
  const gifName = files.namesIn(stored)[1];
  fs.unlinkSync(files.fileOf(gifName, dir));
  const seen = warnings(() => {
    assert.strictEqual(files.expand(stored, { dir }), `${PNG}::${WEBP}`);
    assert.strictEqual(files.expand(stored, { dir }), `${PNG}::${WEBP}`);
    assert.strictEqual(files.expandedLength(stored, { dir }), `${PNG}::${WEBP}`.length);
  });
  assert.strictEqual(seen.length, 1);
  assert.match(seen[0], new RegExp(`\\[Thumbnail files\\] missing ${gifName}`));
  assert.strictEqual(files.expandFirst(`${refFor(GIF, 'gif')}::${refFor(WEBP, 'webp')}`, { dir }), WEBP, 'the first picture that is there');
  assert.strictEqual(warnings(() => assert.strictEqual(files.expand(refFor(GIF, 'gif'), { dir }), '')).length, 0, 'warned once per name');

  const pngFile = files.fileOf(files.namesIn(stored)[0], dir);
  const denied =
    (real) =>
    (file, ...rest) => {
      if (file === pngFile) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return real(file, ...rest);
    };
  await spyOnFs(['readFileSync', 'statSync'], (real) => {
    fs.readFileSync = denied(real.readFileSync);
    fs.statSync = denied(real.statSync);
    assert.throws(() => files.expand(stored, { dir }), /permission denied/);
    assert.throws(() => files.expandFirst(stored, { dir }), /permission denied/);
    assert.throws(() => files.expandedLength(stored, { dir }), /permission denied/);
  });
});

test('saving over a list keeps the references whose file is missing', async () => {
  const dir = freshDir();
  const previous = files.toStored(`${PNG}::${GIF}::${WEBP}`, { force: true, dir });
  const [pngRef, gifRef, webpRef] = previous.split('::');
  fs.unlinkSync(files.fileOf(files.namesIn(gifRef)[0], dir));
  // The screen saw PNG and WebP (the GIF file is gone), and the user deleted the WebP.
  assert.strictEqual(warnings(() => files.expand(previous, { dir })).length, 1);
  const edited = PNG;
  assert.strictEqual(files.toStored(edited, { force: true, dir, previous }), `${pngRef}::${gifRef}`);
  assert.strictEqual(files.toStored(edited, { dir, previous }), `${PNG}::${gifRef}`, 'kept with the setting off too');
  assert.strictEqual(files.toStored(`${gifRef}::${PNG}`, { force: true, dir, previous }), `${gifRef}::${pngRef}`, 'not twice');
  assert.strictEqual(files.toStored('', { dir, previous }), gifRef);
  assert.strictEqual(files.toStored(null, { dir, previous }), null, 'clearing the pictures clears them');
  assert.strictEqual(files.toStored(PNG, { dir, previous: `${PNG}::${GIF}` }), PNG, 'no reference before: nothing added');
  assert.ok(!files.toStored(edited, { force: true, dir, previous }).includes(webpRef));
  assert.strictEqual(files.toStored(`${PNG}::${GIF}`, { dir, previous }), `${PNG}::${GIF}`, 'the missing picture added again (setting off) is not kept twice');

  // A file that is there but whose read fails (access() would still say it is readable): the save
  // is refused, and the message names neither the folder nor the file's path (it reaches the browser).
  const pngFile = files.fileOf(files.namesIn(pngRef)[0], dir);
  for (const code of ['EACCES', 'EIO', 'EMFILE']) {
    await spyOnFs(['readFileSync'], (real) => {
      fs.readFileSync = (file, ...rest) => {
        if (file === pngFile) throw Object.assign(new Error(`${code}: failed, read '${file}'`), { code });
        return real.readFileSync(file, ...rest);
      };
      assert.throws(
        () => files.toStored(WEBP, { dir, previous }),
        (error) => /pictures cannot be read.*not saved/.test(error.message) && error.message.includes(code) && !error.message.includes(dir),
        code
      );
    });
  }
});

test('only the pictures a save leaves out are read; a folder in place of one refuses the save', async () => {
  const dir = freshDir();
  const previous = files.toStored(`${PNG}::${GIF}::${WEBP}`, { force: true, dir });
  const [pngRef, gifRef, webpRef] = previous.split('::');
  const read = [];
  await spyOnFs(['readFileSync'], (real) => {
    fs.readFileSync = (file, ...rest) => (read.push(path.basename(String(file))), real.readFileSync(file, ...rest));
    assert.strictEqual(files.toStored(`${pngRef}::${gifRef}::${JPEG}`, { force: true, dir, previous }), `${pngRef}::${gifRef}::${refFor(JPEG, 'jpg')}`);
  });
  assert.deepStrictEqual(read, files.namesIn(webpRef), 'the one left out, read and found: really deleted');
  const gifFile = files.fileOf(files.namesIn(gifRef)[0], dir);
  fs.rmSync(gifFile);
  fs.mkdirSync(gifFile);
  assert.throws(() => files.toStored(PNG, { force: true, dir, previous }), /pictures cannot be read \(EISDIR/);
  assert.strictEqual(files.toStored(`${gifRef}::${PNG}`, { force: true, dir, previous }), `${gifRef}::${pngRef}`, 'kept: not read');
});

test('missing files are listed up to a limit, then once for the rest', () => {
  const dir = freshDir();
  const value = Array.from({ length: 1100 }, (_, i) => `thumbfile:${sha(Buffer.from(`missing ${i}`))}.png`).join('::');
  const seen = warnings(() => assert.strictEqual(files.expand(value, { dir }), ''));
  assert.ok(seen.length <= 1001, `${seen.length} warnings`);
  assert.strictEqual(seen.filter((line) => /more than 1000 files are missing/.test(line)).length, 1);
  assert.strictEqual(warnings(() => files.expand(value, { dir })).length, 0, 'not again');
});

test('the same picture is recognised as a reference or as a data URL', () => {
  const dir = freshDir();
  const ref = files.toStored(PNG, { force: true, dir });
  assert.strictEqual(files.samePicture(ref, PNG), true);
  assert.strictEqual(files.samePicture(PNG, ref), true);
  assert.strictEqual(files.samePicture(PNG, PNG), true);
  assert.strictEqual(files.samePicture(ref, ref), true);
  assert.strictEqual(files.samePicture(ref, GIF), false);
  assert.strictEqual(files.samePicture(PNG, GIF), false);
  assert.strictEqual(files.samePicture('thumbfile:../x.png', PNG), false);
  assert.strictEqual(files.samePicture(null, PNG), false);
  assert.strictEqual(files.samePicture(null, null), true);
  assert.strictEqual(files.expandFirst(null, { dir }), null);
  assert.strictEqual(files.expandFirst('', { dir }), null);
  assert.strictEqual(files.expandFirst(`3d.png::${ref}`, { dir }), '3d.png');
  assert.strictEqual(files.expandFirst(`${ref}::3d.png`, { dir }), PNG);
});

test('one picture compared with many answers as samePicture does, hashing it once', async () => {
  const dir = freshDir();
  const ref = files.toStored(PNG, { force: true, dir });
  const gifRef = files.toStored(GIF, { force: true, dir });
  const parts = [PNG, ref, GIF, gifRef, WEBP, refFor(WEBP, 'webp'), '3d.png', '', null, undefined, 'thumbfile:../x.png', 'data:image/avif;base64,AAAA'];
  for (const target of [PNG, ref, GIF, gifRef, refFor(JPEG, 'jpg'), 'data:image/avif;base64,AAAA', '3d.png', '', null]) {
    const same = files.samePictureAs(target, { dir });
    for (const part of parts)
      assert.strictEqual(same(part), files.samePicture(target, part), `${String(target).slice(0, 24)} with ${String(part).slice(0, 24)}`);
  }
  let hashed = 0;
  const createHash = crypto.createHash;
  crypto.createHash = (...args) => (hashed++, createHash(...args));
  try {
    const isPng = files.samePictureAs(PNG, { dir });
    for (let i = 0; i < 5; i++) assert.strictEqual(isPng(i % 2 ? ref : gifRef), i % 2 === 1);
    assert.strictEqual(hashed, 1, 'a data URL compared with references: hashed once');
    hashed = 0;
    const isRef = files.samePictureAs(ref, { dir });
    for (let i = 0; i < 5; i++) assert.strictEqual(isRef(i % 2 ? GIF : WEBP), false);
    assert.strictEqual(hashed, 0, 'a reference compared with data URLs of another length: none hashed');
    assert.strictEqual(isRef(PNG), true);
  } finally {
    crypto.createHash = createHash;
  }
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
