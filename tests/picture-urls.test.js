#!/usr/bin/env node
'use strict';

// With model pictures kept as files (src/core/thumbnail-files.js), the web app gets them as addresses
// it loads one by one (src/server/picture-urls.js) instead of data URLs inside one large answer. Every
// other caller, and the setting off, get the data URLs as before; an address is never stored.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-picture-urls-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
process.env.JUSTTPRINT_USER_DATA = tmp;
const database = require('../src/core/database');
const { initializeDatabase } = require('../src/core/db-init');
const runtime = require('../src/server/runtime');
const files = require('../src/core/thumbnail-files');
const { readThumbnailColumn } = require('../src/core/thumbnails');
const { saveThumbnail } = require('../src/core/thumbnail-store');
const mf = require('../src/server/model-folders');
require('../src/server/ipc/models');
require('../src/server/ipc/thumbnails');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const log = console.log;
console.log = () => {};
try {
  initializeDatabase();
} finally {
  console.log = log;
}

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
const ADDRESS = '/api/model-photo/';
const addressOf = (picture) => ADDRESS + files.refOf(picture).slice(files.PREFIX.length);
/** A call from the web app (it sends X-JusttPrint-Pictures: url), and one from anything else. */
const WEB = { pictureUrls: true };
const OTHER = {};
const call = (event, channel, ...args) => runtime.ipcMain._handlers.get(channel)(event, ...args);

const db = database.db;
const setting = (value) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('thumbnailFiles', ?)").run(value);
const raw = (filePath) => db.prepare('SELECT thumbnail FROM models WHERE filePath = ?').get(filePath).thumbnail;
const setStored = (filePath, value) => db.prepare('UPDATE models SET thumbnail = ? WHERE filePath = ?').run(value, filePath);
const lib = path.join(tmp, 'lib');
fs.mkdirSync(lib, { recursive: true });
let modelCount = 0;
/** A model file in the library with these thumbnails stored as they are. */
const addModel = (thumbnail = null, folder = lib) => {
  const filePath = path.join(folder, `model-${++modelCount}.stl`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(filePath, 'solid x');
  db.prepare('INSERT INTO models (filePath, fileName, thumbnail, dateAdded) VALUES (?, ?, ?, ?)').run(
    filePath,
    path.basename(filePath),
    thumbnail,
    '2026-01-01'
  );
  return filePath;
};
/** A reference whose file is gone. */
const missingRef = (picture) => {
  const ref = files.toFile(picture);
  fs.rmSync(files.fileOf(ref.slice(files.PREFIX.length)));
  return ref;
};
/** Every address in an answer turned back into the data URL it stands for. */
const back = (value) => {
  if (typeof value === 'string')
    return files.expand(
      value
        .split('::')
        .map((part) => (part.startsWith(ADDRESS) ? files.PREFIX + part.slice(ADDRESS.length) : part))
        .join('::')
    );
  if (Array.isArray(value)) return value.map(back);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, back(item)]));
  return value;
};
/** How many picture files were read during fn. */
async function picturesRead(fn) {
  const dir = files.filesDir();
  const readFileSync = fs.readFileSync;
  let count = 0;
  fs.readFileSync = (target, ...rest) => {
    if (typeof target === 'string' && target.startsWith(dir)) count++;
    return readFileSync(target, ...rest);
  };
  try {
    await fn();
  } finally {
    fs.readFileSync = readFileSync;
  }
  return count;
}
const READS = ['get-model', 'get-model-pictures', 'get-all-thumbnails', 'get-folder-models'];

test('setting off: the web app gets the data URLs, exactly as any other caller', async () => {
  setting('0');
  const folder = mf.makeFolder(lib, 'Off');
  const filePath = addModel(`${files.toFile(PNG)}::${GIF}::${files.toFile(WEBP)}`, folder);
  for (const channel of READS) {
    const web = await call(WEB, channel, filePath);
    assert.deepStrictEqual(web, await call(OTHER, channel, filePath), channel);
    assert.ok(!JSON.stringify(web).includes(ADDRESS), `${channel}: no address`);
  }
});

