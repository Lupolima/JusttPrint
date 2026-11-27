'use strict';

// Pictures from sites that send them as application/octet-stream under a URL without an
// extension (src/server/picture-sniff.js, model-folders.js saveFromSite): the first bytes give the
// type. And a cover that cannot be made while the thumbnail renderer is away says so
// (model-folders.js coverImage), instead of blaming the picture's type.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const mf = require('../src/server/model-folders');
const { pictureExtension } = require('../src/server/picture-sniff');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'latin1');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x1a, 0, 0, 0]), Buffer.from('WEBPVP8L'), Buffer.alloc(8)]);
const AVIF = Buffer.concat([Buffer.from([0, 0, 0, 0x1c]), Buffer.from('ftypavif'), Buffer.from([0, 0, 0, 0]), Buffer.from('avifmif1miaf')]);
const BMP = Buffer.concat([Buffer.from('BM'), Buffer.alloc(30)]);

async function main() {
  // --- The first bytes ---
  assert.strictEqual(pictureExtension(PNG), '.png');
  assert.strictEqual(pictureExtension(JPEG), '.jpg');
  assert.strictEqual(pictureExtension(GIF), '.gif');
  assert.strictEqual(pictureExtension(Buffer.from('GIF87a\x01\x00\x01\x00\x00\x00\x00', 'latin1')), '.gif');
  assert.strictEqual(pictureExtension(WEBP), '.webp');
  assert.strictEqual(pictureExtension(AVIF), '.avif');
  assert.strictEqual(pictureExtension(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypavis')])), '.avif', 'an AVIF sequence');
  assert.strictEqual(pictureExtension(Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom')])), null, 'an MP4 is not a picture');
  assert.strictEqual(pictureExtension(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE')])), null, 'a WAV is not a picture');
  assert.strictEqual(pictureExtension(BMP), null, 'BMP is not guessed (two letters say too little)');
  assert.strictEqual(pictureExtension(Buffer.from('<html><body>')), null);
  assert.strictEqual(pictureExtension(Buffer.from('PK\x03\x04', 'latin1')), null);
  assert.strictEqual(pictureExtension(Buffer.alloc(0)), null);
  assert.strictEqual(pictureExtension(Buffer.from([0x89, 0x50])), null, 'too short');

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-site-picture-')));
  database.db = new Database(path.join(tmp, 'test.db'));
  database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
  const lib = path.join(tmp, 'lib');
  fs.mkdirSync(lib);
  const folder = mf.makeFolder(lib, 'Robot');

  // --- Downloads sent as octet-stream, under URLs without an extension ---
  const bodies = {
    png: PNG,
    jpg: JPEG,
    gif: GIF,
    webp: WEBP,
    avif: AVIF,
    page: Buffer.from('<html>not found</html>'),
    zip: Buffer.from('PK\x03\x04rest', 'latin1')
  };
  const fetchImpl = async (url) => {
    const key = url.split('/').pop().split('-')[0];
    const type = key === 'jpg' ? 'binary/octet-stream' : 'application/octet-stream';
    const response = new Response(bodies[key], { status: 200, headers: { 'content-type': type } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  const host = () => true;
  assert.strictEqual(await mf.saveFromSite(folder, 'https://media.example.com/f/png-1', 'Cover', { fetchImpl, allowedHost: host, kind: 'image' }), 'Cover.png');
  assert.strictEqual(
    await mf.saveFromSite(folder, 'https://media.example.com/f/jpg-1', null, { fetchImpl, allowedHost: host }),
    'jpg-1.jpg',
    'binary/octet-stream too'
  );
  assert.strictEqual(await mf.saveFromSite(folder, 'https://media.example.com/f/gif-1', 'Spin', { fetchImpl, allowedHost: host }), 'Spin.gif');
  assert.strictEqual(await mf.saveFromSite(folder, 'https://media.example.com/f/webp-1', 'Side', { fetchImpl, allowedHost: host }), 'Side.webp');
  assert.strictEqual(await mf.saveFromSite(folder, 'https://media.example.com/f/avif-1', 'Top', { fetchImpl, allowedHost: host }), 'Top.avif');
  assert.ok(fs.readFileSync(path.join(folder, 'image', 'Cover.png')).equals(PNG), 'the bytes are saved as they came');
  assert.strictEqual(
    database.db.prepare('SELECT file_name FROM model_folder_sources WHERE url = ?').get('https://media.example.com/f/png-1').file_name,
    'image/Cover.png'
  );
  assert.strictEqual(await mf.saveFromSite(folder, 'https://media.example.com/f/png-1', 'Cover', { fetchImpl, allowedHost: host }), null, 'not twice');
  // Anything else sent as octet-stream without an extension is still refused, and nothing is left behind.
  await assert.rejects(
    mf.saveFromSite(folder, 'https://media.example.com/f/page-1', null, { fetchImpl, allowedHost: host }),
    /Not a picture, video or document \(application\/octet-stream\)/
  );
  await assert.rejects(
    mf.saveFromSite(folder, 'https://media.example.com/f/zip-1', 'Pack', { fetchImpl, allowedHost: host }),
    /Not a picture, video or document/
  );
  assert.deepStrictEqual(fs.readdirSync(path.join(folder, 'image')).sort(), ['Cover.png', 'Side.webp', 'Spin.gif', 'Top.avif', 'jpg-1.jpg']);

  // --- A cover while the renderer is away ---
  // Larger than the grid can show as it is (model-folders.js COVER_MAX_RAW_CHARS): it has to be made smaller.
  const big = Buffer.concat([PNG, Buffer.alloc(3_200_000)]);
  fs.writeFileSync(path.join(folder, 'image', 'big.png'), big);
  fs.writeFileSync(path.join(folder, 'model.stl'), 'x');
  database.db.prepare('INSERT INTO models (filePath, fileName, thumbnail) VALUES (?, ?, ?)').run(path.join(folder, 'model.stl'), 'model.stl', null);
  const noRenderer = async () => null;
  await assert.rejects(mf.setCover(folder, 'big.png', { resize: noRenderer }), (error) => {
    assert.match(error.message, /thumbnail renderer \(Chromium\) is not available/);
    assert.doesNotMatch(error.message, /browsers do not show/);
    return true;
  });
  await assert.rejects(
    mf.setCover(folder, 'big.png', {
      resize: async () => {
        throw new Error('The source image cannot be decoded.');
      }
    }),
    (error) => {
      assert.match(error.message, /big\.png cannot be a cover: it could not be made smaller \(The source image cannot be decoded\.\)/);
      return true;
    }
  );
  assert.strictEqual(mf.getMedia(folder).cover, null, 'no cover was set');
  // A small picture is used as it is when the renderer is away (as before).
  await mf.setCover(folder, 'Cover.png', { resize: noRenderer });
  assert.strictEqual(mf.getMedia(folder).cover, 'Cover.png');
  // A type browsers do not show keeps its message.
  fs.writeFileSync(path.join(folder, 'image', 'scan.tif'), 'tiff');
  await assert.rejects(mf.setCover(folder, 'scan.tif', { resize: noRenderer }), /browsers do not show \.tif pictures/);

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('site-picture-type tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
