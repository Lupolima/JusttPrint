'use strict';

// Creality Cloud links: recognized in pasted text, details read from the model page (Nuxt data), the
// files listed by its API, the sign-in (email and password, the token never leaves the server) and
// downloads with it through site-files.js, as Add Links and the details panel do. No network: a fake
// Creality Cloud answers; every name, number and address here is made up.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const database = require('../src/core/database');
const { findModelLinks, linkKey, parseModelLink, isAllowedImageUrl } = require('../src/core/link-import');
const { nuxtData, crealityModel } = require('../src/core/creality');
const account = require('../src/server/creality-account');
const creality = require('../src/server/creality');
const siteFiles = require('../src/server/site-files');
const siteDetails = require('../src/server/site-details');
const { importLink, checkLinks } = require('../src/server/link-import');
const { SECRET_SETTING_KEYS } = require('../src/server/server-auth');

const MODEL_ID = '6a0000000000000000000001';
const PROFILE_ID = '6a0000000000000000000002';
const SLUG = 'exemplo-de-modelo';
const LINK = `https://www.crealitycloud.com/pt-BR/model-detail/${SLUG}?profileId=${PROFILE_ID}`;
const CANONICAL = `https://www.crealitycloud.com/model-detail/${SLUG}`;
const PIC = (n) => `https://pic2-cdn.creality.com/crealityCloud/common/foto${n}.webp`;

/**
 * A value as Nuxt's devalue writes it: one flat array, objects and arrays naming their values by
 * index, and `{ $wrap, value }` written as [wrapper, index] (Vue's reactive state).
 */
function devalue(value) {
  const out = [];
  const put = (v) => {
    const i = out.length;
    out.push(null);
    if (v === undefined) return -1;
    if (v === null || typeof v !== 'object') out[i] = v;
    else if (v.$wrap) out[i] = [v.$wrap, put(v.value)];
    else if (Array.isArray(v)) out[i] = v.map(put);
    else out[i] = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, put(x)]));
    return i;
  };
  put(value);
  return out;
}

const GROUP = {
  id: MODEL_ID,
  groupName: 'Exemplo de Modelo',
  groupDesc:
    '<p>Primeira linha.</p><p>Veja https://www.youtube.com/watch?v=abcdefghijk</p><div class="editor-boost" contenteditable="false">\n<div class="boost-left">\n<div class="boots-title">Boost Me</div>\n<div>Want more?</div>\n</div>\n<div class="edit-boost-btn">\n<div class="icon-boost"></div>\nBoost</div>\n</div>\n<p></p>',
  license: 'CC BY-NC',
  categories: [{ id: '1', name: 'Arte', enName: 'Art' }],
  categoryName: 'Arte',
  tags: [{ id: '', name: 'vaso', alias: 'vaso' }, { name: 'decoração' }],
  covers: [{ url: PIC(1) }, { url: PIC(2) }],
  pcCovers: [{ url: PIC(3) }],
  userInfo: { nickName: 'Designer Exemplo', userAlias: 'designer-exemplo' },
  isPay: false,
  totalPrice: 0,
  createTime: 1790000000,
  lastSharedTime: 1790100000,
  downloadCount: 40,
  likeCount: 17,
  pv: 300,
  collectionCount: 5,
  commentCount: 1
};
const PROFILE = { id: PROFILE_ID, name: 'Exemplo de Modelo', secondName: '3 Plates', size: 2000, printerName: 'K2 Plus', plateCount: 3 };

function page(group = GROUP, slug = SLUG) {
  const data = {
    $wrap: 'ShallowReactive',
    value: { [`model-info_${slug}`]: { code: 0, result: { groupItem: group } }, [`3mf-list_${group.id}`]: { list: [PROFILE] } }
  };
  const json = JSON.stringify(devalue({ $wrap: 'ShallowReactive', value: { data, state: {}, serverRendered: true } }));
  return `<!DOCTYPE html><html><head></head><body><div id="__nuxt"></div><script type="application/json" data-nuxt-data="nuxt-app" data-ssr="true" id="__NUXT_DATA__">${json}</script></body></html>`;
}

