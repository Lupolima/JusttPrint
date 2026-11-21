#!/usr/bin/env node
'use strict';

// Tests for the backup queue inside the server (index.js): its clock, Run now, Stop round, the
// daily window, a restart in the middle of a download, the one-time import at start and the page's
// actions. Fake actions and a virtual clock: no network, no real waiting. Every link, account and
// name here is made up.

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fila-server-')));
process.env.JUSTTPRINT_USER_DATA = root;

const database = require('../../core/database');
const { ipcMain } = require('../runtime');
const { ACTIONS, requiredRole, assertActionArgs } = require('../api-actions');
const tables = require('./tables');
const fila = require('./index');
require('../ipc/fila-backup');

/** @type {{ name: string, fn: () => Promise<void> | void }[]} */
const tests = [];
/** @param {string} name @param {() => Promise<void> | void} fn */
const test = (name, fn) => tests.push({ name, fn });

const MIN = 60_000;
const HOUR = 60 * MIN;
const ZONE = 'America/Argentina/Buenos_Aires'; // −03, no daylight saving
/** @param {string} text */
const at = (text) => Date.parse(text);
/** @param {number} n */
const M = (n) => `https://makerworld.com/en/models/${900000 + n}`;
/** @param {number} n */
const COL = (n) => `https://makerworld.com/en/collections/${910000 + n}`;

/**
 * A clock that only moves when told: runUntil(t) fires, in order, every timer due up to t, letting
 * the pending promises settle between them. A sleep given an AbortSignal is dropped on abort.
 * @param {number} start
 */
function fakeClock(start) {
  let now = start;
  let seq = 0;
  /** @type {{ at: number, seq: number, resolve: () => void }[]} */
  const timers = [];
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    now: () => now,
    /** @param {number} ms @param {AbortSignal} [signal] @returns {Promise<void>} */
    sleep(ms, signal) {
      return new Promise((resolve) => {
        if (signal && signal.aborted) return;
        const timer = { at: now + ms, seq: seq++, resolve: () => resolve() };
        timers.push(timer);
        if (signal)
          signal.addEventListener(
            'abort',
            () => {
              const index = timers.indexOf(timer);
              if (index >= 0) timers.splice(index, 1);
            },
            { once: true }
          );
      });
    },
    settle,
    pending: () => timers.length,
    /** @param {number} target */
    async runUntil(target) {
      for (;;) {
        await settle();
        timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
        if (!timers.length || timers[0].at > target) break;
        const timer = /** @type {{ at: number, resolve: () => void }} */ (timers.shift());
        now = timer.at;
        timer.resolve();
      }
      now = Math.max(now, target);
      await settle();
    }
  };
}

let counter = 0;

/**
 * A fresh data folder and database, a clock and fake actions over a fake library.
 * opts: start (clock, ms), boot (ms; default = start), config (saveConfig changes), proxima (ms),
 * colecoes ({ collection link: [model links] }), took ({ link: ms the download takes, 'hang' or an Error }),
 * listTook (ms that listing a collection takes), listError (Error), accounts.
 * @param {any} [opts]
 */
