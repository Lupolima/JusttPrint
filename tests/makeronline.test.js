'use strict';

// MakerOnline links: recognized in pasted text, details from its API (name, designer, license, tags,
// pictures and the files by name), added as online models, never downloaded (its downloads ask for a
// captcha): the files are added by hand, as with Cults. No network: a fake MakerOnline answers;
// every name, number and address here is made up.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const { findModelLinks, isAllowedImageUrl, linkKey, parseModelLink } = require('../src/core/link-import');
const { importLink } = require('../src/server/link-import');
const siteDetails = require('../src/server/site-details');
const siteMedia = require('../src/server/site-media');

const ID = '900123';
const LINK = `https://www.makeronline.com/en/model/Caixa%20de%20Exemplo/${ID}.html?trackModuleType=home`;
const KEPT = `https://www.makeronline.com/en/model/Caixa%20de%20Exemplo/${ID}.html`;
const PIC = (n) => `https://cdn-acop.makeronline.com/asop/exemplo/foto${n}.png`;

const MOLD = {
  id: Number(ID),
  title: 'Caixa de Exemplo',
  desc: '<p>Uma caixa.</p><p>Vídeo: https://youtu.be/abcdefghijk</p>',
  tags: ['caixa', 'presente'],
  categories: [
    { id: 1, name: 'Casa', level: 1 },
    { id: 2, name: 'Festas', level: 2 }
  ],
  category_nav: 'Casa/Festas',
  images: [
    { url: PIC(2), thumbnail_url: 'https://acop-prod.s3.us-east-2.amazonaws.com/asop/exemplo/foto2.png', is_main: 0 },
    { url: PIC(1), thumbnail_url: 'https://acop-prod.s3.us-east-2.amazonaws.com/asop/exemplo/foto1.png', is_main: 1 }
  ],
  files: [{ file_name: 'caixa.stl', file_size: 1234, key: 'k1', file_id: 11 }],
  print_profiles: [{ id: 5, title: 'Perfil', files: [{ file_name: 'Caixa.3mf', key: 'k2', file_id: 12 }] }],
  license: 8,
  user_display_name: 'Designer Exemplo',
  user_name: 'designerexemplo',
  like_num: 47,
  download_num: 244,
  view_num: 1000,
  collect_num: 53,
  publish_time: '2026-01-02 03:04:05',
  mold_update_time: '2026-01-03 03:04:05'
};