test('setting on: pictures kept as files come as addresses, each standing for the same picture', async () => {
  setting('1');
  const stored = `${files.toFile(PNG)}::${GIF}::3d.png::${files.toFile(WEBP)}::${missingRef(JPEG)}`;
  const filePath = addModel(stored);
  const model = await call(WEB, 'get-model', filePath);
  assert.strictEqual(model.thumbnail, `${addressOf(PNG)}::${GIF}::3d.png::${addressOf(WEBP)}`, 'a missing file is left out, as when read');
  const plain = await call(OTHER, 'get-model', filePath);
  assert.ok(!JSON.stringify(plain).includes(ADDRESS), 'other callers: data URLs');
  assert.deepStrictEqual(back(model), plain);
  assert.strictEqual(model.hasThumbnail, true);
  assert.strictEqual(model.hasMultipleThumbnails, true);
  for (const channel of READS) assert.deepStrictEqual(back(await call(WEB, channel, filePath)), await call(OTHER, channel, filePath), channel);
  assert.deepStrictEqual(await call(WEB, 'get-all-thumbnails', filePath), [addressOf(PNG), GIF, '3d.png', addressOf(WEBP)]);
  assert.deepStrictEqual(
    await call(WEB, 'get-all-thumbnails', filePath, { dataUrls: true }),
    await call(OTHER, 'get-all-thumbnails', filePath),
    'asked for data URLs'
  );
  assert.deepStrictEqual(await call(WEB, 'get-model', filePath, { pictures: false }), await call(OTHER, 'get-model', filePath, { pictures: false }));
  assert.strictEqual(raw(filePath), stored, 'nothing written');
});

test('the addresses are made without reading any picture file, and the answer is small', async () => {
  setting('1');
  const large = bigPng(3 * 1024 * 1024);
  const filePath = addModel(`${files.toFile(large)}::${files.toFile(bigPng(3 * 1024 * 1024, 2))}::${files.toFile(PNG)}`);
  let answer;
  assert.strictEqual(
    await picturesRead(async () => {
      answer = await call(WEB, 'get-model', filePath);
      await call(WEB, 'get-model-pictures', filePath);
      await call(WEB, 'get-all-thumbnails', filePath);
    }),
    0
  );
  assert.ok(JSON.stringify(answer).length < 2000, 'addresses, not pictures');
  assert.ok((await picturesRead(() => call(OTHER, 'get-model', filePath))) > 0, 'others still get the pictures');
});

test('a list too long to load is not loaded, as for other callers', async () => {
  setting('1');
  // Two files of 25 MB: over the 64M characters a list in files may expand to.
  const filePath = addModel(`${files.toFile(bigPng(25 * 1024 * 1024))}::${files.toFile(bigPng(25 * 1024 * 1024, 2))}`);
  assert.strictEqual(readThumbnailColumn(filePath), null);
  assert.strictEqual((await call(WEB, 'get-model', filePath)).thumbnail, null);
  assert.deepStrictEqual(await call(WEB, 'get-all-thumbnails', filePath), []);
  // Over the 8M characters of a value stored in the database (here a picture still in it, with references).
  const mixed = addModel(`${files.toFile(PNG)}::${bigPng(6 * 1024 * 1024)}`);
  assert.strictEqual(readThumbnailColumn(mixed), null);
  assert.strictEqual((await call(WEB, 'get-model', mixed)).thumbnail, null);
  // A list with no reference at all is read as before (data URLs).
  const inline = addModel(`${PNG}::${GIF}`);
  assert.strictEqual((await call(WEB, 'get-model', inline)).thumbnail, `${PNG}::${GIF}`);
});

