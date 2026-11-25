'use strict';

// removeNonExistentFiles drops a model only when its file is really gone (ENOENT/ENOTDIR). An I/O error
// (a disk that dropped), no permission or a stale handle removes nothing from that folder, and a run that
// would drop most of a big folder is refused: that points at a disk or share that is not there.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const models = require('../src/core/models');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-scan-eio-')));
database.db = new Database(path.join(tmp, 'test.db'));
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
const deleted = [];
models.deleteModelsByIds = (ids) => deleted.push(...ids);
const scan = require('../src/server/ipc/scan');

const warnings = [];
console.warn = (...args) => warnings.push(args.join(' '));
console.log = () => {};

// The library folder the test scans; `broken` maps a file name to the error code its check throws.
const lib = path.join(tmp, 'lib');
const insert = database.db.prepare('INSERT INTO models (filePath, fileName) VALUES (?, ?)');
const realAccess = fs.promises.access;
let broken = {};
fs.promises.access = async (file, mode) => {
  const code = broken[path.basename(file)];
  if (code) throw Object.assign(new Error(`${code}: ${file}`), { code });
  return realAccess(file, mode);
};

const reset = (count, existing) => {
  database.db.exec('DELETE FROM models');
  fs.rmSync(lib, { recursive: true, force: true });
  fs.mkdirSync(lib, { recursive: true });
  for (let i = 0; i < count; i++) {
    const file = path.join(lib, `m${i}.stl`);
    insert.run(file, `m${i}.stl`);
    if (i < existing) fs.writeFileSync(file, 'x');
  }
  deleted.length = 0;
  warnings.length = 0;
  broken = {};
};

(async () => {
  // A file that is not there (ENOENT) is removed, as always.
  reset(10, 8);
  assert.strictEqual(await scan.removeMissingIn(lib), 2);
  assert.strictEqual(deleted.length, 2, 'ENOENT: the two missing models are removed');

  // A parent that is a file (ENOTDIR) also counts as gone.
  reset(3, 3);
  fs.writeFileSync(path.join(lib, 'plain'), 'x');
  insert.run(path.join(lib, 'plain', 'inner.stl'), 'inner.stl');
  assert.strictEqual(await scan.removeMissingIn(lib), 1);
  assert.strictEqual(deleted.length, 1, 'ENOTDIR: removed');

  // An I/O error on one file: nothing is removed, even the models that are plainly missing.
  for (const code of ['EIO', 'EACCES', 'ESTALE']) {
    reset(10, 7);
    broken['m0.stl'] = code;
    assert.strictEqual(await scan.removeMissingIn(lib), 0, `${code}: returns 0`);
    assert.deepStrictEqual(deleted, [], `${code}: nothing is removed`);
    assert.ok(
      warnings.some((w) => w.includes(code) && w.includes('no model was removed')),
      `${code}: the log says so, with the code`
    );
  }

  // A whole library on a disk that dropped: every check fails with EIO.
  reset(200, 200);
  for (let i = 0; i < 200; i++) broken[`m${i}.stl`] = 'EIO';
  await scan.removeMissingIn(lib);
  assert.deepStrictEqual(deleted, [], 'a dropped disk removes nothing');

  // A mountpoint that is empty (every file ENOENT) in a big folder: refused by the ceiling.
  reset(200, 0);
  assert.strictEqual(await scan.removeMissingIn(lib), 0);
  assert.deepStrictEqual(deleted, [], 'all files missing in a big folder: nothing is removed');
  assert.ok(
    warnings.some((w) => w.includes('not removed')),
    'the ceiling says so in the log'
  );

  // Just under the ceiling (50 missing, or 20% of the folder) still removes.
  reset(200, 150);
  assert.strictEqual(await scan.removeMissingIn(lib), 50, '50 missing of 200 is removed');
  reset(100, 70);
  assert.strictEqual(await scan.removeMissingIn(lib), 30, '30 of 100 (over 20% but under 51) is removed');

  // Over 50 but under 20% of a big folder: a big folder deleted from a big library still goes.
  reset(400, 340);
  assert.strictEqual(await scan.removeMissingIn(lib), 60, '60 missing of 400 (15%) is removed');

  // Over both limits: 51 of 200 is refused.
  reset(200, 149);
  assert.strictEqual(await scan.removeMissingIn(lib), 0, '51 missing of 200 is refused');

  // A small folder deleted entirely still goes (5 models, under 51).
  reset(5, 0);
  assert.strictEqual(await scan.removeMissingIn(lib), 5, 'a small folder that is gone is removed');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.info('scan-remove-errors: ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
