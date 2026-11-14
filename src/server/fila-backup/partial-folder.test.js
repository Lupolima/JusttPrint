'use strict';

// Local 23: a model folder that holds only an interrupted download's hidden ".part" file is reused,
// so a restart in the middle of a first download does not leave a "Name (2)" next to it.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// The app's data go to a temporary folder, never to the real user folder.
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-partial-')));
process.env.JUSTTPRINT_USER_DATA = path.join(tmp, 'app');
const Database = require('better-sqlite3');
const { zipSync, strToU8 } = require('fflate');
const database = require('../../core/database');
const account = require('../makerworld-account');
const siteDetails = require('../site-details');

const URL_ = 'https://makerworld.com/en/models/900001';
const TITLE = 'Example Spool Holder';
const PART = '.justtprint-0123456789ab.part';

/** A design answer shaped like MakerWorld's, trimmed to what the download reads. */
const design = {
  id: 900001,
  title: TITLE,
  titleTranslated: TITLE,
  summary: '',
  license: 'BY',
  tags: [],
  categories: [],
  designCreator: { name: 'Someone', handle: 'someone' },
  defaultInstanceId: 2,
  instances: [{ id: 2, title: 'Default', extention: { modelInfo: { plates: [] } } }]
};

async function main() {
  database.db = new Database(path.join(tmp, 'test.db'));
  database.db.exec(
    "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT); CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, license TEXT, source TEXT, notes TEXT, rating INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0, print_status TEXT DEFAULT 'unprinted', printed INTEGER, print_count INTEGER DEFAULT 0, last_printed_at TEXT, thumbnail TEXT); CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id)); CREATE TABLE collection_models (collection_id INTEGER, model_id INTEGER, added_at TEXT, PRIMARY KEY (collection_id, model_id)); CREATE TABLE print_events (id INTEGER PRIMARY KEY, model_id INTEGER); CREATE TABLE share_links (token TEXT PRIMARY KEY, kind TEXT, target_id INTEGER)"
  );
  database.db.prepare("INSERT INTO settings (key, value) VALUES ('makerWorldTranslation', 'free')").run();

  // Sign in with a fake login service (the download needs a token).
  const bambu = async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    const json = (status, value) => new Response(JSON.stringify(value), { status });
    if (url.endsWith('/user/login'))
      return body.password ? json(200, { loginType: 'verifyCode' }) : json(200, { accessToken: 'ACCESS', refreshToken: 'REFRESH', expiresIn: 7776000 });
    if (url.endsWith('/sendemail/code')) return json(200, {});
    if (url.endsWith('/my/preference')) return json(200, { name: 'Maker' });
    throw new Error(`unexpected ${url}`);
  };
  await account.signIn({ account: 'a@exemplo.invalid', password: 'x' }, bambu);
  await account.signIn({ account: 'a@exemplo.invalid', code: '123456' }, bambu);

  const threeMf = Buffer.from(zipSync({ '3D/3dmodel.model': strToU8('<model/>') }));
  const world = async (url) => {
    const u = new URL(url);
    if (u.pathname === '/api/v1/design-service/design/900001') return new Response(JSON.stringify(design));
    if (u.hostname === 'api.bambulab.com' && /^\/v1\/design-service\/instance\/2\/f3mf$/.test(u.pathname))
      return new Response(JSON.stringify({ name: 'Default.3mf', url: 'https://makerworld.bblmw.com/files/p.3mf' }));
    if (u.hostname === 'makerworld.bblmw.com' && u.pathname === '/files/p.3mf')
      return new Response(threeMf, { headers: { 'content-length': String(threeMf.length) } });
    throw new Error(`unexpected fetch ${url}`);
  };

  const library = path.join(tmp, 'library');
  fs.mkdirSync(library);
  database.db.prepare("INSERT INTO settings (key, value) VALUES ('stlHomeDirectories', ?)").run(JSON.stringify([library]));
  // The scan is stubbed: it adds the files it finds the way a scan would.
  const stlHome = require('../stl-home');
  stlHome.scanUploadedFolder = async (folder) => {
    for (const name of fs.readdirSync(folder)) {
      database.db.prepare("INSERT OR IGNORE INTO models (filePath, fileName, designer) VALUES (?, ?, 'Unknown')").run(path.join(folder, name), name);
    }
    return 0;
  };
  siteDetails.setProfileGap(0);

  /** The folder an earlier, interrupted download left: a registered model folder holding only `name`. */
  const interrupted = (folderName, name, ageMs) => {
    const folder = path.join(library, folderName);
    fs.mkdirSync(folder);
    require('../model-folders').register(folder);
    const file = path.join(folder, name);
    fs.writeFileSync(file, 'half');
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
    return folder;
  };
  const clear = () => {
    for (const name of fs.readdirSync(library)) fs.rmSync(path.join(library, name), { recursive: true, force: true });
    database.db.prepare('DELETE FROM site_files').run();
    database.db.prepare('DELETE FROM models').run();
  };

  // (a) + (b): an old .part is reused and swept away; no "Name (2)".
  const stale = interrupted(TITLE, PART, 60 * 60 * 1000);
  const first = await siteDetails.download({ url: URL_, folder: library, profileId: '2' }, { fetchImpl: world });
  assert.strictEqual(first.folder, stale, 'the folder with only a .part file is reused');
  assert.ok(!fs.existsSync(path.join(library, `${TITLE} (2)`)), 'no "Name (2)" is made');
  assert.ok(!fs.existsSync(path.join(stale, PART)), 'a .part file older than 10 minutes is deleted');
  assert.strictEqual(first.saved.length, 1, 'the profile is downloaded into it');

  // (c): a .part file written after this process started (a download that may be running) is kept.
  clear();
  const fresh = interrupted(TITLE, PART, 0);
  const second = await siteDetails.download({ url: URL_, folder: library, profileId: '2' }, { fetchImpl: world });
  assert.strictEqual(second.folder, fresh, 'the folder is reused');
  assert.ok(fs.existsSync(path.join(fresh, PART)), 'a .part file newer than the process start stays');

  // (c2): written a few minutes ago but before this process started (a restart): no download of
  // before the restart can be alive, so it is deleted.
  clear();
  const before = interrupted(TITLE, PART, 3 * 60 * 1000);
  const restarted = await siteDetails.download({ url: URL_, folder: library, profileId: '2' }, { fetchImpl: world });
  assert.strictEqual(restarted.folder, before, 'the folder is reused');
  assert.ok(!fs.existsSync(path.join(before, PART)), 'a .part file from before the process started is deleted');

  // (d): a folder with a real file in it still gets "Name (2)" (the author wants that).
  clear();
  interrupted(TITLE, 'Something.stl', 0);
  const third = await siteDetails.download({ url: URL_, folder: library, profileId: '2' }, { fetchImpl: world });
  assert.strictEqual(path.basename(third.folder), `${TITLE} (2)`, 'a folder with a real file is not reused');

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('partial-folder tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