function setup(opts = {}) {
  const dir = path.join(root, `t${++counter}`);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  process.env.JUSTTPRINT_USER_DATA = dir;
  const db = new Database(path.join(dir, 'data', 'justtprint.db'));
  database.db = db;
  const colecoes = opts.colecoes || {};
  tables.saveLists(db, { colecoes: Object.keys(colecoes), ignorar: [] });
  if (opts.config) tables.saveConfig(db, opts.config);
  if (opts.proxima !== undefined) tables.setRunTimes(db, { proxima: opts.proxima });
  const clock = fakeClock(opts.start ?? at('2026-11-14T10:00:00Z'));
  /** @type {Map<string, string>} */
  const library = new Map();
  /** @type {{ name: string, arg: any, at: number }[]} */
  const calls = [];
  /** @type {((value: any) => void)[]} */
  const hangs = [];
  const took = { ...(opts.took || {}) };
  /** @param {string} name @param {any} arg */
  const record = (name, arg) => calls.push({ name, arg, at: clock.now() });
  /** @param {string} link */
  const number = (link) => link.slice(link.lastIndexOf('/') + 1);
  const actions = {
    accounts: () => opts.accounts || [{ account: 'a@exemplo.invalid', name: 'Conta A', active: true }],
    activate: () => {},
    libraryCollections: () => [],
    collectionModels: () => [],
    /** @param {string} url */
    listLinks: async (url) => {
      record('listLinks', url);
      if (opts.listError) throw opts.listError;
      if (opts.listTook) await clock.sleep(opts.listTook);
      return { title: `Exemplo ${number(url)}`, links: colecoes[url] || [] };
    },
    /** @param {string} text */
    checkLinks: (text) => ({
      links: text
        .split('\n')
        .filter(Boolean)
        .map((url) => ({ url, existing: library.has(url) ? { filePath: library.get(url) } : null }))
    }),
    /** @param {string} url */
    importLink: async (url) => {
      record('importLink', url);
      const how = took[url];
      if (how === 'hang') return new Promise((resolve) => hangs.push(resolve));
      if (how instanceof Error) throw how;
      if (how) await clock.sleep(how);
      library.set(url, `/biblioteca/${number(url)}/${number(url)}.3mf`);
      return { status: 'downloaded', saved: [`${number(url)}.3mf`], name: `Modelo ${number(url)}` };
    },
    siteDetails: async () => ({ details: { profiles: [{}] }, downloads: [{}] }),
    downloadProfiles: async () => ({ result: { saved: [], warning: null }, error: '' }),
    modelReferences: () => [],
    resetCaptchaPause: () => record('resetCaptchaPause', null)
  };
  const boot = opts.boot ?? clock.now();
  const queue = fila.createQueue({ clock, actions, bootMs: boot });
  /** @param {string} name */
  const callsOf = (name) => calls.filter((c) => c.name === name);
  const imported = () => callsOf('importLink').map((c) => c.arg);
  const stateFile = () => JSON.parse(fs.readFileSync(path.join(dir, 'fila', 'estado.json'), 'utf8'));
  const logText = () => {
    const file = path.join(dir, 'fila', 'fila-backup.log');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  return { dir, db, clock, actions, queue, calls, callsOf, imported, hangs, library, took, stateFile, logText, boot };
}

/** Runs fn with the console quiet (the queue reports what it does there). @param {() => Promise<void> | void} fn @returns {Promise<string[]>} what was written */
async function quiet(fn) {
  const original = { log: console.log, warn: console.warn, error: console.error };
  /** @type {string[]} */
  const seen = [];
  /** @param {any[]} args */
  const keep = (...args) => seen.push(args.map(String).join(' '));
  console.log = console.warn = console.error = keep;
  try {
    await fn();
  } finally {
    Object.assign(console, original);
  }
  return seen;
}

/** Stops the queue's clock and lets its round end, so it never reaches into the next test's database. @param {any} t */
async function end(t) {
  t.queue.stop();
  await t.clock.settle();
}

const handler = (/** @type {string} */ name) => /** @type {Function} */ (ipcMain._handlers.get(name));
const admin = { user: { username: 'ana', role: 'admin' } };
const viewer = { user: { username: 'bia', role: 'viewer' } };

test('M-relogio: the first automatic round waits 5 min after the server started; the next one is one interval later', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({ start: boot, config: { ligada: true, intervaloMin: 60 }, proxima: at('2026-11-14T09:00:00Z'), colecoes: { [COL(1)]: [M(1)] } });
  await quiet(() => t.queue.start());
  await t.clock.runUntil(boot + 5 * MIN - 1);
  assert.deepStrictEqual(t.callsOf('listLinks'), [], 'nothing before 5 min after the start');
  await t.clock.runUntil(boot + 2 * HOUR);
  assert.deepStrictEqual(
    t.callsOf('listLinks').map((c) => new Date(c.at).toISOString()),
    ['2026-11-14T10:05:00.000Z', '2026-11-14T11:05:00.000Z']
  );
  assert.strictEqual(tables.readConfig(t.db).ultimaInicio, at('2026-11-14T11:05:00Z'));
  assert.strictEqual(tables.readConfig(t.db).proxima, at('2026-11-14T12:05:00Z'));
  await end(t);
});

test('M-relogio: after a round longer than the interval, the next one is its end + one interval, not at once', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({ start: boot, config: { ligada: true, intervaloMin: 60 }, proxima: boot, colecoes: { [COL(1)]: [] }, listTook: 2 * HOUR });
  await quiet(() => t.queue.start());
  await t.clock.runUntil(boot + 6 * HOUR);
  // 10:05 → ends 12:05 → next 13:05 → ends 15:05 → next 16:05 (after the 6 h of this test)
  assert.deepStrictEqual(
    t.callsOf('listLinks').map((c) => new Date(c.at).toISOString()),
    ['2026-11-14T10:05:00.000Z', '2026-11-14T13:05:00.000Z']
  );
  await end(t);
});

test('the clock does nothing while the queue is off, and a round with no next time saved starts when due', async () => {
  const off = setup({ colecoes: { [COL(1)]: [M(1)] } });
  await quiet(() => off.queue.start());
  await off.clock.runUntil(off.boot + 3 * HOUR);
  assert.deepStrictEqual(off.calls, []);
  await end(off);

  const never = setup({ config: { ligada: true }, colecoes: { [COL(1)]: [M(1)] } });
  assert.strictEqual(tables.readConfig(never.db).proxima, null);
  await quiet(() => never.queue.start());
  assert.strictEqual((await never.queue.status(null)).proxima, never.boot + 5 * MIN);
  await never.clock.runUntil(never.boot + 10 * MIN);
  assert.deepStrictEqual(never.imported(), [M(1)]);
  await end(never);
});

test('M-agora: Run now runs with the queue off and outside the window, does not stop for the window, and forgets the robot pause once', async () => {
  // 12:00Z = 09:00 in the zone: outside 22:00–06:00
  const t = setup({
    start: at('2026-11-14T12:00:00Z'),
    config: { ligada: false, janela: { inicio: '22:00', fim: '06:00' }, fuso: ZONE },
    colecoes: { [COL(1)]: [M(1), M(2)] }
  });
  await quiet(() => t.queue.start());
  assert.deepStrictEqual(await t.queue.runNow(), { iniciada: true });
  assert.strictEqual((await t.queue.status(null)).rodando, true);
  assert.strictEqual((await t.queue.status(null)).manual, true);
  await t.clock.runUntil(t.boot + 10 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1), M(2)]);
  assert.strictEqual(t.callsOf('resetCaptchaPause').length, 1);
  const status = await t.queue.status(null);
  assert.strictEqual(status.situacao, 'fim');
  assert.strictEqual(status.painel.situacao, 'fim');
  assert.strictEqual(status.rodando, false);
  assert.strictEqual(status.proxima, null, 'off: no next round');
  assert.ok(!fs.existsSync(path.join(t.dir, 'fila-agora')), 'the request file of the old button is not created any more');
  await end(t);
});

