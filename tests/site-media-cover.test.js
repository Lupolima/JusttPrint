'use strict';

// The site's cover is the model's main picture (src/server/site-media.js): saved first, and the
// folder's cover, also when the site's gallery does not have it or is empty.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const siteMedia = require('../src/server/site-media');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const MW = 'https://makerworld.bblmw.com/m';

async function main() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-site-cover-')));
  database.db = new Database(path.join(tmp, 'test.db'));
  database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);

  const urls = (details) => siteMedia.mediaOf(details).map((m) => m.url);

  // --- What is listed ---
  // A cover the gallery does not have: first, with the URL's name.
  assert.deepStrictEqual(
    siteMedia.mediaOf({ cover: `${MW}/cover.jpg`, pictureFiles: [{ url: `${MW}/a.jpg`, name: 'Front.jpg' }] }),
    [
      { url: `${MW}/cover.jpg`, name: 'cover.jpg', kind: 'image' },
      { url: `${MW}/a.jpg`, name: 'Front.jpg', kind: 'image' }
    ],
    'a cover outside the gallery comes first'
  );
  // The cover is in the gallery (another size or query string): listed once, where the gallery has it.
  assert.deepStrictEqual(urls({ cover: `${MW}/b.jpg?x-oss-process=resize`, pictureFiles: [{ url: `${MW}/a.jpg` }, { url: `${MW}/b.jpg` }] }), [
    `${MW}/a.jpg`,
    `${MW}/b.jpg`
  ]);
  assert.deepStrictEqual(urls({ cover: 'https://media.printables.com/p/front.webp', pictures: ['https://media.printables.com/p/front.webp'] }), [
    'https://media.printables.com/p/front.webp'
  ]);
  // An empty gallery: only the cover.
  assert.deepStrictEqual(urls({ cover: `${MW}/cover.jpg`, pictures: [], pictureFiles: [] }), [`${MW}/cover.jpg`], 'empty gallery: the cover');
  // No cover: as before.
  assert.deepStrictEqual(urls({ cover: null, pictures: [`${MW}/a.jpg`] }), [`${MW}/a.jpg`]);
  assert.deepStrictEqual(urls({ pictures: [] }), []);
  // The cover counts towards the most pictures saved.
  const many = Array.from({ length: 45 }, (_, i) => ({ url: `${MW}/p${i}.jpg`, name: null }));
  const listed = urls({ cover: `${MW}/cover.jpg`, pictureFiles: many });
  assert.strictEqual(listed.length, 40, 'at most 40 pictures, the cover included');
  assert.strictEqual(listed[0], `${MW}/cover.jpg`);

  // --- Saved into the folder ---
  const answer = (url) => {
    const response = new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  const fetchImpl = async (url) => answer(url);
  const coverOf = (folder) => database.db.prepare('SELECT cover FROM model_folders WHERE path = ?').get(folder).cover;
  const makeFolder = (name) => {
    const folder = path.join(tmp, 'lib', name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${name}.stl`), 'x');
    return folder;
  };
  const link = { site: 'makerworld' };

  // (a) Cover outside the gallery: saved first and made the folder's cover.
  const outside = makeFolder('Outside');
  let result = await siteMedia.saveSiteMedia(
    outside,
    link,
    { cover: `${MW}/cover.jpg`, pictureFiles: [{ url: `${MW}/a.jpg`, name: 'Front.jpg' }] },
    { fetchImpl }
  );
  assert.deepStrictEqual(result.saved, ['cover.jpg', 'Front.jpg']);
  assert.strictEqual(coverOf(outside), 'cover.jpg', "the site's cover is the folder's cover");

  // (b) Cover inside the gallery: no copy, and still the folder's cover.
  const inside = makeFolder('Inside');
  result = await siteMedia.saveSiteMedia(
    inside,
    link,
    { cover: `${MW}/b.jpg?w=300`, pictureFiles: [{ url: `${MW}/a.jpg` }, { url: `${MW}/b.jpg` }] },
    { fetchImpl }
  );
  assert.deepStrictEqual(result.saved, ['a.jpg', 'b.jpg'], 'no duplicate');
  assert.strictEqual(coverOf(inside), 'b.jpg');

  // (c) Empty gallery: only the cover.
  const empty = makeFolder('Empty');
  result = await siteMedia.saveSiteMedia(empty, link, { cover: `${MW}/cover.jpg`, pictures: [], pictureFiles: [] }, { fetchImpl });
  assert.deepStrictEqual(result.saved, ['cover.jpg']);
  assert.strictEqual(coverOf(empty), 'cover.jpg');

  // (d) No cover: the gallery as before, its first picture the folder's cover.
  const none = makeFolder('None');
  result = await siteMedia.saveSiteMedia(none, link, { cover: null, pictureFiles: [{ url: `${MW}/a.jpg` }, { url: `${MW}/b.jpg` }] }, { fetchImpl });
  assert.deepStrictEqual(result.saved, ['a.jpg', 'b.jpg']);
  assert.strictEqual(coverOf(none), 'a.jpg');

  // The cover goes through the same checks: another host is not downloaded.
  const foreign = makeFolder('Foreign');
  result = await siteMedia.saveSiteMedia(foreign, link, { cover: 'https://ads.example.com/cover.jpg', pictures: [] }, { fetchImpl });
  assert.deepStrictEqual(result.saved, []);
  assert.strictEqual(result.failed.length, 1);
  assert.match(result.failed[0], /Not downloaded from/);

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('site-media-cover: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
