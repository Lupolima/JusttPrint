#!/usr/bin/env node
'use strict';

// Tests for the backup queue's adapter (actions.js) over a real, empty library database: what it
// reads comes in the shape the round expects, and what it downloads goes through the registered
// handler of the page's own action. No network: every link here is made up.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fila-actions-')));
fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'data', 'justtprint.db');
process.env.JUSTTPRINT_USER_DATA = tmp;

const database = require('../../core/database');
const { initializeDatabase } = require('../../core/db-init');
const collections = require('../../core/collections');
const { ipcMain } = require('../runtime');
const siteDetails = require('../site-details');
const events = require('../events');
const actions = require('./actions');

/** @type {{ name: string, fn: () => Promise<void> | void }[]} */
const tests = [];
/** @param {string} name @param {() => Promise<void> | void} fn */
const test = (name, fn) => tests.push({ name, fn });

const LINK = 'https://makerworld.com/en/models/900001';
const FILE = '/biblioteca/900002/900002.3mf';

test('it has every action the round calls, and Run now’s', () => {
  assert.deepStrictEqual(Object.keys(actions).sort(), [
    'accounts',
    'activate',
    'checkLinks',
    'collectionModels',
    'crealitySignedIn',
    'downloadProfiles',
    'importLink',
    'libraryCollections',
    'listLinks',
    'modelReferences',
    'placeInCollection',
    'resetCaptchaPause',
    'siteDetails'
  ]);
});

test('crealitySignedIn: only with a Creality Cloud sign-in that has not expired', () => {
  const db = database.db;
  const signedIn = /** @type {() => boolean} */ (actions.crealitySignedIn);
  assert.strictEqual(signedIn(), false);
  const save = (/** @type {object} */ value) =>
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('crealityAccount', ?)").run(JSON.stringify(value));
  save({ account: 'a@exemplo.invalid', userId: '1', token: 'T' });
  assert.strictEqual(signedIn(), true);
  save({ account: 'a@exemplo.invalid', userId: '1', token: 'T', expired: true });
  assert.strictEqual(signedIn(), false);
  db.prepare("DELETE FROM settings WHERE key = 'crealityAccount'").run();
});

test('reading: accounts, the library collections and their models, known links, every model reference', async () => {
  const db = database.db;
  assert.deepStrictEqual(actions.accounts(), []);
  const add = db.prepare('INSERT INTO models (filePath, fileName, source) VALUES (?, ?, ?)');
  add.run(`url::${LINK}`, 'Modelo 900001', null);
  add.run(FILE, '900002.3mf', 'https://makerworld.com/en/models/900002');
  const { id } = collections.createCollection(db, { name: 'Exemplo 1' });
  collections.addToCollection(db, id, [`url::${LINK}`, FILE]);

  const found = actions.libraryCollections();
  assert.deepStrictEqual(
    found.map((/** @type {any} */ c) => [c.id, c.name, c.smart]),
    [[id, 'Exemplo 1', false]]
  );
  const models = actions.collectionModels(id);
  assert.deepStrictEqual(models.map((/** @type {any} */ m) => [m.filePath, m.source]).sort(), [
    [FILE, 'https://makerworld.com/en/models/900002'],
    [`url::${LINK}`, null]
  ]);
  assert.deepStrictEqual(
    actions
      .modelReferences()
      .map((/** @type {any} */ m) => m.filePath)
      .sort(),
    [FILE, `url::${LINK}`]
  );
  const seen = actions.checkLinks(`${LINK}\nhttps://makerworld.com/en/models/900002\nhttps://makerworld.com/en/models/900003`).links;
  assert.deepStrictEqual(
    seen.map((/** @type {any} */ v) => [v.url, v.existing && v.existing.filePath]),
    [
      [LINK, `url::${LINK}`],
      ['https://makerworld.com/en/models/900002', FILE],
      ['https://makerworld.com/en/models/900003', null]
    ]
  );
  // without the network: a link that is not a model's has no details, one that is not a list is refused
  assert.strictEqual(await actions.siteDetails('https://exemplo.invalid/nada'), null);
  await assert.rejects(() => actions.listLinks('https://exemplo.invalid/nada'), /Not a designer's or collection's link/);
});

test('the database is read at each call, never kept (restoring a backup replaces the object)', () => {
  const real = database.db;
  database.db = { prepare: () => ({ all: () => [{ id: 7, filePath: 'outro' }] }) };
  try {
    assert.deepStrictEqual(actions.modelReferences(), [{ id: 7, filePath: 'outro' }]);
  } finally {
    database.db = real;
  }
});