test('R-trava: two Run now in the same instant start one round; the second answers jaRodando', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1), M(2)] } });
  const [first, second] = await Promise.all([t.queue.runNow(), t.queue.runNow()]);
  assert.deepStrictEqual(first, { iniciada: true });
  assert.deepStrictEqual(second, { jaRodando: true });
  await t.clock.runUntil(t.boot + 10 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1), M(2)]);
  assert.strictEqual(t.callsOf('listLinks').length, 1);
  assert.strictEqual(t.callsOf('resetCaptchaPause').length, 1);
});

test('R-trava: the clock does not start a round while one is running', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({ start: boot, config: { ligada: true, intervaloMin: 30 }, proxima: boot, colecoes: { [COL(1)]: [] }, listTook: 20 * MIN });
  await quiet(() => t.queue.start());
  await t.clock.runUntil(boot + 2 * MIN);
  await t.queue.runNow(); // manual, 10:02 → 10:22; the automatic one was due at 10:05
  await t.clock.runUntil(boot + 21 * MIN);
  assert.strictEqual(t.callsOf('listLinks').length, 1);
  // the manual round ended at 10:22 with the next one overdue: it moves to 10:52, not at once
  await t.clock.runUntil(boot + 51 * MIN);
  assert.strictEqual(t.callsOf('listLinks').length, 1);
  await t.clock.runUntil(boot + 53 * MIN);
  assert.strictEqual(t.callsOf('listLinks').length, 2);
  await end(t);
});

test('M-parar: Stop round lets the model in progress finish and starts no other; without a round it says so', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1), M(2)] }, took: { [M(1)]: 3 * MIN } });
  assert.deepStrictEqual(t.queue.stopRound(), { semRodada: true });
  await t.queue.runNow();
  await t.clock.runUntil(t.boot + MIN);
  assert.deepStrictEqual(t.queue.stopRound(), { parando: true });
  assert.strictEqual((await t.queue.status(null)).rodando, true, 'the model in progress goes on');
  await t.clock.runUntil(t.boot + 3 * MIN);
  const status = await t.queue.status(null);
  assert.strictEqual(status.rodando, false, 'ends as soon as the model does, without the 90 s wait');
  assert.deepStrictEqual([status.situacao, status.motivo, status.painel.situacao], ['parada', 'pedido', 'parada']);
  assert.deepStrictEqual(t.imported(), [M(1)]);
  assert.ok(t.library.has(M(1)), 'the model in progress was finished');
  assert.match(t.logText(), /parei: pedido \(1 baixados nesta rodada\)/);
  // the request ended with that round: the next one runs
  assert.deepStrictEqual(await t.queue.runNow(), { iniciada: true });
  await t.clock.runUntil(t.boot + 10 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1), M(2)]);
  assert.strictEqual((await t.queue.status(null)).situacao, 'fim');
});

test('M-parar: Stop round during the 90 s between models wakes the round at once', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1), M(2)] } });
  await t.queue.runNow();
  await t.clock.runUntil(t.boot + 30_000);
  assert.deepStrictEqual(t.imported(), [M(1)]);
  t.queue.stopRound();
  await t.clock.settle();
  const status = await t.queue.status(null);
  assert.strictEqual(status.rodando, false);
  assert.deepStrictEqual([status.situacao, status.motivo, status.quando], ['parada', 'pedido', (t.boot + 30_000) / 1000]);
  assert.strictEqual(t.clock.pending(), 0, 'the 90 s timer was dropped');
  await t.clock.runUntil(t.boot + 10 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1)]);
});

test('M-desligar: saving the settings (off, or any other field) never stops a round; off only keeps the next ones from starting', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const auto = setup({
    start: boot,
    config: { ligada: true, intervaloMin: 30 },
    proxima: boot,
    colecoes: { [COL(1)]: [M(1), M(2)] },
    took: { [M(1)]: 3 * MIN }
  });
  await quiet(() => auto.queue.start());
  await auto.clock.runUntil(boot + 6 * MIN);
  assert.deepStrictEqual(auto.imported(), [M(1)]);
  // a window that leaves this instant outside, another interval, then off: the round goes on
  auto.queue.saveSettings({ janela: { inicio: '22:00', fim: '06:00' }, fuso: ZONE });
  auto.queue.saveSettings({ intervaloMin: 120 });
  auto.queue.saveSettings({ ligada: false });
  await auto.clock.runUntil(boot + 20 * MIN);
  assert.deepStrictEqual(auto.imported(), [M(1), M(2)]);
  assert.strictEqual((await auto.queue.status(null)).situacao, 'fim');
  await auto.clock.runUntil(boot + 30 * HOUR);
  assert.strictEqual(auto.callsOf('listLinks').length, 1, 'off: no other automatic round');
  await end(auto);

  const manual = setup({ colecoes: { [COL(1)]: [M(1), M(2)] }, took: { [M(1)]: 3 * MIN } });
  await manual.queue.runNow();
  await manual.clock.runUntil(manual.boot + MIN);
  manual.queue.saveSettings({ ligada: false });
  manual.queue.saveSettings({ intervaloMin: 240 });
  await manual.clock.runUntil(manual.boot + 20 * MIN);
  assert.deepStrictEqual(manual.imported(), [M(1), M(2)]);
});