async function main() {
  // --- Links ---
  const link = parseModelLink(LINK);
  assert.deepStrictEqual(link, { site: 'makeronline', id: ID, url: KEPT, slug: 'Caixa de Exemplo' }, 'kept as pasted, without what follows "?"');
  assert.strictEqual(
    linkKey(parseModelLink(`makeronline.com/model/outro-titulo/${ID}.html`)),
    `makeronline:${ID}`,
    'the number is the model, whatever the title'
  );
  assert.strictEqual(parseModelLink('https://www.makeronline.com/en/model/x/0.html'), null);
  assert.strictEqual(parseModelLink('https://www.makeronline.com/en/models'), null);
  assert.deepStrictEqual(
    findModelLinks(`veja makeronline.com/pt/model/Algo/${ID}.html.`).links.map((l) => [l.site, l.id]),
    [['makeronline', ID]]
  );
  assert.ok(isAllowedImageUrl(PIC(1)), "MakerOnline's pictures can be the model's picture");

  // --- A fake MakerOnline ---
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-makeronline-')));
  const library = path.join(tmp, 'library');
  fs.mkdirSync(library);
  database.db = new Database(path.join(tmp, 'test.db'));
  database.db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, title TEXT, designer TEXT, license TEXT, source TEXT, notes TEXT,
      rating INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0, print_status TEXT DEFAULT 'unprinted', printed INTEGER, print_count INTEGER DEFAULT 0, last_printed_at TEXT, thumbnail TEXT, partOf INTEGER);
    CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE);`);
  database.db.prepare("INSERT INTO settings (key, value) VALUES ('stlHomeDirectories', ?)").run(JSON.stringify([library]));

  const calls = [];
  const web = async (url, options = {}) => {
    const u = new URL(url);
    calls.push(`${u.hostname}${u.pathname}${u.search}`);
    if (u.hostname === 'www.makeronline.com' && u.pathname === '/api/mold/detail') {
      if (u.searchParams.get('id') === ID) return new Response(JSON.stringify({ code: 0, message: 'ok', data: MOLD }));
      return new Response(JSON.stringify({ code: 404, message: 'not found', data: {} }));
    }
    if (u.hostname === 'cdn-acop.makeronline.com')
      return new Response(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), { headers: { 'content-type': 'image/png' } });
    throw new Error(`unexpected fetch ${url} ${options.method || ''}`);
  };

  // --- Add Links with "Download the files": the online model, and how to add the files ---
  const saved = [];
  const deps = {
    db: database.db,
    fetchImpl: web,
    download: () => assert.fail('MakerOnline is never downloaded'),
    downloadFiles: () => assert.fail('MakerOnline is never downloaded'),
    saveModel: async (m) => {
      saved.push(m);
      database.db
        .prepare('INSERT OR REPLACE INTO models (filePath, fileName, designer, license, source) VALUES (?, ?, ?, ?, ?)')
        .run(m.filePath, m.fileName, m.designer, m.license, m.source);
    },
    saveThumbnail: async (filePath, picture) => saved.push({ thumbnail: filePath, pictures: picture.split('::').length })
  };
  const added = await importLink(LINK, deps, { downloadFolder: library });
  assert.strictEqual(added.status, 'added');
  assert.strictEqual(
    added.warning,
    "Not downloaded: MakerOnline does not let JusttPrint download files. Download them on MakerOnline, then add them with Add Downloaded Files… in the model's details."
  );
  assert.deepStrictEqual(
    { ...saved[0], markAsNew: undefined },
    {
      filePath: `url::${KEPT}`,
      fileName: 'Caixa de Exemplo',
      designer: 'Designer Exemplo',
      license: 'Standard Digital File License',
      source: KEPT,
      markAsNew: undefined
    }
  );
  assert.deepStrictEqual(saved[1], { thumbnail: `url::${KEPT}`, pictures: 2 }, 'the main picture first, the other as its gallery');
  assert.ok(
    calls.includes(`cdn-acop.makeronline.com/asop/exemplo/foto1.png?x-oss-process=image/resize,w_640`),
    'the main picture, made small by the image server'
  );
  assert.ok(!calls.some((c) => c.includes('/api/file/download')), 'no download is ever asked for (it needs a captcha)');
  assert.strictEqual((await importLink(LINK, deps, { downloadFolder: library })).status, 'exists', 'the same model again: nothing to do');
  assert.strictEqual((await importLink(`https://www.makeronline.com/en/model/x/9999.html`, deps)).status, 'missing', 'MakerOnline has no such model');

  // --- Details panel ---
  const result = await siteDetails.getDetails(KEPT, { fetchImpl: web });
  const details = result.details;
  assert.strictEqual(details.site, 'makeronline');
  assert.strictEqual(details.title, 'Caixa de Exemplo');
  assert.deepStrictEqual(details.designer, { name: 'Designer Exemplo', handle: 'designerexemplo', url: null });
  assert.strictEqual(details.license, 'Standard Digital File License', "the license's name, by its number");
  assert.deepStrictEqual(details.categories, ['Casa', 'Festas']);
  assert.deepStrictEqual(
    details.tags.map((t) => t.name),
    ['caixa', 'presente']
  );
  assert.strictEqual(details.description, 'Uma caixa.\nVídeo: https://youtu.be/abcdefghijk');
  assert.deepStrictEqual(details.videos, ['abcdefghijk']);
  assert.deepStrictEqual(details.pictures, [PIC(1), PIC(2)], 'the main picture first');
  assert.deepStrictEqual(
    details.files.map((f) => [f.name, f.size, f.model]),
    [
      ['caixa.stl', 1234, true],
      ['Caixa.3mf', 0, true]
    ],
    "the model's files and its print profiles' files, by name"
  );
  assert.deepStrictEqual(details.stats, { likes: 47, downloads: 244, views: 1000, collections: 53 });
  const tagsOfOnline = database.db
    .prepare('SELECT t.name FROM model_tags mt JOIN tags t ON t.id = mt.tag_id JOIN models m ON m.id = mt.model_id WHERE m.filePath = ? ORDER BY t.name')
    .all(`url::${KEPT}`)
    .map((r) => r.name);
  assert.deepStrictEqual(tagsOfOnline, ['caixa', 'presente'], "the site's tags became the online model's");

  // --- Add Downloaded Files…: the model's folder is made for the files added by hand ---
  const prepared = await siteDetails.prepareManualFolder({ url: KEPT, folder: library });
  assert.strictEqual(prepared.folder, path.join(library, 'Caixa de Exemplo'));
  assert.ok(fs.statSync(prepared.folder).isDirectory());
  // Its pictures go into the folder (only from MakerOnline's own image servers).
  assert.ok(siteMedia.allowedHost('makeronline')(PIC(1)));
  assert.ok(siteMedia.allowedHost('makeronline')('https://acop-prod.s3.us-east-2.amazonaws.com/asop/x.png'));
  assert.ok(!siteMedia.allowedHost('makeronline')('https://elsewhere.example/x.png'));
  const media = await siteMedia.saveSiteMedia(prepared.folder, parseModelLink(KEPT), details, { fetchImpl: web });
  assert.strictEqual(media.saved.length, 2, JSON.stringify(media));

  console.log('makeronline tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