test('downloading goes through the page’s own handlers, as a caller that is nobody’s browser', async () => {
  /** @type {any[]} */
  const calls = [];
  ipcMain.handle('import-model-link', async (/** @type {any[]} */ ...args) => {
    calls.push(args);
    return { status: 'downloaded', saved: ['900001.3mf'] };
  });
  assert.deepStrictEqual(await actions.importLink(LINK), { status: 'downloaded', saved: ['900001.3mf'] });
  const [event, url, options] = calls[0];
  assert.strictEqual(url, LINK);
  assert.ok(typeof options.downloadFolder === 'string' && options.downloadFolder, 'a folder name asks for the download');
  assert.deepStrictEqual(Object.keys(options), ['downloadFolder'], 'every profile, as the script asked');
  assert.deepStrictEqual([event.wsClient, event.user, event.language, event.fromNetwork], [null, null, null, false]);
  event.sender.send('anything');

  ipcMain.handle('makerworld-download', async (/** @type {any[]} */ ...args) => {
    calls.push(args);
    return { saved: ['perfil.3mf'], warning: null };
  });
  assert.deepStrictEqual(await actions.downloadProfiles(LINK), { result: { saved: ['perfil.3mf'], warning: null }, error: '' });
  assert.deepStrictEqual(calls[1][1], { url: LINK, profileId: 'all' });
  assert.strictEqual(calls[1][0].user, null);

  // a failure of the action comes back as text
  ipcMain.handle('makerworld-download', async () => {
    throw new Error('MakerWorld wants to check that you are not a robot');
  });
  assert.deepStrictEqual(await actions.downloadProfiles(LINK), { result: null, error: 'MakerWorld wants to check that you are not a robot' });
  ipcMain.removeHandler('makerworld-download');
  assert.match(String((await actions.downloadProfiles(LINK))?.error), /makerworld-download não existe/);
  ipcMain.removeHandler('import-model-link');
  assert.throws(() => actions.importLink(LINK), /import-model-link não existe/);
});

test('placeInCollection on the real library: made by name, models in, open pages told only when something changed', () => {
  const db = database.db;
  const add = db.prepare('INSERT INTO models (filePath, fileName, source) VALUES (?, ?, ?)');
  add.run('/biblioteca/900005/900005.3mf', '900005.3mf', 'https://makerworld.com/en/models/900005');
  add.run('url::https://makerworld.com/en/models/900006', 'Modelo 900006', null);
  const paths = ['/biblioteca/900005/900005.3mf', 'url::https://makerworld.com/en/models/900006'];
  /** @type {string[]} */
  const told = [];
  events.setBroadcaster((/** @type {string} */ channel) => told.push(channel), null);
  try {
    const made = actions.placeInCollection('Exemplo 5', paths);
    assert.deepStrictEqual([made.name, made.created, made.added, made.smart], ['Exemplo 5', true, 2, false]);
    assert.deepStrictEqual(
      collections
        .getCollection(db, made.id)
        .models.map((/** @type {any} */ m) => m.filePath)
        .sort(),
      paths
    );
    assert.deepStrictEqual(told, ['collections-changed']);
    assert.strictEqual(actions.placeInCollection('EXEMPLO 5', paths).added, 0);
    assert.deepStrictEqual(told, ['collections-changed'], 'nothing changed: nobody told');
  } finally {
    events.setBroadcaster(null, null);
  }
});

test('resetCaptchaPause forgets the pause after a robot check', () => {
  const original = siteDetails.resetCaptchaPause;
  let asked = 0;
  siteDetails.resetCaptchaPause = () => asked++;
  try {
    actions.resetCaptchaPause();
  } finally {
    siteDetails.resetCaptchaPause = original;
  }
  assert.strictEqual(asked, 1);
});

test('siteDetails reads the details without scanning the library for tags and Portuguese titles', async () => {
  const translate = require('../translate');
  const key = 'makerworld:900001';
  const details = { id: '900001', tags: [{ english: 'Vase' }], titlePortuguese: 'Vaso', translation: { mode: translate.orderKey(translate.currentOrder()) } };
  siteDetails
    .siteFilesTable()
    .prepare('INSERT OR REPLACE INTO site_details (key, data, fetched_at) VALUES (?, ?, ?)')
    .run(key, JSON.stringify(details), new Date().toISOString());
  const db = database.db;
  const real = db.prepare;
  /** @type {string[]} */
  const scans = [];
  // the two library scans look the model up by a LIKE on its link
  db.prepare = (sql) => {
    if (/models WHERE .*LIKE/.test(sql)) scans.push(sql);
    return real.call(db, sql);
  };
  try {
    const read = await actions.siteDetails(LINK);
    assert.strictEqual(/** @type {any} */ (read).details.tags[0].english, 'Vase');
    assert.deepStrictEqual(scans, [], 'the queue read scanned the library');
    await siteDetails.getDetails(LINK, {});
    assert.ok(scans.length >= 2, 'the default read still gives tags and Portuguese titles');
  } finally {
    db.prepare = real;
  }
});

(async () => {
  assert.ok(initializeDatabase(), 'the test database did not open');
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log('ok ' + name);
    } catch (err) {
      console.error('FAIL ' + name + ': ' + (err && err.stack));
      process.exitCode = 1;
    }
  }
  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
})();