test('window 22:00–06:00 at −03: the model in progress when it closes (06:00) finishes and no other starts', async () => {
  const t = setup({
    start: at('2026-11-14T08:00:00Z'),
    config: { ligada: true, intervaloMin: 60, janela: { inicio: '22:00', fim: '06:00' }, fuso: ZONE },
    proxima: at('2026-11-14T08:57:00Z'),
    colecoes: { [COL(1)]: [M(1), M(2)] },
    took: { [M(1)]: 3 * MIN }
  });
  await quiet(() => t.queue.start());
  await t.clock.runUntil(at('2026-11-14T08:59:00Z'));
  assert.deepStrictEqual(
    t.callsOf('importLink').map((c) => [c.arg, new Date(c.at).toISOString()]),
    [[M(1), '2026-11-14T08:57:00.000Z']]
  );
  await t.clock.runUntil(at('2026-11-14T12:00:00Z'));
  assert.deepStrictEqual(t.imported(), [M(1)], 'no other model, not even after the 90 s');
  assert.ok(t.library.has(M(1)));
  const status = await t.queue.status(null);
  assert.deepStrictEqual([status.situacao, status.motivo, status.rodando], ['parada', 'janela', false]);
  assert.deepStrictEqual(t.stateFile(), {
    situacao: 'parada',
    link: '',
    quando: at('2026-11-14T09:00:00Z') / 1000,
    conta: 'Conta A',
    ocupado: false,
    motivo: 'janela'
  });
  assert.match(t.logText(), /^14\/11 06:00:00 parei: janela \(1 baixados nesta rodada\)$/m, 'log stamped in the saved zone');
  // the next round: 08:57 + 1 h is outside, so the window's next opening (22:00 = 01:00Z)
  assert.strictEqual(status.proxima, at('2026-11-15T01:00:00Z'));
  await t.clock.runUntil(at('2026-11-15T00:59:59Z'));
  assert.deepStrictEqual(t.imported(), [M(1)]);
  await t.clock.runUntil(at('2026-11-15T01:10:00Z'));
  assert.deepStrictEqual(
    t.callsOf('importLink').map((c) => [c.arg, new Date(c.at).toISOString()]),
    [
      [M(1), '2026-11-14T08:57:00.000Z'],
      [M(2), '2026-11-15T01:00:00.000Z']
    ]
  );
  await end(t);
});

test('the clock checks the window itself: a round overdue when the window is closed waits for it to open', async () => {
  // started at 09:10Z = 06:10 in the zone, just outside; the round was due at 08:00Z
  const boot = at('2026-11-14T09:10:00Z');
  const t = setup({
    start: boot,
    config: { ligada: true, intervaloMin: 60, janela: { inicio: '22:00', fim: '06:00' }, fuso: ZONE },
    proxima: at('2026-11-14T08:00:00Z'),
    colecoes: { [COL(1)]: [M(1)] }
  });
  await quiet(() => t.queue.start());
  assert.strictEqual((await t.queue.status(null)).proxima, at('2026-11-15T01:00:00Z'), 'the page is told the real next time');
  const ultimaInicio = tables.readConfig(t.db).ultimaInicio;
  await t.clock.runUntil(at('2026-11-15T00:59:59Z'));
  assert.deepStrictEqual(t.calls, []);
  // no round started and stopped at once while closed: it would overwrite verificacao/limite with parada/janela
  assert.strictEqual(tables.readState(t.db), null, 'no state written while the window is closed');
  assert.strictEqual(t.logText(), '', 'nothing logged while the window is closed');
  assert.strictEqual(tables.readConfig(t.db).ultimaInicio, ultimaInicio, 'no round start recorded while closed');
  await t.clock.runUntil(at('2026-11-15T01:02:00Z'));
  assert.deepStrictEqual(
    t.callsOf('importLink').map((c) => new Date(c.at).toISOString()),
    ['2026-11-15T01:00:00.000Z']
  );
  await end(t);
});

test('estado.json and the log live in <data>/fila; ocupado is true only while a model downloads; quando is in seconds', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1)] }, took: { [M(1)]: 2 * MIN }, config: { fuso: ZONE } });
  await quiet(() => t.queue.start());
  assert.deepStrictEqual(t.stateFile(), { situacao: '', link: '', quando: t.boot / 1000, conta: '', ocupado: false }, 'written at start, before any round');
  await t.queue.runNow();
  await t.clock.runUntil(t.boot + MIN);
  assert.strictEqual(t.stateFile().ocupado, true);
  const during = await t.queue.status(null);
  assert.deepStrictEqual([during.ocupado, during.emAndamento, during.rodando], [true, { link: M(1), desde: t.boot / 1000 }, true]);
  await t.clock.runUntil(t.boot + 5 * MIN);
  assert.deepStrictEqual(t.stateFile(), { situacao: 'fim', link: '', quando: (t.boot + 2 * MIN + 90_000) / 1000, conta: 'Conta A', ocupado: false });
  const after = await t.queue.status(null);
  assert.deepStrictEqual([after.ocupado, after.emAndamento, after.rodando], [false, null, false]);
  assert.deepStrictEqual(fs.readdirSync(path.join(t.dir, 'fila')).sort(), ['estado.json', 'fila-backup.log']);
  assert.match(t.logText(), new RegExp(`^14/11 07:02:00 baixado ${M(1)} → 900001.3mf$`, 'm'));
  await end(t);
});