test("a model folder's cover is left out of the file's own pictures, also when only one side is a file", async () => {
  setting('1');
  const folder = mf.makeFolder(lib, 'Covered');
  const first = addModel('', folder);
  const second = addModel('', folder);
  await saveThumbnail(first, `${GIF}::${WEBP}`);
  await saveThumbnail(second, JPEG);
  fs.mkdirSync(path.join(folder, 'image'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'image', 'cover.png'), Buffer.from(PNG.slice(PNG.indexOf(',') + 1), 'base64'));
  await mf.setCover(folder, 'cover.png', { resize: async () => null });
  const check = async () => {
    for (const filePath of [first, second]) {
      for (const channel of READS) assert.deepStrictEqual(back(await call(WEB, channel, filePath)), await call(OTHER, channel, filePath), channel);
    }
  };
  assert.deepStrictEqual(await call(WEB, 'get-model-pictures', first), [addressOf(GIF), addressOf(WEBP)]);
  assert.deepStrictEqual((await call(WEB, 'get-model', first)).renders, [addressOf(GIF), addressOf(WEBP)]);
  const listed = await call(WEB, 'get-folder-models', first);
  assert.deepStrictEqual(
    listed.map((row) => row.image),
    [addressOf(GIF), addressOf(JPEG)]
  );
  await check();
  // The cover still in the database, the same picture as a file in the list.
  db.prepare('UPDATE model_folders SET cover_thumbnail = ? WHERE path = ?').run(PNG, folder);
  assert.deepStrictEqual(await call(WEB, 'get-model-pictures', first), [addressOf(GIF), addressOf(WEBP)]);
  await check();
  // A cover kept as a file, with the list still in the database.
  db.prepare('UPDATE model_folders SET cover_thumbnail = ? WHERE path = ?').run(files.refOf(PNG), folder);
  setStored(first, `${PNG}::${GIF}::${files.toFile(WEBP)}`);
  assert.deepStrictEqual(await call(WEB, 'get-model-pictures', first), [GIF, addressOf(WEBP)]);
  await check();
  // A cover whose file is missing takes nothing out.
  db.prepare('UPDATE model_folders SET cover_thumbnail = ? WHERE path = ?').run(missingRef(bigPng(100, 7)), folder);
  await check();
});

test('adding pictures from the web app answers addresses for the list it stored', async () => {
  setting('1');
  const filePath = addModel(files.toFile(PNG));
  const result = await call(WEB, 'add-multiple-thumbnails', filePath, [GIF, WEBP]);
  assert.strictEqual(result.thumbnailString, `${addressOf(PNG)}::${addressOf(GIF)}::${addressOf(WEBP)}`);
  assert.strictEqual(back(result.thumbnailString), readThumbnailColumn(filePath));
  const other = await call(OTHER, 'add-multiple-thumbnails', filePath, [JPEG]);
  assert.strictEqual(other.thumbnailString, readThumbnailColumn(filePath), 'others: data URLs');
});

test('an address sent back is stored as the reference it stands for, setting on or off', async () => {
  for (const value of ['1', '0']) {
    setting(value);
    const filePath = addModel(`${files.toFile(PNG)}::${files.toFile(GIF)}`);
    await saveThumbnail(filePath, `${addressOf(GIF)}::${addressOf(PNG)}`);
    assert.strictEqual(raw(filePath), `${files.refOf(GIF)}::${files.refOf(PNG)}`, `setting ${value}`);
    await call(WEB, 'add-thumbnail', filePath, addressOf(WEBP));
    assert.strictEqual(raw(filePath).split('::')[0], files.refOf(WEBP), `setting ${value}: no address stored`);
  }
  // Only names the app makes: anything else is text like any other, never a file.
  setting('1');
  const filePath = addModel(PNG);
  await saveThumbnail(filePath, `${ADDRESS}../../justtprint.db::${ADDRESS}${'A'.repeat(64)}.png`);
  assert.strictEqual(raw(filePath), `${ADDRESS}../../justtprint.db::${ADDRESS}${'A'.repeat(64)}.png`);
  assert.strictEqual(files.expand(raw(filePath)), raw(filePath));
});

test('Manage Thumbnails: choosing or deleting by the place in the list of addresses acts on that picture', async () => {
  setting('1');
  const filePath = addModel([PNG, GIF, WEBP, JPEG].map((p) => files.toFile(p)).join('::'));
  const shown = await call(WEB, 'get-all-thumbnails', filePath);
  assert.deepStrictEqual(shown, [PNG, GIF, WEBP, JPEG].map(addressOf));
  await call(WEB, 'delete-thumbnail', filePath, shown.indexOf(addressOf(WEBP)));
  assert.deepStrictEqual(await call(WEB, 'get-all-thumbnails', filePath), [PNG, GIF, JPEG].map(addressOf));
  await call(WEB, 'set-default-thumbnail', filePath, 2);
  assert.deepStrictEqual(await call(WEB, 'get-all-thumbnails', filePath), [JPEG, PNG, GIF].map(addressOf));
  assert.strictEqual(raw(filePath), [JPEG, PNG, GIF].map((p) => files.refOf(p)).join('::'));
});

