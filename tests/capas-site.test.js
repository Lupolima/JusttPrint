'use strict';

// Site covers for model folders downloaded before the cover was always saved
// (src/server/capas-site.js): a dry run by default that changes nothing, then the missing cover
// downloaded the same way a download saves it, made the folder's cover only when nobody chose one.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-capas-site-')));
// The home trash is looked at for pictures taken out by hand (runtime.js trashItem).
process.env.XDG_DATA_HOME = path.join(tmp, 'share');

const database = require('../src/core/database');
const modelFolders = require('../src/server/model-folders');
const siteDetails = require('../src/server/site-details');
const capas = require('../src/server/capas-site');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const MW = 'https://makerworld.bblmw.com/m';
const DRAWN = 'data:image/png;base64,ZHJhd24=';

function snapshotDb() {
  const tables = database.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  return JSON.stringify(tables.map((name) => [name, database.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

function snapshotDisk(dir) {
  const out = [];
  const walk = (d) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${path.relative(tmp, full)} ${fs.statSync(full).size} ${fs.statSync(full).mtimeMs}`);
    }
  };
  walk(dir);
  return out.join('\n');
}

async function main() {
  database.db = new Database(path.join(tmp, 'test.db'));
  database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT, source TEXT);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
  siteDetails.siteFilesTable();
  modelFolders.isModelFolder(tmp); // makes the model folder tables

  const lib = path.join(tmp, 'lib');
  const db = database.db;
  const details = (key, data) => db.prepare('INSERT INTO site_details (key, data, fetched_at) VALUES (?, ?, ?)').run(key, JSON.stringify(data), 'x');
  /**
   * A downloaded model folder: a 3MF with a drawn thumbnail, pictures saved from the site
   * (`fromSite`: name -> URL) and others, `cover` the folder's cover.
   */
  const folder = (name, { key = null, source = null, fromSite = {}, own = [], cover = null } = {}) => {
    const dir = path.join(lib, name);
    fs.mkdirSync(path.join(dir, 'image'), { recursive: true });
    const file = path.join(dir, `${name}.3mf`);
    fs.writeFileSync(file, 'x');
    modelFolders.register(dir);
    db.prepare('INSERT INTO models (filePath, fileName, thumbnail, source) VALUES (?, ?, ?, ?)').run(file, `${name}.3mf`, DRAWN, source);
    if (key) db.prepare('INSERT INTO site_files (file_path, key, profile_id) VALUES (?, ?, ?)').run(file, key, '1');
    for (const [picture, url] of Object.entries(fromSite)) {
      fs.writeFileSync(path.join(dir, 'image', picture), PNG);
      db.prepare('INSERT INTO model_folder_sources (folder, url, file_name) VALUES (?, ?, ?)').run(dir, url, `image/${picture}`);
    }
    for (const picture of own) fs.writeFileSync(path.join(dir, 'image', picture), PNG);
    if (cover) {
      const image = `data:image/png;base64,${PNG.toString('base64')}`;
      db.prepare('UPDATE model_folders SET cover = ?, cover_thumbnail = ? WHERE path = ?').run(cover, image, dir);
      db.prepare('UPDATE models SET thumbnail = ? WHERE filePath = ?').run(`${image}::${DRAWN}`, file);
    }
    return dir;
  };
  const coverOf = (dir) => db.prepare('SELECT cover FROM model_folders WHERE path = ?').get(dir).cover;
  const thumbnailOf = (dir) => db.prepare('SELECT thumbnail FROM models WHERE filePath = ?').get(path.join(dir, `${path.basename(dir)}.3mf`)).thumbnail;
  const images = (dir) => fs.readdirSync(path.join(dir, 'image')).sort();

  // Only the drawn thumbnail (an empty MakerWorld gallery): the cover becomes the first picture.
  details('makerworld:1', { cover: `${MW}/1/cover.jpg`, pictures: [], pictureFiles: [] });
  const empty = folder('Empty', { key: 'makerworld:1' });
  // A gallery without the cover, its first picture the cover JusttPrint picked: the site's cover takes over.
  details('makerworld:2', {
    cover: `${MW}/2/cover.jpg`,
    pictureFiles: [
      { url: `${MW}/2/a.jpg`, name: 'a.jpg' },
      { url: `${MW}/2/b.jpg`, name: 'b.jpg' }
    ]
  });
  const auto = folder('Auto', { key: 'makerworld:2', fromSite: { 'a.jpg': `${MW}/2/a.jpg`, 'b.jpg': `${MW}/2/b.jpg` }, cover: 'a.jpg' });
  // A cover chosen by hand (not the first picture): it stays, the site's cover is only added.
  details('makerworld:3', {
    cover: `${MW}/3/cover.jpg`,
    pictureFiles: [
      { url: `${MW}/3/a.jpg`, name: 'a.jpg' },
      { url: `${MW}/3/b.jpg`, name: 'b.jpg' }
    ]
  });
  const manual = folder('Manual', { key: 'makerworld:3', fromSite: { 'a.jpg': `${MW}/3/a.jpg`, 'b.jpg': `${MW}/3/b.jpg` }, cover: 'b.jpg' });
  // A picture of one's own as the cover (not from the site), even the first one: it stays.
  details('makerworld:4', { cover: `${MW}/4/cover.jpg`, pictureFiles: [{ url: `${MW}/4/z.jpg`, name: 'z.jpg' }] });
  const ownCover = folder('Own', { key: 'makerworld:4', fromSite: { 'z.jpg': `${MW}/4/z.jpg` }, own: ['my print.jpg'], cover: 'my print.jpg' });
  // The cover already saved, under another size and query string: nothing.
  details('makerworld:5', { cover: `${MW}/5/b.jpg?x-oss-process=resize`, pictureFiles: [{ url: `${MW}/5/b.jpg`, name: 'b.jpg' }] });
  const present = folder('Present', { key: 'makerworld:5', fromSite: { 'b.jpg': `${MW}/5/b.jpg` }, cover: 'b.jpg' });
  // Saved before under another name (the name was taken) and another query string: no duplicate either.
  details('makerworld:13', { cover: `${MW}/13/c.jpg?w=300`, pictures: [] });
  const renamed = folder('Renamed', { key: 'makerworld:13', fromSite: { 'c (2).jpg': `${MW}/13/c.jpg?w=900` }, cover: 'c (2).jpg' });
  // Its cover chosen by hand while the site's cover downloads (the fake fetch below does it): it stays.
  details('makerworld:14', {
    cover: `${MW}/14/cover.jpg`,
    pictureFiles: [
      { url: `${MW}/14/a.jpg`, name: 'a.jpg' },
      { url: `${MW}/14/b.jpg`, name: 'b.jpg' }
    ]
  });
  const changing = folder('Changing', { key: 'makerworld:14', fromSite: { 'a.jpg': `${MW}/14/a.jpg`, 'b.jpg': `${MW}/14/b.jpg` }, cover: 'a.jpg' });
  // Details that cannot be read (a gallery that is not a list): counted, and the next ones go on.
  details('makerworld:15', { cover: `${MW}/15/cover.jpg`, pictures: 'not a list' });
  folder('Broken', { key: 'makerworld:15' });
  // The cover's URL does not answer any more (404): counted, and the next ones go on.
  details('makerworld:6', { cover: `${MW}/6/gone.jpg`, pictures: [] });
  const notFound = folder('NotFound', { key: 'makerworld:6' });
  // No cover in the kept details, no details at all, a folder gone from disk, a foreign host.
  details('makerworld:7', { cover: null, pictures: [] });
  folder('NoCover', { key: 'makerworld:7' });
  folder('NoDetails', { key: 'makerworld:8' });
  details('makerworld:9', { cover: `${MW}/9/cover.jpg`, pictures: [] });
  fs.rmSync(folder('Gone', { key: 'makerworld:9' }), { recursive: true });
  details('makerworld:10', { cover: 'https://ads.example.com/cover.jpg', pictures: [] });
  folder('Foreign', { key: 'makerworld:10' });
  // The site's cover taken out by hand (in the Trash; its download record went with it): not again.
  details('makerworld:11', { cover: `${MW}/11/cover.jpg`, pictures: [] });
  const trashed = folder('Trashed', { key: 'makerworld:11' });
  fs.mkdirSync(path.join(tmp, 'share', 'Trash', 'info'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'share', 'Trash', 'info', 'cover.jpg.trashinfo'),
    `[Trash Info]\nPath=${encodeURI(path.join(trashed, 'image', 'cover.jpg'))}\nDeletionDate=2000-01-01T00:00:00\n`
  );
  // Files added by hand for a model link (no download record, only the model's source link).
  details('makerworld:12', { cover: `${MW}/12/cover.jpg`, pictures: [] });
  const byHand = folder('ByHand', { source: 'https://makerworld.com/en/models/12' });

  const fetched = [];
  const starts = [];
  let running = 0;
  let most = 0;
  const fetchImpl = async (url) => {
    fetched.push(url);
    starts.push(Date.now());
    // Someone picks another cover for this folder while its download runs.
    if (url === `${MW}/14/cover.jpg`) db.prepare('UPDATE model_folders SET cover = ? WHERE path = ?').run('b.jpg', changing);
    running++;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    const response = url.includes('/gone.jpg')
      ? new Response('no', { status: 404, headers: { 'content-type': 'text/plain' } })
      : new Response(PNG, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    Object.defineProperty(response, 'url', { value: url });
    return response;
  };
  const options = { fetchImpl, resize: async () => null, gapMs: 25, espacoLivre: () => 1e12 };

  // --- Dry run (the default): nothing written, nothing downloaded ---
  const dbBefore = snapshotDb();
  const diskBefore = snapshotDisk(tmp);
  const dry = await capas.run(options);
  assert.strictEqual(dry.aplicar, false);
  assert.deepStrictEqual(fetched, [], 'a dry run downloads nothing');
  assert.strictEqual(snapshotDb(), dbBefore, 'a dry run writes nothing to the database');
  assert.strictEqual(snapshotDisk(tmp), diskBefore, 'a dry run writes nothing to disk');
  const expected = {
    jaTem: 2,
    viraCapa: 5, // Empty, Auto, NotFound (not known yet), ByHand, Changing
    erro: 1,
    viraCapaSemFotos: 3,
    ganhaFotoCapaEscolhidaFica: 2, // Manual, Own
    semCapaNoSite: 1,
    semDetalhes: 1,
    pastaSumida: 1,
    enderecoRecusado: 1,
    removidaPeloUsuario: 1
  };
  for (const [name, count] of Object.entries(expected)) assert.strictEqual(dry.contagens[name], count, `dry run: ${name}`);
  assert.strictEqual(dry.aFazer, 7);
  assert.strictEqual(dry.pastas, 15);
  assert.match(dry.amostras.erro[0].erro, /map/);
  assert.strictEqual(dry.espacoEstimadoBytes, 7 * capas.AVG_COVER_BYTES, 'an estimate of the disk space');
  // Samples: the site's model and the folder's name, never a path.
  const sample = dry.amostras.viraCapa.find((s) => s.pasta === 'Empty');
  assert.ok(sample, 'Empty is in the sample');
  assert.strictEqual(sample.modelo, 'makerworld:1');
  assert.strictEqual(typeof sample.id, 'number');
  assert.ok(!JSON.stringify(dry.amostras).includes(tmp), 'no full paths in the samples');

  // Only folders without any picture (the drawn thumbnail only): the others are counted, not touched.
  const onlyEmpty = await capas.run({ ...options, soSemFotos: true });
  assert.deepStrictEqual(fetched, []);
  assert.strictEqual(onlyEmpty.contagens.viraCapa, 3);
  assert.strictEqual(onlyEmpty.contagens.puladoTemFotos, 4, 'folders with pictures are left out');
  assert.strictEqual(onlyEmpty.contagens.ganhaFotoCapaEscolhidaFica || 0, 0);
  assert.strictEqual(onlyEmpty.aFazer, 3);
  assert.strictEqual(onlyEmpty.soSemFotos, true);
  assert.strictEqual(snapshotDb(), dbBefore);

  // --- Apply refused without the room for the covers (estimate + margin): nothing written ---
  const refused = await capas.run({ ...options, aplicar: true, espacoLivre: () => 7 * capas.AVG_COVER_BYTES + capas.MARGIN_BYTES - 1 });
  assert.match(refused.recusado, /espaço/);
  assert.deepStrictEqual(fetched, []);
  assert.strictEqual(snapshotDb(), dbBefore);
  assert.strictEqual(snapshotDisk(tmp), diskBefore);

  // --- The drive fills up during a download: the run stops there, the piece file goes ---
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...rest) => {
    if (String(file).endsWith('.part')) {
      writeFileSync(file, Buffer.from(data).subarray(0, 10), ...rest);
      throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
    }
    return writeFileSync(file, data, ...rest);
  };
  let full;
  try {
    full = await capas.run({ ...options, aplicar: true });
  } finally {
    fs.writeFileSync = writeFileSync;
  }
  assert.strictEqual(fetched.length, 1, 'stops at the first full drive');
  assert.strictEqual(full.parado, true);
  assert.match(full.motivo, /espaço/);
  assert.strictEqual(full.contagens.semEspaco, 1);
  assert.strictEqual(snapshotDisk(tmp), diskBefore, 'no piece file left behind');
  assert.strictEqual(snapshotDb(), dbBefore);
  fetched.length = 0;
  starts.length = 0;

  // --- Asked to stop after the first download: that folder is done, no other one starts ---
  const stopped = await capas.run({ ...options, aplicar: true, shouldStop: () => fetched.length >= 1 });
  assert.strictEqual(fetched.length, 1);
  assert.strictEqual(stopped.parado, true);
  assert.strictEqual(stopped.contagens.viraCapa, 1);
  assert.strictEqual(coverOf(empty), 'cover.jpg', 'the folder in progress is finished');
  assert.deepStrictEqual(images(empty), ['cover.jpg']);
  assert.deepStrictEqual(images(auto), ['a.jpg', 'b.jpg'], 'the next folder is not started');

  // --- Apply (the rest) ---
  // The pause is between the downloads of one run: the stopped run's download does not count.
  starts.length = 0;
  const applied = await capas.run({ ...options, aplicar: true });
  assert.strictEqual(most, 1, 'one download at a time');
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  assert.ok(Math.min(...gaps) >= 24, `a pause between downloads (${gaps.join(', ')} ms)`);
  assert.strictEqual(applied.contagens.viraCapa, 2);
  assert.strictEqual(applied.contagens.capaMudouNoMeio, 1, 'a cover chosen during the download is counted');
  assert.strictEqual(coverOf(changing), 'b.jpg', 'a cover chosen during the download stays');
  assert.deepStrictEqual(images(changing), ['a.jpg', 'b.jpg', 'cover.jpg']);
  assert.strictEqual(applied.contagens.ganhaFotoCapaEscolhidaFica, 2);
  assert.strictEqual(applied.contagens.falhouDownload, 1, 'the 404 is counted');
  assert.match(applied.amostras.falhouDownload[0].erro, /404/);
  // Only the missing covers were downloaded, the same way as a download (with its host check).
  assert.deepStrictEqual(
    fetched.sort(),
    [`${MW}/1/cover.jpg`, `${MW}/12/cover.jpg`, `${MW}/14/cover.jpg`, `${MW}/2/cover.jpg`, `${MW}/3/cover.jpg`, `${MW}/4/cover.jpg`, `${MW}/6/gone.jpg`].sort()
  );

  const coverImage = `data:image/jpeg;base64,${PNG.toString('base64')}`;
  assert.deepStrictEqual(images(empty), ['cover.jpg']);
  assert.strictEqual(coverOf(empty), 'cover.jpg', 'only the drawn thumbnail: the cover becomes the cover');
  assert.strictEqual(thumbnailOf(empty), `${coverImage}::${DRAWN}`, 'and the first picture of the model');
  assert.strictEqual(coverOf(auto), 'cover.jpg', 'a cover JusttPrint picked gives way to the site cover');
  assert.ok(thumbnailOf(auto).startsWith(coverImage));
  assert.deepStrictEqual(images(auto), ['a.jpg', 'b.jpg', 'cover.jpg']);
  assert.strictEqual(coverOf(byHand), 'cover.jpg');

  // A cover chosen by hand never changes: the picture is only added.
  assert.strictEqual(coverOf(manual), 'b.jpg', 'the cover chosen by hand stays');
  assert.deepStrictEqual(images(manual), ['a.jpg', 'b.jpg', 'cover.jpg']);
  assert.ok(thumbnailOf(manual).startsWith('data:image/png;'), "the model's first picture stays");
  assert.strictEqual(coverOf(ownCover), 'my print.jpg', 'a picture of ones own as the cover stays');
  assert.deepStrictEqual(images(ownCover), ['cover.jpg', 'my print.jpg', 'z.jpg']);

  // No duplicate of a cover already there; nothing in the folders that are skipped.
  assert.deepStrictEqual(images(present), ['b.jpg']);
  assert.deepStrictEqual(images(renamed), ['c (2).jpg']);
  assert.deepStrictEqual(images(notFound), [], 'nothing left behind by the 404');
  assert.strictEqual(coverOf(notFound), null);
  assert.deepStrictEqual(images(trashed), [], 'a cover taken out by hand does not come back');
  assert.ok(!fs.existsSync(path.join(lib, 'Gone')), 'a gone folder is not made again');

  // --- A second run: nothing more to do (the 404 is tried again and counted) ---
  fetched.length = 0;
  const dbAfter = snapshotDb();
  const diskAfter = snapshotDisk(lib);
  const again = await capas.run({ ...options, aplicar: true });
  assert.strictEqual(again.contagens.viraCapa || 0, 0, 'nothing more to do');
  assert.strictEqual(again.contagens.falhouDownload, 1);
  assert.strictEqual(again.contagens.ganhaFotoCapaEscolhidaFica || 0, 0);
  assert.strictEqual(again.contagens.jaTem, 5);
  assert.strictEqual(again.contagens.jaTemMasNaoECapa, 3, 'the added pictures are there, the chosen covers stay');
  assert.deepStrictEqual(fetched, [`${MW}/6/gone.jpg`]);
  assert.strictEqual(snapshotDb(), dbAfter, 'the second run changes nothing');
  assert.strictEqual(snapshotDisk(lib), diskAfter);

  // --- As a background job (the API): one at a time, its state readable ---
  const started = capas.start({}, options);
  assert.strictEqual(started.estado, 'rodando');
  assert.strictEqual(capas.start({}, options).jaRodando, true, 'one run at a time');
  while (capas.status().estado === 'rodando') await new Promise((resolve) => setTimeout(resolve, 5));
  const done = capas.status();
  assert.strictEqual(done.estado, 'pronto');
  assert.strictEqual(done.resultado.aplicar, false);
  assert.strictEqual(done.resultado.contagens.jaTem, 5);
  assert.strictEqual(done.progresso.pastas, 15, 'progress while it runs');

  // --- Over the API: admins only ---
  const actions = require('../src/server/api-actions');
  const { ipcMain } = require('../src/server/runtime');
  require('../src/server/ipc/capas-site');
  for (const name of ['capas-site-iniciar', 'capas-site-estado', 'capas-site-parar']) {
    assert.ok(actions.isAction(name), `${name} is an API action`);
    assert.strictEqual(actions.requiredRole(name), 'admin', `${name} needs an admin`);
    assert.ok(ipcMain._handlers.has(name), `${name} has a handler`);
  }
  assert.deepStrictEqual(await ipcMain._handlers.get('capas-site-estado')({}), capas.status());
  assert.deepStrictEqual(await ipcMain._handlers.get('capas-site-parar')({}), { semRodada: true });

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('capas-site: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