test('restart in the middle of a download: estado.json is rewritten at start (ocupado false, interrompida) and the next round goes on from there', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1), M(2)] }, took: { [M(2)]: 'hang' } });
  await quiet(() => t.queue.start());
  await t.queue.runNow();
  await t.clock.runUntil(t.boot + 3 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1), M(2)]);
  assert.strictEqual(t.stateFile().ocupado, true);
  assert.deepStrictEqual(tables.readState(t.db)?.emAndamento, { link: M(2), desde: (t.boot + 90_000) / 1000 });

  // the server dies here; a new one starts on the same database and data folder, 10 min later
  const restart = t.boot + 13 * MIN;
  const clock = fakeClock(restart);
  delete t.took[M(2)];
  const second = fila.createQueue({ clock, actions: t.actions, bootMs: restart });
  await quiet(() => second.start());
  assert.deepStrictEqual(t.stateFile(), { situacao: 'interrompida', link: M(2), quando: restart / 1000, conta: 'Conta A', ocupado: false });
  const state = tables.readState(t.db);
  assert.deepStrictEqual([state?.situacao, state?.emAndamento, state?.painel.situacao], ['interrompida', null, 'interrompida']);
  assert.match(t.logText(), new RegExp(`rodada interrompida pelo reinício do servidor no modelo ${M(2)}$`, 'm'));
  const status = await second.status(null);
  assert.deepStrictEqual([status.situacao, status.rodando, status.ocupado, status.emAndamento], ['interrompida', false, false, null]);

  t.calls.length = 0;
  await second.runNow();
  await clock.runUntil(restart + 10 * MIN);
  assert.deepStrictEqual(t.imported(), [M(2)], 'the model that was interrupted first; the one that has its file is not asked again');
  assert.strictEqual((await second.status(null)).situacao, 'fim');
  second.stop();
  await end(t);
});

test('a server stopped between two models (nothing in progress) starts as parada/servidor, not as still downloading', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1), M(2)] } });
  await t.queue.runNow();
  await t.clock.runUntil(t.boot + 30_000); // M(1) done, waiting the 90 s
  assert.strictEqual(tables.readState(t.db)?.situacao, 'baixando');
  const restart = t.boot + 5 * MIN;
  const second = fila.createQueue({ clock: fakeClock(restart), actions: t.actions, bootMs: restart });
  await quiet(() => second.start());
  const state = tables.readState(t.db);
  assert.deepStrictEqual([state?.situacao, state?.motivo, state?.painel.situacao], ['parada', 'servidor', 'parada']);
  assert.deepStrictEqual(t.stateFile(), { situacao: 'parada', link: '', quando: restart / 1000, conta: 'Conta A', ocupado: false, motivo: 'servidor' });
  assert.match(t.logText(), /parei: servidor \(1 baixados nesta rodada\)$/m);
  second.stop();

  // a finished state is left alone
  const done = setup({ colecoes: { [COL(1)]: [M(1)] } });
  await done.queue.runNow();
  await done.clock.runUntil(done.boot + 5 * MIN);
  const before = tables.readState(done.db);
  const third = fila.createQueue({ clock: fakeClock(done.boot + HOUR), actions: done.actions, bootMs: done.boot + HOUR });
  await quiet(() => third.start());
  assert.deepStrictEqual(tables.readState(done.db), before);
  assert.strictEqual(done.stateFile().situacao, 'fim');
  third.stop();
});

test('stop() (the server is quitting): the clock stops and the round ends as parada/servidor before the next model', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({ start: boot, config: { ligada: true, intervaloMin: 30 }, proxima: boot, colecoes: { [COL(1)]: [M(1), M(2)] }, took: { [M(1)]: 3 * MIN } });
  await quiet(() => t.queue.start());
  await t.clock.runUntil(boot + 6 * MIN);
  await end(t);
  await t.clock.runUntil(boot + 8 * MIN);
  const status = await t.queue.status(null);
  assert.deepStrictEqual([status.situacao, status.motivo, status.rodando], ['parada', 'servidor', false]);
  assert.strictEqual(t.clock.pending(), 0, 'no timer left: neither the 30 s clock nor the 90 s wait');
  await t.clock.runUntil(boot + 5 * HOUR);
  assert.deepStrictEqual(t.imported(), [M(1)]);
  assert.deepStrictEqual(await t.queue.runNow(), { desligando: true }, 'no round starts on a server that is quitting');
});

test('the one-time import runs at start, before the clock; the queue stays off', async () => {
  const t = setup({ config: { ligada: true }, proxima: 0 });
  const inbox = path.join(t.dir, 'fila-importar');
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, 'colecoes.txt'), `# exemplos\n${COL(1)}\n${COL(2)}\n`);
  fs.writeFileSync(path.join(inbox, 'so-stl.txt'), `${M(7)}\n`);
  const seen = await quiet(() => t.queue.start());
  // right after start(), with the clock untouched
  const config = tables.readConfig(t.db);
  assert.strictEqual(config.ligada, false);
  assert.strictEqual(config.importadoEm, t.boot);
  assert.deepStrictEqual(tables.readLists(t.db), { colecoes: [COL(1), COL(2)], ignorar: [], soStl: [M(7)] });
  assert.ok(!fs.existsSync(inbox));
  assert.strictEqual(fs.readdirSync(t.dir).filter((name) => name.startsWith('fila-importado-')).length, 1);
  assert.ok(seen.includes('[Fila] relógio ligado (desligada)'), seen.join('\n'));
  await t.clock.runUntil(t.boot + 2 * HOUR);
  assert.deepStrictEqual(t.calls, []);
  await end(t);

  const on = setup({ config: { ligada: true } });
  assert.ok((await quiet(() => on.queue.start())).includes('[Fila] relógio ligado (ligada)'));
  await end(on);
});

