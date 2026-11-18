'use strict';

// removeNonExistentFiles keeps its matching rule ('\' = '/', case ignored, '%' and '_' as LIKE wildcards), and
// the models of a folder are checked against the excluded folders by lookup, with the same answers as
// comparing with each one.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const models = require('../src/core/models');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-scan-excl-')));
database.db = new Database(path.join(tmp, 'test.db'));
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
const deleted = [];
models.deleteModelsByIds = (ids) => deleted.push(...ids);
const scan = require('../src/server/ipc/scan');

const rows = {
  a: '/Lib/Vaso/a.stl',
  b: '/lib/VASO/b.stl', // other case
  c: '/Lib/Vaso/sub/c.stl', // deeper
  d: '/Lib/Vaso2/d.stl', // sibling that starts the same
  e: '\\Lib\\Vaso\\e.stl', // Windows separators
  f: '/Lib/100%_x/f.stl', // wildcard characters in the name
  g: '/Lib/100ab_x/g.stl', // what '%' as a wildcard also matches
  h: '/Other/h.stl',
  i: '/Lib/Vaso/Box.zip::Inner.stl'
};
const ids = {};
const insert = database.db.prepare('INSERT INTO models (filePath, fileName) VALUES (?, ?)');
for (const [key, file] of Object.entries(rows)) ids[key] = Number(insert.run(file, 'x').lastInsertRowid);

// Every row is "missing" (the files are not on disk), so the ones deleted are the ones the query found.
const found = async (folder, excludes = null) => {
  deleted.length = 0;
  await scan.removeNonExistentFiles(folder, null, excludes);
  return deleted.slice().sort((x, y) => x - y);
};
const want = (...keys) => keys.map((key) => ids[key]).sort((x, y) => x - y);

(async () => {
  assert.deepStrictEqual(await found('/Lib/Vaso'), want('a', 'b', 'c', 'e', 'i'), 'case, "\\" and subfolders match; a sibling does not');
  assert.deepStrictEqual(await found('/LIB/vaso/'), want('a', 'b', 'c', 'e', 'i'), 'the scanned folder is matched in any case, with a trailing slash');
  assert.deepStrictEqual(await found('/Lib/100%_x'), want('f', 'g'), 'a % in the folder name is a wildcard, as LIKE has always treated it');
  assert.deepStrictEqual(await found('/Lib/100_b_x'), want('g'), 'a _ matches one character');
  assert.deepStrictEqual(await found('/Lib'), want('a', 'b', 'c', 'd', 'e', 'f', 'g', 'i'));
  assert.deepStrictEqual(await found('/Lib/Vaso', ['/Lib/Vaso/sub']), want('a', 'b', 'e', 'i'), 'an excluded subfolder is left alone');
  assert.deepStrictEqual(await found('/nowhere'), []);

  // Excluded folders: a lookup gives the same answer as comparing with each one.
  const { compileExcludeDirs, isExcludedDir, normalizeExcludePath } = require('../src/core/scan-skip');
  const list = compileExcludeDirs(['/a/b', '/a/c d/', '/x', '/'], '/root');
  const naive = (dir) => {
    const n = normalizeExcludePath(dir);
    return list.some((ex) => n === ex || n.startsWith(ex + path.sep));
  };
  for (const dir of ['/a', '/a/b', '/a/b/c', '/a/bc', '/a/c d/e/f', '/x/y', '/xy', '/', '/root/a/b', '/q/a/b']) {
    assert.strictEqual(isExcludedDir(dir, list), naive(dir), `excluded folder answer for ${dir}`);
  }
  assert.strictEqual(isExcludedDir('/a/b/c', compileExcludeDirs(['/a/b'], '/r')), true);

  // Many excluded folders: reading the list once, not once per path (a library scan checks thousands of paths).
  const big = compileExcludeDirs(
    Array.from({ length: 1000 }, (_, i) => `/lib/f${i}/media`),
    '/r'
  );
  let reads = 0;
  const counted = new Proxy(big, {
    get(target, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return target[key];
    }
  });
  for (let i = 0; i < 200; i++) assert.strictEqual(isExcludedDir(`/lib/f${i}/media/x`, counted), true);
  assert.ok(reads <= 2000, `the excluded list is read once, not for every path (${reads} reads)`);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('scan-exclusions: ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