/** GET path on a server; answers { status, type, cache, body }. */
function get(server, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: server.address().port, path: urlPath, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () =>
        resolve({ status: response.statusCode, type: response.headers['content-type'], cache: response.headers['cache-control'], body: Buffer.concat(chunks) })
      );
    });
    request.on('error', reject);
  });
}
const listen = (app) =>
  new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });

test('GET /api/model-photo/<name> sends the file, and nothing else', async () => {
  setting('1');
  const ref = files.toFile(WEBP);
  const name = ref.slice(files.PREFIX.length);
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'not a picture');
  const app = express();
  require('../src/server/picture-urls').registerRoutes(app);
  const server = await listen(app);
  try {
    const sent = await get(server, ADDRESS + name);
    assert.strictEqual(sent.status, 200);
    assert.strictEqual(sent.type, 'image/webp');
    assert.ok(/immutable/.test(sent.cache) && /private/.test(sent.cache), sent.cache);
    assert.ok(sent.body.equals(fs.readFileSync(files.fileOf(name))));
    for (const bad of [
      '..%2F..%2Fsecret.txt',
      '..%2F..%2F..%2Fsecret.txt',
      `${name.slice(0, 2)}%2F${name}`,
      name.toUpperCase(),
      `${name.slice(0, -5)}.exe`,
      `${name.slice(1)}`,
      `${name}.png`,
      `${'0'.repeat(64)}.png`
    ]) {
      assert.strictEqual((await get(server, ADDRESS + bad)).status, 404, bad);
    }
    assert.strictEqual((await get(server, `${ADDRESS}../../secret.txt`)).status, 404);
  } finally {
    server.close();
  }
  // http.js mounts it after sign-in, beside the other photos.
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'server', 'http.js'), 'utf8');
  const signIn = source.indexOf('expressApp.use(auth.requireAuth);');
  const mounted = source.indexOf("require('./picture-urls').registerRoutes(expressApp);");
  assert.ok(signIn > 0 && mounted > signIn, 'registered after requireAuth');
});

test('the API asks for addresses with the X-JusttPrint-Pictures header only', async () => {
  setting('1');
  const filePath = addModel(`${files.toFile(PNG)}::${GIF}`);
  const app = express();
  app.use((req, res, next) => {
    req.user = { username: 'reader', role: 'viewer' };
    next();
  });
  require('../src/server/api').registerApiRoutes(app);
  const server = await listen(app);
  const post = (body, headers) =>
    new Promise((resolve, reject) => {
      const text = JSON.stringify(body);
      const request = http.request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          method: 'POST',
          path: body.calls ? '/api/batch' : '/api/actions/get-model',
          headers: { 'Content-Type': 'application/json', ...headers }
        },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString().trim().split('\n')[0])));
        }
      );
      request.on('error', reject);
      request.end(text);
    });
  try {
    assert.strictEqual((await post({ args: [filePath] }, { 'X-JusttPrint-Pictures': 'url' })).result.thumbnail, `${addressOf(PNG)}::${GIF}`);
    assert.strictEqual((await post({ args: [filePath] }, {})).result.thumbnail, `${PNG}::${GIF}`);
    assert.strictEqual((await post({ args: [filePath] }, { 'X-JusttPrint-Pictures': 'data' })).result.thumbnail, `${PNG}::${GIF}`);
    const batch = await post({ calls: [{ name: 'get-model', args: [filePath] }] }, { 'X-JusttPrint-Pictures': 'url' });
    assert.strictEqual(batch.result.thumbnail, `${addressOf(PNG)}::${GIF}`);
  } finally {
    server.close();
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
    database.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