test('M-tabelas: a restored database without the queue tables gets them on the next read, with the queue off', async () => {
  const t = setup({ config: { ligada: true, intervaloMin: 30 }, proxima: 0, colecoes: { [COL(1)]: [M(1)] } });
  await quiet(() => t.queue.start());
  const restored = new Database(path.join(t.dir, 'data', 'restaurado.db'));
  database.db = restored; // what restoring a backup does: another object
  const tablesOf = () => restored.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'jp_fila_%'").get().n;
  assert.strictEqual(tablesOf(), 0);
  const status = await t.queue.status(admin.user);
  assert.strictEqual(tablesOf(), 6);
  assert.deepStrictEqual(status.config, { ligada: false, intervaloMin: 60, janela: null, fuso: null, organizar: false });
  assert.deepStrictEqual([status.situacao, status.painel, status.proxima], [null, null, null]);
  assert.deepStrictEqual(status.listas, { colecoes: [], ignorar: [], soStl: [] });
  await t.clock.runUntil(t.boot + 2 * HOUR);
  assert.deepStrictEqual(t.calls, [], 'the restored queue is off');
  // and it is the restored database that a round uses
  tables.saveLists(restored, { colecoes: [COL(1)], ignorar: [] });
  await t.queue.runNow();
  await t.clock.runUntil(t.boot + 3 * HOUR);
  assert.strictEqual(tables.readState(restored)?.situacao, 'fim');
  assert.strictEqual(tables.readState(t.db), null);
  await end(t);
});

test('a restored copy that says a download is in progress: the page is told nothing is running', async () => {
  const t = setup();
  await quiet(() => t.queue.start());
  tables.writeState(t.db, { situacao: 'baixando', quando: 1, emAndamento: { link: M(3), desde: 1 }, painel: { situacao: 'baixando' } });
  const status = await t.queue.status(null);
  assert.deepStrictEqual([status.rodando, status.ocupado, status.emAndamento, status.painel.situacao], [false, false, null, 'baixando']);
  await end(t);
});

test('M-pendurado: a download past its time limit blocks every new round until it ends', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({ start: boot, config: { ligada: true, intervaloMin: 30 }, proxima: boot, colecoes: { [COL(1)]: [M(1)] }, took: { [M(1)]: 'hang' } });
  const seen = await quiet(async () => {
    t.queue.start();
    await t.clock.runUntil(boot + 5 * MIN + 900_000 - 1);
    assert.strictEqual((await t.queue.status(null)).rodando, true);
    await t.clock.runUntil(boot + 5 * MIN + 900_000);
  });
  assert.ok(
    seen.some((line) => line.includes('[Fila] erro na rodada')),
    'the error also goes to the console'
  );
  let status = await t.queue.status(null);
  assert.deepStrictEqual([status.situacao, status.rodando, status.pendurado, status.ocupado], ['erro', false, true, false]);
  assert.match(String(status.mensagem), /passou de 15 min e foi abandonado/);
  assert.deepStrictEqual(status.emAndamento, { link: M(1), desde: (boot + 5 * MIN) / 1000 });
  assert.strictEqual(t.stateFile().ocupado, false);
  assert.deepStrictEqual(await t.queue.runNow(), { pendurado: true });
  assert.strictEqual(t.callsOf('resetCaptchaPause').length, 0);
  await t.clock.runUntil(boot + 4 * HOUR);
  assert.deepStrictEqual(t.imported(), [M(1)], 'neither the clock nor Run now starts another download');
  assert.strictEqual(t.callsOf('listLinks').length, 1);

  delete t.took[M(1)];
  t.hangs[0]({ status: 'downloaded', saved: ['900001.3mf'] });
  await t.clock.settle();
  status = await t.queue.status(null);
  assert.deepStrictEqual([status.pendurado, status.emAndamento], [false, null]);
  assert.deepStrictEqual(await t.queue.runNow(), { iniciada: true });
  await t.clock.runUntil(boot + 4 * HOUR + 5 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1), M(1)]);
  assert.strictEqual((await t.queue.status(null)).situacao, 'fim');
  await end(t);
});

test('R-erro: an action that fails ends the round in erro, frees the lock and keeps the next round one interval away', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({
    start: boot,
    config: { ligada: true, intervaloMin: 60 },
    proxima: boot,
    colecoes: { [COL(1)]: [M(1)] },
    listError: new Error('MakerWorld answered 500')
  });
  await quiet(async () => {
    t.queue.start();
    await t.clock.runUntil(boot + 6 * MIN);
  });
  const status = await t.queue.status(null);
  assert.deepStrictEqual([status.situacao, status.mensagem, status.rodando], ['erro', 'MakerWorld answered 500', false]);
  assert.strictEqual(status.proxima, boot + 65 * MIN);
  assert.match(t.logText(), /ERRO: MakerWorld answered 500$/m);
  await end(t);
});

test('a database that fails when the round starts: the lock is not left held', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1)] } });
  const good = database.db;
  database.db = { prepare: () => assert.fail('closed'), exec: () => assert.fail('closed') };
  await assert.rejects(() => t.queue.runNow());
  database.db = good;
  assert.deepStrictEqual(await t.queue.runNow(), { iniciada: true });
  await t.clock.runUntil(t.boot + 5 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1)]);
});

