'use strict';

// The grid's picture reads only the first picture that is there (loadFirstThumbnailForModel), and
// answers exactly what loading the whole list and taking its first picture answers.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-grid-first-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
const database = require('../src/core/database');
const files = require('../src/core/thumbnail-files');
const thumbnails = require('../src/core/thumbnails');
const grid = require('../src/server/grid-thumbnails');

const png = (tag, extra = 0) => `data:image/png;base64,${Buffer.from(tag + 'x'.repeat(extra)).toString('base64')}`;
const [a, b, c] = [png('aaaa'), png('bbbb'), png('cccc')];
/** The file kept for a picture and its reference. */
const keep = (dataUrl) => files.toStored(dataUrl, { force: true });
const refA = keep(a);
const refB = keep(b);
const refC = keep(c);
const missing = `thumbfile:${'0'.repeat(64)}.png`;

database.db = new Database(':memory:');
database.db.exec('CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, thumbnail TEXT)');
const big = png('big', 8_000_000); // stored longer than the 8M limit
const cases = {
  empty: '',
  placeholder: '3d.png',
  embedded: `${a}::${b}`,
  embeddedOne: a,
  files: `${refA}::${refB}::${refC}`,
  mixed: `${refA}::${b}::${refC}`,
  mixedEmbeddedFirst: `${a}::${refB}`,
  firstMissing: `${missing}::${refB}::${refC}`,
  onlyMissing: `${missing}::${missing}`,
  leadingSeparator: `::${refB}`,
  oversized: big,
  oversizedFirst: `${refA}::${big}`
};
const insert = database.db.prepare('INSERT INTO models (filePath, thumbnail) VALUES (?, ?)');
for (const [name, value] of Object.entries(cases)) insert.run(`/lib/${name}.stl`, value);

/** What the grid answered before: the whole list loaded, the first picture taken from it. */
const before = (filePath) => grid.gridImage(filePath, () => thumbnails.loadThumbnailForModel(filePath));
const after = (filePath) => grid.gridImage(filePath, () => thumbnails.loadFirstThumbnailForModel(filePath));

/** The number of picture files read while fn runs. */
function reads(fn) {
  const original = fs.readFileSync;
  let count = 0;
  fs.readFileSync = (file, ...rest) => {
    if (String(file).includes(`${path.sep}photos${path.sep}`)) count++;
    return original(file, ...rest);
  };
  try {
    return { value: fn(), count };
  } finally {
    fs.readFileSync = original;
  }
}

for (const name of Object.keys(cases)) {
  const filePath = `/lib/${name}.stl`;
  assert.strictEqual(after(filePath), before(filePath), `${name}: the same picture`);
}
grid.stop();

// A model whose first pictures are files: one read, however many there are.
for (const name of ['files', 'mixed']) {
  const one = reads(() => after(`/lib/${name}.stl`));
  const all = reads(() => before(`/lib/${name}.stl`));
  assert.strictEqual(one.count, 1, `${name}: one file read`);
  assert.ok(all.count > one.count, `${name}: the whole list reads more (${all.count})`);
}
// A missing first file (one failed attempt): the next one is read, and no more.
assert.strictEqual(reads(() => after('/lib/firstMissing.stl')).count, 2);
assert.strictEqual(reads(() => before('/lib/firstMissing.stl')).count, 3);
assert.strictEqual(after('/lib/firstMissing.stl'), b);
grid.stop();

// A stored value too long for the limits is not loaded, as before.
assert.strictEqual(after('/lib/oversized.stl'), null);

// An unknown model, and a database that is not open.
assert.strictEqual(thumbnails.loadFirstThumbnailForModel('/lib/none.stl'), null);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('grid-first-picture: ok');