async function main() {
  // --- Links ---
  const link = parseModelLink(LINK);
  assert.deepStrictEqual(link, { site: 'creality', id: SLUG, url: CANONICAL, slug: SLUG }, 'the page without a language, the profile left out');
  assert.strictEqual(linkKey(parseModelLink(`crealitycloud.com/en/model-detail/${SLUG.toUpperCase()}/`)), `creality:${SLUG}`, 'any language, any case');
  assert.strictEqual(parseModelLink(`https://www.crealitycloud.com/model-detail/${MODEL_ID}`).slug, '', 'a model number in hex is not a name');
  assert.strictEqual(parseModelLink('https://www.crealitycloud.com/model-detail/'), null);
  assert.strictEqual(parseModelLink('https://www.crealitycloud.com/model-tags/vaso'), null);
  const found = findModelLinks(
    `olha isto: www.crealitycloud.com/pt-BR/model-detail/${SLUG}?profileId=${PROFILE_ID} e crealitycloud.com/model-detail/outro-modelo`
  );
  assert.deepStrictEqual(
    found.links.map((l) => [l.site, l.id, l.profileId]),
    [
      ['creality', SLUG, PROFILE_ID],
      ['creality', 'outro-modelo', null]
    ],
    'found in text, with the print profile the link names'
  );
  assert.ok(isAllowedImageUrl(PIC(1)), "Creality's pictures can be the model's picture");

  // --- The page's Nuxt data ---
  assert.strictEqual(nuxtData('<html></html>'), null);
  assert.strictEqual(nuxtData('<script id="__NUXT_DATA__" type="application/json">{not json</script>'), null);
  const model = crealityModel(page(), SLUG);
  assert.strictEqual(model.group.groupName, 'Exemplo de Modelo', 'the model, through the reactive wrappers');
  assert.deepStrictEqual(model.profiles, [PROFILE]);
  assert.strictEqual(crealityModel(page().replace(/model-info_/g, 'other-info_'), SLUG), null, 'a page without the model');

  // --- A fake Creality Cloud ---
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-creality-')));
  const library = path.join(tmp, 'library');
  fs.mkdirSync(library);
  database.db = new Database(path.join(tmp, 'test.db'));
  database.db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, title TEXT, designer TEXT, license TEXT, source TEXT, notes TEXT,
      rating INTEGER DEFAULT 0, favorite INTEGER DEFAULT 0, print_status TEXT DEFAULT 'unprinted', printed INTEGER, print_count INTEGER DEFAULT 0, last_printed_at TEXT, thumbnail TEXT, partOf INTEGER);
    CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT UNIQUE);`);
  database.db.prepare("INSERT INTO settings (key, value) VALUES ('stlHomeDirectories', ?)").run(JSON.stringify([library]));
  require('../src/server/stl-home').scanUploadedFolder = async (folder) => {
    for (const name of fs.readdirSync(folder)) {
      database.db.prepare("INSERT OR IGNORE INTO models (filePath, fileName, designer) VALUES (?, ?, 'Unknown')").run(path.join(folder, name), name);
    }
    return 0;
  };
  siteFiles.setFileGap(0);

  const calls = [];
  let group = GROUP;
  /** What the download API answers next: 'ok', 'expired', 'later', 'expired-files' (only the model's files), 'other-file' (a link for another file), 'no-file-id' (one link naming no file) or 'elsewhere'. */
  let downloads = 'ok';
  const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  const web = async (url, options = {}) => {
    const u = new URL(url);
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ at: `${u.hostname}${u.pathname}`, headers: options.headers || {}, body });
    if (u.hostname === 'id.creality.com' && u.pathname === '/api/cxy/account/v2/loginV2') {
      if (options.headers.__CXY_APP_ID_ !== 'creality_account') return json({ code: 1, msg: 'Invalid Parameter' });
      if (body.password !== 'senha-certa') return json({ code: 2, msg: 'Incorrect account or password' });
      return json({ code: 0, msg: 'ok', result: { token: 'T'.repeat(64), user_info: { userId: 4242, nickName: 'Conta Exemplo' }, type: 2 } });
    }
    if (u.hostname === 'www.crealitycloud.com' && u.pathname === `/model-detail/${SLUG}`) return new Response(page(group));
    if (u.hostname === 'www.crealitycloud.com' && u.pathname.startsWith('/model-detail/')) return new Response('<html>not here</html>', { status: 404 });
    if (u.hostname === 'www.crealitycloud.com' && u.pathname === '/api/cxy/v3/model/fileListPage') {
      return json({
        code: 0,
        result: {
          count: 2,
          list: [
            { id: 'f1', fileName: 'Peça Original', fileFormat: '.3mf', fileSize: 300, isPay: false },
            { id: 'f2', fileName: 'foto.png', fileFormat: '.png', fileSize: 10, isPay: false }
          ]
        }
      });
    }
    if (u.hostname === 'www.crealitycloud.com' && /\/(3mfDownload|memberDownload)$/.test(u.pathname)) {
      if (options.headers.__CXY_TOKEN_ !== 'T'.repeat(64) || options.headers.__CXY_UID_ !== '4242') return json({ code: 4, msg: 'Invalid Token' });
      if (downloads === 'expired') return json({ code: 4, msg: 'Invalid Token' });
      if (downloads === 'later' && u.pathname.endsWith('memberDownload')) return json({ code: 1000045, msg: '' });
      if (downloads === 'expired-files' && u.pathname.endsWith('memberDownload')) return json({ code: 4, msg: 'Invalid Token' });
      if (downloads === 'no-file-id')
        return json({
          code: 0,
          result: { downloadUrls: [{ url: 'https://exemplo-bucket.oss-us-east-1.aliyuncs.com/sem-id.3mf?Expires=1&OSSAccessKeyId=x&Signature=y' }] }
        });
      if (downloads === 'other-file')
        return json({
          code: 0,
          result: {
            downloadUrls: [{ url: 'https://exemplo-bucket.oss-us-east-1.aliyuncs.com/outro.3mf?Expires=1&OSSAccessKeyId=x&Signature=y', fileId: 'f9' }]
          }
        });
      if (downloads === 'elsewhere') return json({ code: 0, result: { downloadUrls: [{ url: 'https://elsewhere.example/f1.3mf', fileId: body.fileIds[0] }] } });
      // Signed links, with "&" written as & in the answer's text (it must be read from the JSON).
      const signed = (name) => `https://exemplo-bucket.oss-us-east-1.aliyuncs.com/${name}?Expires=1\\u0026OSSAccessKeyId=x\\u0026Signature=y`;
      const text = u.pathname.endsWith('3mfDownload')
        ? `{"code":0,"msg":"ok","result":{"downloadUrl":"${signed(`perfil-${body.id}.3mf`)}"}}`
        : `{"code":0,"msg":"ok","result":{"downloadUrls":[{"fileName":"Peça Original","url":"${signed(`arquivo-${body.fileIds[0]}.3mf`)}","fileId":"${body.fileIds[0]}"}]}}`;
      return new Response(text, { headers: { 'content-type': 'application/json' } });
    }
    if (u.hostname === 'exemplo-bucket.oss-us-east-1.aliyuncs.com') {
      if (u.search !== '?Expires=1&OSSAccessKeyId=x&Signature=y') return new Response('<Error>AccessDenied</Error>', { status: 403 });
      return new Response(`PK fake 3mf ${u.pathname}`);
    }
    if (u.hostname === 'pic2-cdn.creality.com') return new Response(Buffer.from('RIFF\0\0\0\0WEBPVP8 '), { headers: { 'content-type': 'image/webp' } });
    throw new Error(`unexpected fetch ${url}`);
  };

  // --- Sign-in ---
  assert.ok(SECRET_SETTING_KEYS.has('crealityAccount'), 'the sign-in is never readable through the settings API');
  assert.deepStrictEqual(account.status(), { signedIn: false, account: null, name: null, expired: false });
  await assert.rejects(account.signIn({ account: 'conta@exemplo.invalid', password: 'errada' }, web), /did not sign you in: Incorrect account or password/);
  await assert.rejects(account.signIn({ account: '', password: 'x' }, web), /email/);
  const signedIn = await account.signIn({ account: ' conta@exemplo.invalid ', password: 'senha-certa' }, web);
  assert.deepStrictEqual(
    signedIn,
    { signedIn: true, account: 'conta@exemplo.invalid', name: 'Conta Exemplo', expired: false },
    'the status says who, never the token'
  );
  assert.ok(!JSON.stringify(signedIn).includes('TTTT'));
  const login = calls.filter((c) => c.at === 'id.creality.com/api/cxy/account/v2/loginV2').pop();
  assert.deepStrictEqual(login.body, { type: 2, account: 'conta@exemplo.invalid', password: 'senha-certa' }, 'type 2: by email');
  for (const name of [
    '__CXY_APP_ID_',
    '__CXY_PLATFORM_',
    '__CXY_APP_VER_',
    '__CXY_OS_VER_',
    '__CXY_APP_CH_',
    '__CXY_TIMEZONE_',
    '__CXY_DUID_',
    '__CXY_REQUESTID_',
    '__CXY_OS_LANG_'
  ])
    assert.ok(login.headers[name] !== undefined && login.headers[name] !== '', `the sign-in sends ${name}`);
  const deviceId = login.headers.__CXY_DUID_;
  // Signing in again, three hours behind UTC: the time zone goes in seconds east of UTC, as Creality's website sends it.
  const offset = Date.prototype.getTimezoneOffset;
  Date.prototype.getTimezoneOffset = () => 180;
  try {
    await account.signIn({ account: 'conta@exemplo.invalid', password: 'senha-certa' }, web);
  } finally {
    Date.prototype.getTimezoneOffset = offset;
  }
  const again = calls.filter((c) => c.at === 'id.creality.com/api/cxy/account/v2/loginV2').pop();
  assert.strictEqual(again.headers.__CXY_DUID_, deviceId, 'the same device id when signing in again');
  assert.notStrictEqual(again.headers.__CXY_REQUESTID_, login.headers.__CXY_REQUESTID_, 'a new request id each time');
  assert.strictEqual(again.headers.__CXY_TIMEZONE_, '-10800');
  account.signOut();
  assert.strictEqual(account.authHeaders(), null, 'after Sign Out downloads ask for a sign-in');
  assert.strictEqual(database.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'crealityAccount'").get().n, 0, 'nothing kept after Sign Out');

  // --- Files: the print profiles, then the model's files (a name without its extension gets it) ---
  const files = await siteFiles.listFiles(LINK, web);
  assert.deepStrictEqual(
    files.map((f) => [f.id, f.name, f.kind, f.model]),
    [
      [`3mf:${PROFILE_ID}`, 'Exemplo de Modelo - 3 Plates.3mf', '3mf', true],
      ['f1', 'Peça Original.3mf', '3mf', true],
      ['f2', 'foto.png', 'png', false]
    ]
  );
  const list = calls.find((c) => c.at === 'www.crealitycloud.com/api/cxy/v3/model/fileListPage');
  assert.deepStrictEqual(list.body, { modelId: MODEL_ID, page: 1, pageSize: 50 });
  assert.strictEqual(list.headers.__CXY_PLATFORM_, '6');

  // --- Details panel ---
  creality.forgetPages();
  const details = await creality.modelDetails(link, web);
  assert.strictEqual(details.site, 'creality');
  assert.strictEqual(details.title, 'Exemplo de Modelo');
  assert.deepStrictEqual(details.designer, {
    name: 'Designer Exemplo',
    handle: 'designer-exemplo',
    url: 'https://www.crealitycloud.com/user/@designer-exemplo'
  });
  assert.strictEqual(details.license, 'CC BY-NC');
  assert.deepStrictEqual(details.categories, ['Art']);
  assert.deepStrictEqual(
    details.tags.map((t) => t.name),
    ['vaso', 'decoração']
  );
  assert.strictEqual(
    details.description,
    'Primeira linha.\nVeja https://www.youtube.com/watch?v=abcdefghijk',
    "the site's Boost box is not the designer's text"
  );
  assert.deepStrictEqual(details.videos, ['abcdefghijk']);
  assert.deepStrictEqual(details.pictures, [PIC(1), PIC(2), PIC(3)]);
  assert.strictEqual(details.created, new Date(1790000000 * 1000).toISOString());
  assert.deepStrictEqual(details.stats, { likes: 17, downloads: 40, views: 300, collections: 5, comments: 1 });
  assert.strictEqual(details.files.length, 3);
  assert.strictEqual(await creality.modelDetails(parseModelLink('https://www.crealitycloud.com/model-detail/nao-existe'), web), null);

  // --- Add Links without a sign-in: the online model, and why it was not downloaded ---
  const saved = [];
  const deps = {
    db: database.db,
    fetchImpl: web,
    downloadFiles: (request, options) => siteFiles.downloadFiles(request, { ...options, fetchImpl: web }),
    saveModel: async (m) => {
      saved.push(m);
      database.db
        .prepare('INSERT OR REPLACE INTO models (filePath, fileName, designer, license, source) VALUES (?, ?, ?, ?, ?)')
        .run(m.filePath, m.fileName, m.designer, m.license, m.source);
    },
    saveThumbnail: async (filePath, picture) => saved.push({ thumbnail: filePath, pictures: picture.split('::').length })
  };
  creality.forgetPages();
  const online = await importLink(LINK, deps, { downloadFolder: library });
  assert.strictEqual(online.status, 'added');
  assert.match(online.warning, /^Not downloaded: Sign in to Creality Cloud .* Added as an online model\.$/);
  assert.deepStrictEqual(
    { ...saved[0], markAsNew: undefined },
    { filePath: `url::${CANONICAL}`, fileName: 'Exemplo de Modelo', designer: 'Designer Exemplo', license: 'CC BY-NC', source: CANONICAL, markAsNew: undefined }
  );
  assert.deepStrictEqual(saved[1], { thumbnail: `url::${CANONICAL}`, pictures: 3 }, 'the cover and the other pictures as its gallery');
  const pictureCall = calls.find((c) => c.at.startsWith('pic2-cdn.creality.com'));
  assert.ok(pictureCall, 'a picture was read');
  assert.strictEqual(calls.filter((c) => /3mfDownload|memberDownload/.test(c.at)).length, 0, 'nothing asked of the download API without a sign-in');
  assert.strictEqual(checkLinks(database.db, LINK).links[0].existing.filePath, `url::${CANONICAL}`, 'the same link is now known');

  // --- Signed in: the online model becomes its files ---
  await account.signIn({ account: 'conta@exemplo.invalid', password: 'senha-certa' }, web);
  creality.forgetPages();
  const downloaded = await importLink(LINK, deps, { downloadFolder: library, fileIds: [`3mf:${PROFILE_ID}`, 'f1'] });
  assert.strictEqual(downloaded.status, 'downloaded', downloaded.warning || '');
  assert.deepStrictEqual(downloaded.saved.sort(), ['Exemplo de Modelo - 3 Plates.3mf', 'Peça Original.3mf']);
  const folder = downloaded.folder;
  assert.strictEqual(fs.readFileSync(path.join(folder, 'Peça Original.3mf'), 'utf8'), 'PK fake 3mf /arquivo-f1.3mf', 'the link read from the JSON (with "&")');
  const profileCall = calls.find((c) => c.at === 'www.crealitycloud.com/api/cxy/v3/model/3mfDownload');
  assert.deepStrictEqual(profileCall.body, { id: PROFILE_ID });
  assert.strictEqual(profileCall.headers.__CXY_PLATFORM_, '6');
  assert.strictEqual(profileCall.headers.__CXY_UID_, '4242');
  const fileCall = calls.find((c) => c.at === 'www.crealitycloud.com/api/cxy/v3/model/memberDownload');
  assert.deepStrictEqual(fileCall.body, { modelId: MODEL_ID, trailType: 1, fileIds: ['f1'] });
  assert.ok(!database.db.prepare('SELECT 1 FROM models WHERE filePath = ?').get(`url::${CANONICAL}`), 'the online model became the files');
  assert.strictEqual(
    path.dirname(checkLinks(database.db, LINK).links[0].existing.filePath),
    folder,
    'the link is known by its downloaded files (their source), so it is not added again'
  );
  assert.ok(fs.readdirSync(path.join(folder, 'image')).length >= 1, "the model's pictures went into its folder");

  // --- "Try later" keeps what was saved; an expired token marks the sign-in expired ---
  database.db.prepare('DELETE FROM site_files').run();
  downloads = 'later';
  creality.forgetPages();
  const later = await siteFiles.downloadFiles({ url: LINK, folder: library, fileIds: [`3mf:${PROFILE_ID}`, 'f1'] }, { fetchImpl: web });
  assert.match(later.warning, /it limits downloads\); try again later\. Not downloaded yet: Peça Original\.3mf/);
  database.db.prepare('DELETE FROM site_files').run();
  downloads = 'expired';
  await assert.rejects(
    siteFiles.downloadFiles({ url: LINK, folder: library, fileIds: ['f1'] }, { fetchImpl: web }),
    (error) => error.code === 'CREALITY_SIGN_IN' && /sign-in expired/.test(error.message)
  );
  assert.strictEqual(account.status().expired, true, 'shown as expired');
  assert.strictEqual(account.authHeaders(), null, 'and no more downloads are tried with it');
  await assert.rejects(siteFiles.downloadFiles({ url: LINK, folder: library }, { fetchImpl: web }), (error) => error.code === 'CREALITY_SIGN_IN');
  await account.signIn({ account: 'conta@exemplo.invalid', password: 'senha-certa' }, web);
  assert.strictEqual(account.status().expired, false, 'signing in again clears it');
  downloads = 'ok';

  // --- The backup queue: a model left with files missing ("try later", or the sign-in expiring partway)
  // keeps its online model, so the next round downloads the rest into the same folder ---
  const queueModels = () =>
    database.db
      .prepare('SELECT filePath FROM models')
      .all()
      .map((row) => row.filePath); // as actions.modelReferences
  for (const failure of ['later', 'expired-files']) {
    database.db.prepare('DELETE FROM models').run();
    database.db.prepare('DELETE FROM site_files').run();
    database.db.prepare('INSERT INTO models (filePath, fileName, source) VALUES (?, ?, ?)').run(`url::${CANONICAL}`, 'Exemplo de Modelo', CANONICAL);
    downloads = failure;
    creality.forgetPages();
    const first = await importLink(CANONICAL, deps, { downloadFolder: library }); // as the queue asks (actions.importLink)
    assert.strictEqual(first.status, 'downloaded', failure);
    assert.deepStrictEqual(first.saved, ['Exemplo de Modelo - 3 Plates.3mf'], failure);
    assert.match(first.warning, /Not downloaded yet: Peça Original\.3mf/, failure);
    assert.ok(queueModels().includes(`url::${CANONICAL}`), `${failure}: the online model stays while files are missing, so the queue tries it again`);
    if (failure === 'expired-files') await account.signIn({ account: 'conta@exemplo.invalid', password: 'senha-certa' }, web);
    const folders = fs.readdirSync(library).length;
    downloads = 'ok';
    creality.forgetPages();
    const second = await importLink(CANONICAL, deps, { downloadFolder: library });
    assert.strictEqual(second.status, 'downloaded', second.warning || failure);
    assert.strictEqual(second.folder, first.folder, `${failure}: the same folder, not "Name (2)"`);
    assert.strictEqual(fs.readdirSync(library).length, folders, `${failure}: no new folder`);
    assert.deepStrictEqual(second.saved, ['Peça Original.3mf'], `${failure}: only the missing file is downloaded again`);
    assert.strictEqual(second.warning, null, failure);
    assert.ok(fs.existsSync(path.join(first.folder, 'Exemplo de Modelo - 3 Plates.3mf')), `${failure}: what was saved before is kept`);
    assert.ok(!queueModels().includes(`url::${CANONICAL}`), `${failure}: complete, the online model goes into the files`);
    assert.strictEqual(checkLinks(database.db, LINK).links[0].existing.filePath.startsWith(first.folder), true, failure);
  }

  // --- A paid model is not downloaded ---
  group = { ...GROUP, isPay: true, totalPrice: 2.5 };
  creality.forgetPages();
  const before = calls.length;
  await assert.rejects(siteFiles.downloadFiles({ url: LINK, folder: library }, { fetchImpl: web }), /paid/);
  assert.ok(!calls.slice(before).some((c) => /Download$/.test(c.at)), 'its files are not asked for');
  group = GROUP;
  creality.forgetPages();

  // --- A download link elsewhere is refused ---
  database.db.prepare('DELETE FROM site_files').run();
  downloads = 'elsewhere';
  await assert.rejects(
    siteFiles.downloadFiles({ url: LINK, folder: library, fileIds: ['f1'] }, { fetchImpl: web }),
    /does not download from \(elsewhere\.example\)/
  );

  // --- A link for another file than the one asked is refused (its content would get this file's name) ---
  database.db.prepare('DELETE FROM site_files').run();
  downloads = 'other-file';
  const beforeOther = calls.length;
  await assert.rejects(
    siteFiles.downloadFiles({ url: LINK, folder: library, fileIds: ['f1'] }, { fetchImpl: web }),
    /Creality Cloud gave no download link for Peça Original\.3mf/
  );
  assert.ok(!calls.slice(beforeOther).some((c) => c.at.endsWith('/outro.3mf')), 'the other file is not downloaded');
  downloads = 'no-file-id';
  const lone = await siteFiles.downloadFiles({ url: LINK, folder: library, fileIds: ['f1'] }, { fetchImpl: web });
  assert.strictEqual(
    fs.readFileSync(path.join(lone.folder, 'Peça Original.3mf'), 'utf8'),
    'PK fake 3mf /sem-id.3mf',
    'a lone link that names no file is the one asked'
  );
  downloads = 'ok';

  // --- Add Downloaded Files…: a Creality Cloud model's files can be added by hand too (a failed download, no sign-in, a paid model) ---
  database.db.prepare('DELETE FROM models').run();
  database.db.prepare('DELETE FROM site_files').run();
  creality.forgetPages();
  await siteDetails.getDetails(LINK, { fetchImpl: web }); // the kept details the folder is named after
  const byHand = await siteDetails.prepareManualFolder({ url: LINK, folder: library });
  assert.ok(fs.statSync(byHand.folder).isDirectory() && path.dirname(byHand.folder) === library, 'a folder made for the model, in the chosen folder');
  assert.ok(path.basename(byHand.folder).startsWith('Exemplo de Modelo'), 'named after the model');
  // A file added there, with the model's link as its source, and then more files: the same folder, not "Name (2)".
  fs.writeFileSync(path.join(byHand.folder, 'feito-a-mao.3mf'), 'PK by hand');
  database.db
    .prepare('INSERT INTO models (filePath, fileName, source) VALUES (?, ?, ?)')
    .run(path.join(byHand.folder, 'feito-a-mao.3mf'), 'feito-a-mao.3mf', CANONICAL);
  const second = await siteDetails.prepareManualFolder({ url: LINK, folder: library });
  assert.strictEqual(second.folder, byHand.folder, 'files added by hand a second time go to the same folder');
  // Files the queue downloaded before (site_files) win: they go into that folder.
  const queued = path.join(library, 'Baixado Antes');
  fs.mkdirSync(queued);
  require('../src/server/model-folders').register(queued);
  fs.writeFileSync(path.join(queued, 'antes.3mf'), 'PK before');
  database.db.prepare('INSERT INTO models (filePath, fileName, source) VALUES (?, ?, ?)').run(path.join(queued, 'antes.3mf'), 'antes.3mf', CANONICAL);
  database.db.prepare('INSERT INTO site_files (file_path, key, profile_id) VALUES (?, ?, ?)').run(path.join(queued, 'antes.3mf'), `creality:${SLUG}`, 'f1');
  const third = await siteDetails.prepareManualFolder({ url: LINK, folder: library });
  assert.strictEqual(third.folder, queued, 'a model downloaded in part by the queue gets the rest in its folder');
  // The files added are scanned into the model, which keeps its Creality Cloud link.
  const finished = await siteDetails.finishManualFolder({ url: LINK, folder: queued, files: ['antes.3mf'] });
  assert.strictEqual(finished.folder, queued);
  // Other sites keep their own paths: Thingiverse and Printables links are still refused here.
  await assert.rejects(
    siteDetails.prepareManualFolder({ url: 'https://www.printables.com/model/123-exemplo', folder: library }),
    /Not a MakerWorld, Creality Cloud, Cults or MakerOnline model link/
  );

  console.log('creality tests passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