test('the log and estado.json never fail the round or the start: a data folder that cannot be written', async () => {
  const t = setup({ colecoes: { [COL(1)]: [M(1)] } });
  fs.writeFileSync(path.join(t.dir, 'fila'), 'a file where the folder should be');
  const seen = await quiet(async () => {
    t.queue.start();
    await t.queue.runNow();
    await t.clock.runUntil(t.boot + 5 * MIN);
  });
  assert.strictEqual(tables.readState(t.db)?.situacao, 'fim');
  assert.deepStrictEqual(t.imported(), [M(1)]);
  assert.ok(seen.some((line) => line.includes('[Fila] não consegui gravar o estado.json')));
  assert.ok(seen.some((line) => line.includes('[Fila] não consegui gravar o log')));
  await end(t);
});

test('start() never throws, even without a database, and the clock still runs', async () => {
  const t = setup({ config: { ligada: true }, proxima: 0, colecoes: { [COL(1)]: [M(1)] } });
  const good = database.db;
  database.db = null;
  const seen = await quiet(async () => {
    t.queue.start();
    await t.clock.runUntil(t.boot + 6 * MIN); // every tick fails, and says so
  });
  assert.ok(seen.some((line) => line.startsWith('[Fila] a fila não subiu direito')));
  assert.ok(seen.some((line) => line.startsWith('[Fila] erro no relógio')));
  database.db = good;
  await t.clock.runUntil(t.boot + 7 * MIN);
  assert.deepStrictEqual(t.imported(), [M(1)]);
  await end(t);
});

test('saving the settings sets the next round: at least 1 min away, one interval after the last start, 5 min after the server start, inside the window', async () => {
  const boot = at('2026-11-14T10:00:00Z');
  const t = setup({ start: boot });
  await quiet(() => t.queue.start());
  t.queue.saveSettings({ ligada: true, intervaloMin: 30 });
  assert.strictEqual((await t.queue.status(null)).proxima, boot + 5 * MIN);
  await t.clock.runUntil(boot + 20 * MIN);
  assert.strictEqual(tables.readConfig(t.db).ultimaInicio, boot + 5 * MIN);
  t.queue.saveSettings({ intervaloMin: 60 });
  assert.strictEqual((await t.queue.status(null)).proxima, boot + 65 * MIN);
  t.queue.saveSettings({ janela: { inicio: '22:00', fim: '06:00' }, fuso: ZONE });
  assert.strictEqual((await t.queue.status(null)).proxima, at('2026-11-15T01:00:00Z'));
  assert.deepStrictEqual((await t.queue.status(null)).config, {
    ligada: true,
    intervaloMin: 60,
    janela: { inicio: '22:00', fim: '06:00' },
    fuso: ZONE,
    organizar: false
  });
  t.queue.saveSettings({ organizar: true });
  assert.strictEqual((await t.queue.status(null)).config.organizar, true);
  assert.strictEqual(tables.readConfig(t.db).ligada, true, 'the others stay');
  // only the five settings of the page are taken
  t.queue.saveSettings(/** @type {any} */ ({ importadoEm: 5, proxima: 7, janela: null }));
  assert.strictEqual(tables.readConfig(t.db).importadoEm, null);
  assert.strictEqual(tables.readConfig(t.db).proxima, boot + 65 * MIN);
  await end(t);
});

test('M-acoes: roles and arguments of the page actions', () => {
  assert.deepStrictEqual(
    ['fila-estado', 'fila-rodar-agora', 'fila-parar', 'fila-salvar-config', 'fila-salvar-listas'].map((name) => [name, requiredRole(name)]),
    [
      ['fila-estado', 'viewer'],
      ['fila-rodar-agora', 'editor'],
      ['fila-parar', 'admin'],
      ['fila-salvar-config', 'admin'],
      ['fila-salvar-listas', 'admin']
    ]
  );
  assert.deepStrictEqual(
    Object.keys(ACTIONS)
      .filter((name) => name.startsWith('fila-'))
      .sort(),
    ['fila-estado', 'fila-parar', 'fila-rodar-agora', 'fila-salvar-config', 'fila-salvar-listas']
  );
  assertActionArgs('fila-estado', []);
  assertActionArgs('fila-parar', []);
  assertActionArgs('fila-salvar-config', [{ ligada: true }]);
  assertActionArgs('fila-salvar-listas', [{ colecoes: [], ignorar: [] }]);
  assert.throws(() => assertActionArgs('fila-salvar-config', []), /argument 1 is required/);
  assert.throws(() => assertActionArgs('fila-salvar-listas', [[]]), /must be an object/);
  assert.throws(() => assertActionArgs('fila-parar', [{}]), /at most 0/);
  for (const name of Object.keys(ACTIONS).filter((action) => action.startsWith('fila-'))) assert.ok(handler(name), `${name} has no handler`);
});

test('M-acoes: the handlers answer the page through the started queue (singleton), and start() is idempotent', async () => {
  const t = setup({
    colecoes: { [COL(1)]: [M(1), M(2)] },
    took: { [M(1)]: 3 * MIN },
    accounts: [{ account: 'a@exemplo.invalid', name: 'Conta A', active: true }, { account: 'b@exemplo.invalid' }]
  });
  await assert.rejects(() => handler('fila-estado')(viewer), /A fila ainda não foi iniciada/);
  await quiet(() => fila.start({ clock: t.clock, actions: t.actions, bootMs: t.boot }));
  const other = setup();
  await quiet(() => fila.start({ clock: other.clock, actions: other.actions, bootMs: other.boot })); // ignored
  process.env.JUSTTPRINT_USER_DATA = t.dir;
  database.db = t.db;

  const seenByViewer = await handler('fila-estado')(viewer);
  assert.deepStrictEqual(Object.keys(seenByViewer).sort(), [
    'config',
    'conta',
    'contas',
    'emAndamento',
    'link',
    'manual',
    'mensagem',
    'motivo',
    'ocupado',
    'painel',
    'pendurado',
    'podeMudar',
    'proxima',
    'quando',
    'rodando',
    'situacao'
  ]);
  assert.deepStrictEqual([seenByViewer.podeMudar, seenByViewer.contas, seenByViewer.rodando], [false, 2, false]);
  const seenByAdmin = await handler('fila-estado')(admin);
  assert.strictEqual(seenByAdmin.podeMudar, true);
  assert.deepStrictEqual(seenByAdmin.listas, { colecoes: [COL(1)], ignorar: [], soStl: [] });

  // refused settings store nothing
  for (const bad of [
    { intervaloMin: 45 },
    { janela: { inicio: '25:00', fim: '06:00' } },
    { fuso: 'Lua/Marte' },
    { janela: { inicio: '08:00', fim: '08:00' } }
  ]) {
    await assert.rejects(() => handler('fila-salvar-config')(admin, { ligada: true, ...bad }), `${JSON.stringify(bad)} should be refused`);
    assert.strictEqual(tables.readConfig(t.db).ligada, false);
  }
  const saved = await handler('fila-salvar-config')(admin, { ligada: true, intervaloMin: 120, janela: { inicio: '08:00', fim: '18:00' }, fuso: ZONE });
  assert.deepStrictEqual(saved.config, { ligada: true, intervaloMin: 120, janela: { inicio: '08:00', fim: '18:00' }, fuso: ZONE, organizar: false });
  await assert.rejects(() => handler('fila-salvar-config')(admin, { organizar: 'sim' }), /organizar/);
  assert.strictEqual(saved.proxima, at('2026-11-14T11:00:00Z'), '08:00 in the zone');
  await handler('fila-salvar-config')(admin, { ligada: false });

  const lists = await handler('fila-salvar-listas')(admin, { colecoes: [COL(2), COL(1)], ignorar: [{ link: M(9), comentario: 'exemplo' }] });
  assert.deepStrictEqual(lists.listas, { colecoes: [COL(2), COL(1)], ignorar: [{ link: M(9), comentario: 'exemplo' }], soStl: [] });
  await assert.rejects(() => handler('fila-salvar-listas')(admin, { colecoes: 'x' }));

  assert.deepStrictEqual(await handler('fila-parar')(admin), { semRodada: true });
  assert.deepStrictEqual(await handler('fila-rodar-agora')(admin), { iniciada: true });
  assert.deepStrictEqual(await handler('fila-rodar-agora')(admin), { jaRodando: true });
  assert.strictEqual((await handler('fila-estado')(viewer)).rodando, true);
  assert.deepStrictEqual(await handler('fila-parar')(admin), { parando: true });
  await t.clock.runUntil(t.boot + 4 * MIN);
  assert.strictEqual((await handler('fila-estado')(viewer)).motivo, 'pedido');

  // before-quit reaches the queue
  require('../runtime').app.emit('before-quit', {});
  assert.deepStrictEqual(await handler('fila-rodar-agora')(admin), { desligando: true });
});

test('realClock: sleep resolves, an aborted sleep is dropped, and a pending sleep does not keep the process alive', async () => {
  const { realClock } = fila;
  assert.ok(Math.abs(realClock.now() - Date.now()) < 1000);
  const before = Date.now();
  await realClock.sleep(30);
  assert.ok(Date.now() - before >= 25);

  const cancel = new AbortController();
  let fired = false;
  realClock.sleep(30, cancel.signal).then(() => (fired = true));
  cancel.abort();
  await realClock.sleep(80);
  assert.strictEqual(fired, false);
  let late = false;
  realClock.sleep(10, cancel.signal).then(() => (late = true));
  await realClock.sleep(40);
  assert.strictEqual(late, false, 'a signal already aborted: no timer at all');

  // one listener per sleep would pile up on the clock's signal, one every 30 s
  const loop = new AbortController();
  const events = require('events');
  for (let i = 0; i < 30; i++) await realClock.sleep(1, loop.signal);
  assert.strictEqual(events.getEventListeners(loop.signal, 'abort').length, 0);

  const child = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, 'index.js'))}).realClock.sleep(600000)`], {
    timeout: 20_000,
    env: { ...process.env, JUSTTPRINT_USER_DATA: root }
  });
  assert.strictEqual(child.status, 0, `the process should end by itself: ${child.signal || child.stderr}`);
});

test('the server starts the queue right after the environment settings, before it listens; the old request-file handler is gone', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
  const line = appJs.indexOf("require('./fila-backup').start();");
  assert.ok(line > appJs.indexOf('  applyEnvironment();\n'), 'after applyEnvironment()');
  assert.ok(line > 0 && line < appJs.indexOf('await startHttpServer('), 'before the HTTP server');
  const makerworld = fs.readFileSync(path.join(__dirname, '..', 'ipc', 'makerworld.js'), 'utf8');
  assert.ok(!makerworld.includes('fila-rodar-agora') && !makerworld.includes('fila-agora'), 'ipc/makerworld.js has nothing of the queue left');
});

(async () => {
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log('ok ' + name);
    } catch (err) {
      console.error('FAIL ' + name + ': ' + (err && err.stack));
      process.exitCode = 1;
    }
  }
  database.db = null;
  fs.rmSync(root, { recursive: true, force: true });
})();
