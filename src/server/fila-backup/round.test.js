#!/usr/bin/env node
'use strict';

// Tests for one round of the backup queue (round.js), with fake actions and a virtual clock: no
// network and no real waiting. The clock only moves when the round waits for it (sleep), so 90 s
// between models takes no time here.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const tables = require('./tables');
const { runRound } = require('./round');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-round-'));
let counter = 0;
const newDb = () => new Database(path.join(dir, `r${++counter}.db`));

/** @type {{ name: string, fn: () => Promise<void> | void }[]} */
const tests = [];
/** @param {string} name @param {() => Promise<void> | void} fn */
const test = (name, fn) => tests.push({ name, fn });

const T0 = Date.parse('2026-11-14T00:30:00Z');
const S0 = T0 / 1000;
/** @param {number} n */
const M = (n) => `https://makerworld.com/en/models/${900000 + n}`;
/** @param {number} n */
const PT = (n) => `https://makerworld.com/pt/models/${900000 + n}`;
/** @param {number} n */
const COL = (n) => `https://makerworld.com/en/collections/${910000 + n}`;
const LIMIT_WARNING = 'Not downloaded: You have reached the daily download limit. The online model stays.';
const LOGIN_WARNING = 'Not downloaded: sign in to MakerWorld to download. The online model stays.';
const ROBOT_TEXT = 'MakerWorld wants to check that you are not a robot, which only a browser can do. Try again in 30 min';
const ROBOT_WARNING = `Not downloaded: ${ROBOT_TEXT}. The online model stays.`;
const NO_PROFILE_WARNING =
  'Not downloaded: This model has no print profile to download. MakerWorld only lets a browser download its separate files: open it on MakerWorld. The online model stays.';
const ACCOUNTS = [
  { account: 'a@exemplo.invalid', name: 'Conta A', active: true },
  { account: 'b@exemplo.invalid', name: 'Conta B', active: false },
  { account: 'c@exemplo.invalid', name: 'Conta C', active: false },
  { account: 'd@exemplo.invalid', name: 'Conta D', active: false }
];

/**
 * A clock whose time only moves when everything else is waiting: each turn lets every pending
 * promise settle, then jumps to the earliest timer. A sleep given an AbortSignal is dropped on abort.
 * @param {number} start
 */
function fakeClock(start) {
  let now = start;
  let seq = 0;
  /** @type {{ at: number, seq: number, resolve: () => void }[]} */
  const timers = [];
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
    pending: () => timers.length,
    /** @template T @param {Promise<T>} promise @returns {Promise<T>} */
    async drive(promise) {
      let settled = false;
      promise.then(
        () => (settled = true),
        () => (settled = true)
      );
      for (;;) {
        await new Promise((resolve) => setImmediate(resolve));
        if (settled) return promise;
        if (!timers.length) throw new Error('the round is stuck: it waits for something that never comes and no timer is set');
        timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
        const timer = /** @type {{ at: number, resolve: () => void }} */ (timers.shift());
        now = timer.at;
        timer.resolve();
      }
    }
  };
}

/**
 * A fake library behind fake actions.
 * opts: colecoes (queue list), ignorar, soStl, use ({ account: seconds }), fuso, accounts,
 * library ({ link: filePath }, `url::` = link only), remote ({ collection url: { title, links } | Error }),
 * libCollections ([{ id, name, smart, models: [{ filePath, source }] }]), details ({ link: [downloaded, profiles] }),
 * imports / completes ({ link: [answer, …] } in order; 'hang' never answers; an Error is thrown; `keepsLink` leaves the model link-only),
 * during (called inside importLink), realCheckLinks (answers checkLinks instead of the library map), organizar (the setting on), place (answers placeInCollection;
 * by default "all added").
 * @param {any} [opts]
 */
function setup(opts = {}) {
  const db = newDb();
  tables.saveLists(db, { colecoes: opts.colecoes || [], ignorar: (opts.ignorar || []).map((/** @type {string} */ link) => ({ link, comentario: '' })) });
  for (const link of opts.soStl || []) tables.addSoStl(db, link, 1);
  for (const [conta, segundos] of Object.entries(opts.use || {})) tables.noteAccountUse(db, conta, Number(segundos));
  if (opts.fuso) tables.saveConfig(db, { fuso: opts.fuso });
  if (opts.organizar) tables.saveConfig(db, { organizar: true });
  const clock = fakeClock(opts.start ?? T0);
  /** @type {Map<string, string>} */
  const library = new Map(Object.entries(opts.library || {}));
  /** @type {{ account: string, name: string, active: boolean }[]} */
  const accounts = (opts.accounts || []).map((/** @type {any} */ a) => ({ ...a }));
  /** @type {{ name: string, arg: any, at: number, conta: string | null }[]} */
  const calls = [];
  /** @type {string[]} */
  const lines = [];
  /** @type {any[]} */
  const files = [];
  /** @type {((value: any) => void)[]} */
  const hangs = [];
  const active = () => (accounts.find((a) => a.active) || { account: null }).account;
  /** @param {string} name @param {any} arg */
  const record = (name, arg) => calls.push({ name, arg, at: clock.now(), conta: active() });
  /** @param {any} map @param {string} link */
  const next = (map, link) => (map && map[link] && map[link].length ? map[link].shift() : undefined);
  /** @param {string} link */
  const number = (link) => link.slice(link.lastIndexOf('/') + 1);
  const actions = {
    accounts: () => accounts.map((a) => ({ ...a })),
    /** @param {string} account */
    activate: (account) => {
      record('activate', account);
      for (const a of accounts) a.active = a.account === account;
    },
    libraryCollections: () => (opts.libCollections || []).map((/** @type {any} */ { models, ...c }) => c),
    /** @param {number} id */
    collectionModels: (id) => opts.libCollections.find((/** @type {any} */ c) => c.id === id).models,
    /** @param {string} url */
    listLinks: async (url) => {
      record('listLinks', url);
      const answer = opts.remote[url];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    /** @param {string} text */
    checkLinks: (text) => {
      record('checkLinks', text);
      if (opts.realCheckLinks) return opts.realCheckLinks(text);
      return {
        links: text
          .split('\n')
          .filter(Boolean)
          .map((url) => ({ url, existing: library.has(url) ? { filePath: library.get(url) } : null }))
      };
    },
    /** @param {string} url */
    importLink: async (url) => {
      record('importLink', url);
      const answer = next(opts.imports, url);
      if (opts.during) opts.during(url);
      if (answer === 'hang') return new Promise((resolve) => hangs.push(resolve));
      if (answer instanceof Error) throw answer;
      const result = answer || { status: 'downloaded', saved: [`${number(url)}.3mf`], name: `Modelo ${number(url)}` };
      if (result.status !== 'downloaded') return result;
      // `keepsLink`: files still missing, the link-only model stays (as site-files.js does for Creality Cloud)
      if (result.keepsLink) return result;
      const filePath = `/biblioteca/${number(url)}/${number(url)}.3mf`;
      library.set(url, filePath);
      // the main file, as link-import.js answers (an answer may give its own, or none)
      return 'filePath' in result ? result : { ...result, filePath };
    },
    /** @param {string} url */
    siteDetails: async (url) => {
      record('siteDetails', url);
      const [downloaded, profiles] = opts.details[url];
      return { details: { profiles: Array(profiles).fill({}) }, downloads: Array(downloaded).fill({}) };
    },
    /** @param {string} url */
    downloadProfiles: async (url) => {
      record('downloadProfiles', url);
      const answer = next(opts.completes, url);
      if (opts.during) opts.during(url);
      if (answer === 'hang') return new Promise((resolve) => hangs.push(resolve));
      return answer || { result: { saved: ['perfil.3mf'], warning: null }, error: '' };
    },
    modelReferences: () => {
      record('modelReferences', null);
      return [...library].map(([, filePath], i) => ({ id: i + 1, filePath }));
    },
    // Creality Cloud's sign-in, when the test gives one (`creality`: true or false)
    ...(opts.creality === undefined ? {} : { crealitySignedIn: () => record('crealitySignedIn', null) && opts.creality }),
    /** @param {string} name @param {string[]} paths */
    placeInCollection: (name, paths) => {
      record('placeInCollection', { name, paths: [...paths] });
      if (opts.place) return opts.place(name, paths);
      return { id: 1, name, created: false, added: paths.length, smart: false };
    }
  };
  /** @param {any} [extra] `during` goes to the fake import, the rest to the round */
  const run = ({ during, ...extra } = {}) => {
    if (during) opts.during = during;
    return clock.drive(
      runRound({
        db,
        actions,
        clock,
        log: (/** @type {string} */ line) => lines.push(line),
        writeStateFile: (/** @type {any} */ state) => files.push({ ...state }),
        shouldStop: () => null,
        ...extra
      })
    );
  };
  /** @param {string} name */
  const callsOf = (name) => calls.filter((c) => c.name === name);
  const texts = () => lines.map((line) => line.replace(/^\d\d\/\d\d \d\d:\d\d:\d\d (UTC )?/, ''));
  return { db, clock, calls, callsOf, lines, texts, files, run, hangs, library, accounts, lastFile: () => files[files.length - 1] };
}

/** Runs fn with console.error captured (the round reports unexpected errors there). @param {() => Promise<void>} fn */
async function quietErrors(fn) {
  const original = console.error;
  /** @type {any[]} */
  const seen = [];
  console.error = (...args) => seen.push(args);
  try {
    await fn();
  } finally {
    console.error = original;
  }
  return seen;
}

// ---------------------------------------------------------------- R-90s

test('R-90s: 90 000 ms between models, also after an account switch; 0 ms before the retry; none after PAREI', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2), M(3)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3) },
    accounts: ACCOUNTS.slice(0, 2),
    imports: { [M(2)]: [{ status: 'exists', warning: LIMIT_WARNING }] }
  });
  const result = await w.run();
  assert.strictEqual(result.fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => [c.arg, c.at - T0, c.conta]),
    [
      [M(1), 0, 'a@exemplo.invalid'],
      [M(2), 90000, 'a@exemplo.invalid'],
      [M(2), 90000, 'b@exemplo.invalid'],
      [M(3), 180000, 'b@exemplo.invalid']
    ]
  );
  assert.strictEqual(w.clock.now() - T0, 270000, 'the last model is followed by its 90 s too');
  assert.strictEqual(w.clock.pending(), 0, 'no timer left behind (each time-limit timer is cancelled)');

  const stopped = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    imports: { [M(1)]: [{ status: 'exists', warning: ROBOT_WARNING }] }
  });
  assert.strictEqual((await stopped.run()).fim, 'verificacao');
  assert.strictEqual(stopped.clock.now(), T0, 'no wait after PAREI');
});

test('R-90s: half-downloaded models wait only after one that was missing profiles', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(4), M(5), M(6)] } },
    library: { [M(4)]: '/biblioteca/4.3mf', [M(5)]: '/biblioteca/5.3mf', [M(6)]: 'url::' + M(6) },
    details: { [M(4)]: [3, 3], [M(5)]: [2, 3] }
  });
  await w.run();
  assert.deepStrictEqual(
    w.calls.filter((c) => ['importLink', 'siteDetails', 'downloadProfiles'].includes(c.name)).map((c) => [c.name, c.arg, c.at - T0]),
    [
      ['importLink', M(6), 0],
      ['siteDetails', M(4), 90000],
      ['siteDetails', M(5), 90000],
      ['downloadProfiles', M(5), 90000]
    ]
  );
  assert.strictEqual(w.clock.now() - T0, 180000);
});

// ---------------------------------------------------------------- R-troca, R-login

test('R-troca: limit → least recently used free account; login also switches (D15); PAREI limite/limite when none is left', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    accounts: ACCOUNTS,
    use: { 'a@exemplo.invalid': 200, 'b@exemplo.invalid': 300, 'd@exemplo.invalid': 100 },
    imports: {
      [M(1)]: [
        { status: 'exists', warning: LIMIT_WARNING },
        { status: 'exists', warning: LOGIN_WARNING }
      ],
      [M(2)]: [
        { status: 'exists', warning: LIMIT_WARNING },
        { status: 'exists', warning: LIMIT_WARNING }
      ]
    }
  });
  const result = await w.run();
  assert.deepStrictEqual(result, { fim: 'limite', baixados: 1, hung: null });
  assert.deepStrictEqual(
    w.callsOf('activate').map((c) => c.arg),
    ['c@exemplo.invalid', 'd@exemplo.invalid', 'b@exemplo.invalid']
  );
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => [c.arg, c.conta]),
    [
      [M(1), 'a@exemplo.invalid'],
      [M(1), 'c@exemplo.invalid'],
      [M(1), 'd@exemplo.invalid'],
      [M(2), 'd@exemplo.invalid'],
      [M(2), 'b@exemplo.invalid']
    ]
  );
  const texts = w.texts();
  for (const line of [
    'limite diário na conta Conta A: troquei para Conta C',
    'limite diário na conta Conta C: troquei para Conta D',
    'limite diário na conta Conta D: troquei para Conta B',
    `PAREI (1 baixados nesta rodada): ${LIMIT_WARNING}`
  ])
    assert.ok(texts.includes(line), `log has: ${line}`);
  assert.deepStrictEqual(w.lastFile(), { situacao: 'limite', link: PT(2), quando: S0 + 90, conta: 'Conta B', ocupado: false, motivo: 'limite' });
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.situacao, 'limite');
  assert.strictEqual(state.motivo, 'limite');
  assert.deepStrictEqual(tables.readAccountUse(w.db), {
    'a@exemplo.invalid': 200,
    'b@exemplo.invalid': S0 + 90,
    'c@exemplo.invalid': S0,
    'd@exemplo.invalid': S0
  });
});

test('R-troca: every account without a sign-in → limite with motivo "login"; no account at all → the same', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) },
    accounts: ACCOUNTS.slice(0, 2),
    imports: {
      [M(1)]: [
        { status: 'exists', warning: LOGIN_WARNING },
        { status: 'exists', warning: LOGIN_WARNING }
      ]
    }
  });
  assert.strictEqual((await w.run()).fim, 'limite');
  assert.deepStrictEqual(
    w.callsOf('activate').map((c) => c.arg),
    ['b@exemplo.invalid']
  );
  assert.deepStrictEqual(w.lastFile(), { situacao: 'limite', link: PT(1), quando: S0, conta: 'Conta B', ocupado: false, motivo: 'login' });

  const none = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) },
    imports: { [M(1)]: [{ status: 'exists', warning: LOGIN_WARNING }] }
  });
  assert.strictEqual((await none.run()).fim, 'limite');
  assert.deepStrictEqual(none.lastFile(), { situacao: 'limite', link: PT(1), quando: S0, conta: '', ocupado: false, motivo: 'login' });
});

test('R-login: completing profiles, { signIn: true } from makerworld-download also switches account (D15)', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: '/biblioteca/1.3mf' },
    details: { [M(1)]: [1, 3] },
    accounts: ACCOUNTS.slice(0, 2),
    completes: {
      [M(1)]: [
        { result: { signIn: true, error: 'Your MakerWorld sign-in has expired. Sign in again' }, error: '' },
        { result: { saved: ['x.3mf', 'y.3mf'], warning: null }, error: '' }
      ]
    }
  });
  const result = await w.run();
  assert.strictEqual(result.fim, 'fim');
  assert.strictEqual(result.baixados, 1);
  assert.deepStrictEqual(
    w.callsOf('activate').map((c) => c.arg),
    ['b@exemplo.invalid']
  );
  assert.deepStrictEqual(
    w.callsOf('downloadProfiles').map((c) => [c.conta, c.at - T0]),
    [
      ['a@exemplo.invalid', 0],
      ['b@exemplo.invalid', 0]
    ]
  );
  const texts = w.texts();
  assert.ok(texts.includes('limite diário na conta Conta A: troquei para Conta B'));
  assert.ok(texts.includes('  + 2 perfis'));
});

// ---------------------------------------------------------------- R-robo

test('R-robo: the robot check never switches account; verificacao with the /pt/ link; nothing else is called', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(2), M(3)] } },
    library: { [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3) },
    accounts: ACCOUNTS.slice(0, 2),
    imports: { [M(2)]: [{ status: 'exists', warning: ROBOT_WARNING }] }
  });
  const result = await w.run();
  assert.strictEqual(result.fim, 'verificacao');
  assert.strictEqual(w.callsOf('activate').length, 0);
  assert.deepStrictEqual(
    w.calls.map((c) => c.name),
    ['listLinks', 'checkLinks', 'importLink']
  );
  assert.deepStrictEqual(w.lastFile(), { situacao: 'verificacao', link: PT(2), quando: S0, conta: 'Conta A', ocupado: false });
  assert.ok(w.texts().includes(`PAREI (0 baixados nesta rodada): ${ROBOT_WARNING.slice(0, 120)}`));
});

// ---------------------------------------------------------------- R-pular

test('R-pular: STL-only and ignored models are skipped (also ignored pending ones, D6); "no print profile" is remembered', async () => {
  const opts = {
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2), M(3), M(4)] } },
    library: {
      [M(1)]: 'url::' + M(1),
      [M(2)]: 'url::' + M(2),
      [M(3)]: '/biblioteca/3.3mf',
      [M(4)]: 'url::' + M(4),
      [M(5)]: 'url::' + M(5),
      [M(6)]: 'url::' + M(6)
    },
    soStl: [M(1), M(5)],
    ignorar: [M(2), M(3), M(6)],
    details: {},
    imports: { [M(4)]: [{ status: 'exists', warning: NO_PROFILE_WARNING }] }
  };
  const w = setup(opts);
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [M(4)]
  );
  assert.strictEqual(w.callsOf('siteDetails').length, 0, 'an ignored model with a file is not even looked up');
  assert.ok(w.texts().includes(`só STL (baixar à mão no navegador; anotado na lista Só STL): ${M(4)}`));
  assert.deepStrictEqual(tables.readLists(w.db).soStl, [M(1), M(5), M(4)]);
  const painel = /** @type {any} */ (tables.readState(w.db)).painel;
  assert.deepStrictEqual(painel.colecoes[0], { titulo: 'Exemplo 1', link: COL(1), total: 4, faltam: 0, so_stl: [M(1), M(4)] });
  assert.deepStrictEqual(painel.links, { total: 3, faltam: 0, so_stl: [M(1), M(4), M(5)], sem_colecao: 0 });

  // the next round does not try it again
  const before = w.callsOf('importLink').length;
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.strictEqual(w.callsOf('importLink').length, before);
});

// ---------------------------------------------------------------- R-painel, R-minhas

test('R-painel / R-minhas: the panel has exactly the keys the page reads; clean title; library collections', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: '/biblioteca/2.3mf', [M(3)]: 'url::' + M(3), [M(7)]: '/biblioteca/7.stl' },
    details: { [M(2)]: [1, 1] },
    libCollections: [
      {
        id: 1,
        name: 'zeta',
        smart: false,
        models: [{ filePath: 'url::' + M(1) }, { filePath: '/biblioteca/2.3mf', source: M(2) }, { filePath: '/biblioteca/2b.3mf', source: M(2) }]
      },
      { id: 2, name: 'Alfa', smart: false, models: [{ filePath: 'url::' + M(3) }] },
      { id: 3, name: 'Pesquisa', smart: true, models: [{ filePath: 'url::' + M(3) }] },
      { id: 4, name: 'Sem MakerWorld', smart: false, models: [{ filePath: '/biblioteca/x.stl', source: '' }] }
    ]
  });
  const result = await w.run();
  assert.strictEqual(result.baixados, 2);
  const state = /** @type {any} */ (tables.readState(w.db));
  const painel = state.painel;
  assert.deepStrictEqual(Object.keys(painel).sort(), ['baixados', 'colecoes', 'inicio', 'link', 'links', 'minhas', 'quando', 'situacao', 'ultimo']);
  assert.strictEqual(painel.situacao, 'fim');
  assert.strictEqual(painel.inicio, S0);
  assert.strictEqual(painel.link, '');
  assert.strictEqual(painel.baixados, 2);
  assert.deepStrictEqual(painel.ultimo, { link: M(3), nome: '900003.3mf', quando: S0 + 90 });
  assert.deepStrictEqual(painel.colecoes, [{ titulo: 'Exemplo 1', link: COL(1), total: 2, faltam: 0, so_stl: [], coberta_por: 'zeta' }]);
  assert.deepStrictEqual(painel.minhas, [
    { titulo: 'Alfa', id: 2, total: 1, faltam: 0, so_stl: [] },
    { titulo: 'zeta', id: 1, total: 2, faltam: 0, so_stl: [] }
  ]);
  assert.deepStrictEqual(painel.links, { total: 1, faltam: 0, so_stl: [], sem_colecao: 0 });
  assert.ok(w.texts().includes('Collection "Exemplo 1" by Fulano: 1 de 2 sem arquivo'), 'the log keeps the raw title');
});

test('R-minhas: before any download the library collections count what is still missing', async () => {
  const w = setup({
    library: { [M(1)]: 'url::' + M(1), [M(3)]: 'url::' + M(3) },
    soStl: [M(3)],
    libCollections: [{ id: 9, name: 'Exemplo 2', smart: false, models: [{ filePath: 'url::' + M(1) }, { filePath: 'url::' + M(3) }] }]
  });
  /** @type {any[]} */
  const panels = [];
  assert.strictEqual((await w.run({ during: () => panels.push(/** @type {any} */ (tables.readState(w.db)).painel) })).fim, 'fim');
  // read inside the only download: the panel already shows the collection and the link-only line
  assert.deepStrictEqual(panels[0].minhas, [{ titulo: 'Exemplo 2', id: 9, total: 2, faltam: 1, so_stl: [M(3)] }]);
  assert.deepStrictEqual(panels[0].links, { total: 2, faltam: 1, so_stl: [M(3)], sem_colecao: 0 });
  assert.strictEqual(panels[0].situacao, 'conferindo');
});

// ---------------------------------------------------------------- R-ordem, R-links

test('R-ordem / R-links: list order; in each collection pending first, then half-downloaded; then link-only models; fim', async () => {
  const w = setup({
    colecoes: [COL(2), COL(1)],
    remote: {
      [COL(1)]: { title: 'Exemplo 1', links: [M(3)] },
      [COL(2)]: { title: 'Exemplo 2', links: [M(2), M(1)] }
    },
    library: {
      [M(1)]: 'url::' + M(1),
      [M(2)]: '/biblioteca/2.3mf',
      [M(3)]: 'url::' + M(3),
      [M(4)]: 'url::' + M(4),
      [M(9)]: 'url::https://www.printables.com/model/1'
    },
    details: { [M(2)]: [1, 2] }
  });
  const result = await w.run();
  assert.deepStrictEqual(result, { fim: 'fim', baixados: 4, hung: null });
  assert.deepStrictEqual(
    w.calls.map((c) => [c.name, c.name === 'checkLinks' ? c.arg.split('\n').length : c.arg]),
    [
      ['listLinks', COL(2)],
      ['checkLinks', 2],
      ['importLink', M(1)],
      ['siteDetails', M(2)],
      ['downloadProfiles', M(2)],
      ['listLinks', COL(1)],
      ['checkLinks', 1],
      ['importLink', M(3)],
      ['modelReferences', null],
      ['importLink', M(4)]
    ]
  );
  const texts = w.texts();
  assert.ok(texts.includes('biblioteca: 1 modelos do MakerWorld só como link'));
  assert.strictEqual(texts[texts.length - 1], 'todas as coleções da lista e os links da biblioteca estão com arquivo (4 baixados nesta rodada)');
  assert.deepStrictEqual(w.lastFile(), { situacao: 'fim', link: '', quando: S0 + 360, conta: '', ocupado: false });
});

test('R-links / R-outro: "outro resultado" is logged, the round goes on after 90 s, and the model is tried again as link-only', async () => {
  const other = 'Not downloaded: MakerWorld answered 500. The online model stays.';
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    imports: { [M(1)]: [{ status: 'exists', warning: other }] }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => [c.arg, c.at - T0]),
    [
      [M(1), 0],
      [M(2), 90000],
      [M(1), 180000]
    ]
  );
  assert.ok(w.texts().includes(`outro resultado ${M(1)} exists ${other}`));
});

// ---------------------------------------------------------------- R-baixou

test('R-baixou: "downloaded" counts even with a warning; saved names in the log; link-only line counts sem_colecao', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1), [M(3)]: 'url::' + M(3), [M(4)]: 'url::' + M(4) },
    accounts: ACCOUNTS.slice(0, 2),
    libCollections: [{ id: 5, name: 'Exemplo 3', smart: false, models: [{ filePath: 'url::' + M(1) }, { filePath: 'url::' + M(3) }] }],
    imports: {
      [M(1)]: [{ status: 'downloaded', saved: ['Um.3mf', 'Dois.3mf'], name: 'Um', warning: 'Some profiles were not downloaded: daily download limit' }],
      [M(4)]: [{ status: 'downloaded', saved: [], name: 'Quatro' }]
    }
  });
  /** @type {any[]} */
  const linksLines = [];
  const result = await w.run({
    during: () => linksLines.push(/** @type {any} */ (tables.readState(w.db)).painel.links)
  });
  assert.deepStrictEqual(result, { fim: 'fim', baixados: 3, hung: null });
  assert.strictEqual(w.callsOf('activate').length, 0, 'a download with a warning is a download');
  const texts = w.texts();
  assert.ok(texts.includes(`baixado ${M(1)} → Um.3mf, Dois.3mf`));
  assert.ok(texts.includes(`baixado ${M(4)} → Quatro`));
  // the link-only line, read inside each import: M(3) is in a library collection, M(4) is not
  assert.deepStrictEqual(linksLines.slice(1), [
    { total: 2, faltam: 2, so_stl: [], sem_colecao: 1 },
    { total: 2, faltam: 1, so_stl: [], sem_colecao: 1 }
  ]);
  const painel = /** @type {any} */ (tables.readState(w.db)).painel;
  assert.deepStrictEqual(painel.links, { total: 2, faltam: 0, so_stl: [], sem_colecao: 0 });
  assert.deepStrictEqual(painel.minhas, [{ titulo: 'Exemplo 3', id: 5, total: 2, faltam: 0, so_stl: [] }]);
  assert.deepStrictEqual(painel.ultimo, { link: M(4), nome: 'Quatro', quando: S0 + 180 });
  assert.strictEqual(tables.readAccountUse(w.db)['a@exemplo.invalid'], S0 + 180);
});

// ---------------------------------------------------------------- R-metade

test('R-metade: 2 of 3 profiles → one makerworld-download; 3 of 3 → none; robot while completing → PAREI', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2), M(3), M(4)] } },
    library: { [M(1)]: '/biblioteca/1.3mf', [M(2)]: '/biblioteca/2.3mf', [M(3)]: '/biblioteca/3.3mf', [M(4)]: '/biblioteca/4.3mf' },
    details: { [M(1)]: [2, 3], [M(2)]: [3, 3], [M(3)]: [1, 3], [M(4)]: [0, 3] },
    accounts: ACCOUNTS.slice(0, 2),
    completes: {
      [M(1)]: [{ result: { saved: ['p3.3mf'], warning: 'One profile failed' }, error: '' }],
      [M(3)]: [{ result: null, error: ROBOT_TEXT }]
    }
  });
  const result = await w.run();
  assert.deepStrictEqual(result, { fim: 'verificacao', baixados: 1, hung: null });
  assert.deepStrictEqual(
    w.callsOf('downloadProfiles').map((c) => [c.arg, c.at - T0]),
    [
      [M(1), 0],
      [M(3), 90000]
    ]
  );
  assert.strictEqual(w.callsOf('activate').length, 0);
  assert.deepStrictEqual(w.texts(), [
    `completando ${M(1)}: 2 de 3 perfis`,
    '  + 1 perfis',
    '  aviso: One profile failed',
    `completando ${M(3)}: 1 de 3 perfis`,
    `PAREI (1 baixados nesta rodada): ${ROBOT_TEXT.slice(0, 120)}`
  ]);
  assert.deepStrictEqual(w.lastFile(), { situacao: 'verificacao', link: PT(3), quando: S0 + 90, conta: 'Conta A', ocupado: false });
});

// ---------------------------------------------------------------- R-arquivo

test('R-arquivo: estado.json fields, ocupado while a model downloads, em_andamento in the database; log stamp in the saved zone', async () => {
  /** @type {any[]} */
  const inside = [];
  const w = setup({
    fuso: 'America/Argentina/Buenos_Aires',
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) },
    accounts: ACCOUNTS.slice(0, 1)
  });
  await w.run({ during: () => inside.push({ file: w.lastFile(), state: tables.readState(w.db) }) });
  assert.strictEqual(inside[0].file.ocupado, true);
  assert.deepStrictEqual(inside[0].state.emAndamento, { link: M(1), desde: S0 });
  assert.ok(w.lines.includes(`13/11 21:30:00 baixado ${M(1)} → 900001.3mf`), w.lines.join('\n'));
  assert.deepStrictEqual(w.lastFile(), { situacao: 'fim', link: '', quando: S0 + 90, conta: 'Conta A', ocupado: false });
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.emAndamento, null);
  assert.strictEqual(state.situacao, 'fim');
  assert.strictEqual(state.quando, S0 + 90);
  assert.strictEqual(state.conta, 'Conta A');

  const utc = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) }
  });
  await utc.run();
  assert.ok(utc.lines.includes(`14/11 00:30:00 UTC baixado ${M(1)} → 900001.3mf`), utc.lines.join('\n'));
});

// ---------------------------------------------------------------- R-erro

test('R-erro: an action that throws ends the round in "erro" with the message (V4); a failed download clears em_andamento', async () => {
  const w = setup({ colecoes: [COL(1)], remote: { [COL(1)]: new Error('sem rede') } });
  /** @type {any} */
  let result;
  const errors = await quietErrors(async () => {
    result = await w.run();
  });
  assert.deepStrictEqual(result, { fim: 'erro', baixados: 0, hung: null });
  assert.ok(errors.length >= 1, 'also reported on the console');
  // the only collection could not be listed: said for it, then the round's error (R-colecao)
  assert.deepStrictEqual(w.texts(), [`${COL(1)}: não consegui ler a coleção, pulei: sem rede`, 'ERRO: sem rede']);
  assert.deepStrictEqual(w.lastFile(), { situacao: 'erro', link: '', quando: S0, conta: '', ocupado: false, mensagem: 'sem rede' });
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.situacao, 'erro');
  assert.strictEqual(state.mensagem, 'sem rede');

  const failed = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    imports: { [M(1)]: [new Error('There is no Upload folder')] }
  });
  await quietErrors(async () => {
    result = await failed.run();
  });
  assert.strictEqual(result.fim, 'erro');
  assert.deepStrictEqual(
    failed.callsOf('importLink').map((c) => c.arg),
    [M(1)]
  );
  assert.strictEqual(/** @type {any} */ (tables.readState(failed.db)).emAndamento, null);
  assert.strictEqual(failed.lastFile().ocupado, false);
});

// ---------------------------------------------------------------- R-tempo

test('R-tempo: an import that never answers is abandoned after 900 000 ms (V6); em_andamento stays until it ends', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    imports: { [M(1)]: ['hang'] }
  });
  /** @type {any} */
  let result;
  await quietErrors(async () => {
    result = await w.run();
  });
  const message = `o download de ${M(1)} passou de 15 min e foi abandonado; a fila só volta quando ele terminar ou o servidor reiniciar`;
  assert.strictEqual(result.fim, 'erro');
  assert.ok(result.hung instanceof Promise, 'the abandoned download is handed back');
  assert.strictEqual(w.clock.now() - T0, 900000);
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [M(1)]
  );
  assert.deepStrictEqual(w.lastFile(), { situacao: 'erro', link: '', quando: S0 + 900, conta: '', ocupado: false, mensagem: message });
  assert.deepStrictEqual(w.texts(), [`Exemplo 1: 2 de 2 sem arquivo`, `ERRO: ${message}`]);
  assert.deepStrictEqual(/** @type {any} */ (tables.readState(w.db)).emAndamento, { link: M(1), desde: S0 });
  w.hangs[0]({ status: 'downloaded', saved: ['tarde.3mf'] });
  await result.hung;
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).emAndamento, null);

  const late = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) },
    imports: { [M(1)]: ['hang'] }
  });
  await quietErrors(async () => {
    result = await late.run();
  });
  late.hangs[0](Promise.reject(new Error('it failed late')));
  await result.hung; // a late failure is swallowed (no unhandled rejection) and still clears em_andamento
  assert.strictEqual(/** @type {any} */ (tables.readState(late.db)).emAndamento, null);
});

test('R-tempo: completing profiles that never answers is abandoned after 1 800 000 ms', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: '/biblioteca/1.3mf' },
    details: { [M(1)]: [1, 2] },
    completes: { [M(1)]: ['hang'] }
  });
  /** @type {any} */
  let result;
  await quietErrors(async () => {
    result = await w.run();
  });
  assert.strictEqual(result.fim, 'erro');
  assert.strictEqual(w.clock.now() - T0, 1800000);
  assert.strictEqual(
    w.lastFile().mensagem,
    `o download de ${M(1)} passou de 30 min e foi abandonado; a fila só volta quando ele terminar ou o servidor reiniciar`
  );
  assert.ok(result.hung instanceof Promise);
});

// ---------------------------------------------------------------- shouldStop

test('shouldStop "janela" on the 2nd model: the 1st ends, no other starts, no 90 s wait; parada/janela', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) }
  });
  const result = await w.run({ shouldStop: () => (w.callsOf('importLink').length >= 1 ? 'janela' : null) });
  assert.deepStrictEqual(result, { fim: 'parada', baixados: 1, hung: null });
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [M(1)]
  );
  assert.strictEqual(w.clock.now(), T0);
  assert.strictEqual(w.texts()[w.texts().length - 1], 'parei: janela (1 baixados nesta rodada)');
  assert.deepStrictEqual(w.lastFile(), { situacao: 'parada', link: '', quando: S0, conta: '', ocupado: false, motivo: 'janela' });
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).motivo, 'janela');
});

test('shouldStop is checked before half-downloaded and link-only models too', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: '/biblioteca/1.3mf', [M(2)]: 'url::' + M(2) },
    details: { [M(1)]: [1, 2] }
  });
  assert.strictEqual((await w.run({ shouldStop: () => (w.callsOf('checkLinks').length ? 'pedido' : null) })).fim, 'parada');
  assert.deepStrictEqual(
    w.calls.map((c) => c.name),
    ['listLinks', 'checkLinks']
  );
  /** @type {any} */
  let asked = 0;
  const links = setup({ library: { [M(2)]: 'url::' + M(2) } });
  assert.strictEqual((await links.run({ shouldStop: () => (++asked >= 1 ? 'servidor' : null) })).fim, 'parada');
  assert.deepStrictEqual(
    links.calls.map((c) => c.name),
    ['modelReferences']
  );
  assert.strictEqual(links.lastFile().motivo, 'servidor');
});

// ---------------------------------------------------------------- lists read once

test('lists and account use are read once: saving them during the round counts from the next round', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] }, [COL(2)]: { title: 'Exemplo 2', links: [M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    accounts: ACCOUNTS.slice(0, 3),
    imports: { [M(2)]: [{ status: 'exists', warning: LIMIT_WARNING }] },
    during: (/** @type {string} */ url) => {
      if (url !== M(1)) return;
      // saved from the page while the 1st model downloads: an ignore entry and a newer use of Conta B
      tables.saveLists(w.db, { colecoes: [], ignorar: [{ link: M(2), comentario: '' }] });
      tables.noteAccountUse(w.db, 'b@exemplo.invalid', S0 + 999);
    }
  });
  await w.run();
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => [c.arg, c.conta]),
    [
      [M(1), 'a@exemplo.invalid'],
      [M(2), 'a@exemplo.invalid'],
      [M(2), 'b@exemplo.invalid']
    ]
  );
  const order = w.calls.map((c) => (c.name === 'importLink' ? c.arg : c.name));
  assert.ok(order.indexOf(M(2)) < order.indexOf('modelReferences'), 'still downloaded inside its collection, not only as a link-only model');
});

// ---------------------------------------------------------------- review fixes

test('a stop answered only once (a "read and clear" request) still stops the round, after the model in progress', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2), M(3)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3) }
  });
  let given = false;
  const result = await w.run({
    shouldStop: () => {
      if (given || w.callsOf('importLink').length < 1) return null;
      given = true;
      return 'pedido';
    }
  });
  assert.deepStrictEqual(result, { fim: 'parada', baixados: 1, hung: null });
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [M(1)]
  );
  assert.strictEqual(w.lastFile().motivo, 'pedido');
});

test('a stop asked before a queued collection: it is not even listed', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [] }, [COL(2)]: { title: 'Exemplo 2', links: [] } }
  });
  const result = await w.run({ shouldStop: () => (w.callsOf('listLinks').length >= 1 ? 'servidor' : null) });
  assert.strictEqual(result.fim, 'parada');
  assert.deepStrictEqual(
    w.callsOf('listLinks').map((c) => c.arg),
    [COL(1)]
  );
});

test('a closed database at the start ends the round in "erro" (it never rejects)', async () => {
  const w = setup({ colecoes: [COL(1)], remote: { [COL(1)]: { title: 'Exemplo 1', links: [] } } });
  w.db.close();
  /** @type {any} */
  let result;
  await quietErrors(async () => {
    result = await w.run();
  });
  assert.strictEqual(result.fim, 'erro');
  assert.strictEqual(w.lastFile().situacao, 'erro');
  assert.match(w.lastFile().mensagem, /not open/);
});

test('a log that fails: the error state is still written (database and file)', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) }
  });
  /** @type {any} */
  let result;
  await quietErrors(async () => {
    result = await w.run({
      log: () => {
        throw new Error('disco cheio');
      }
    });
  });
  assert.strictEqual(result.fim, 'erro');
  assert.deepStrictEqual(w.lastFile(), { situacao: 'erro', link: '', quando: S0, conta: '', ocupado: false, mensagem: 'disco cheio' });
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.situacao, 'erro');
  assert.strictEqual(state.mensagem, 'disco cheio');
});

test('an estado.json that cannot be written does not stop the round nor leave em_andamento set', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) }
  });
  /** @type {any} */
  let result;
  const errors = await quietErrors(async () => {
    result = await w.run({
      writeStateFile: () => {
        throw new Error('sem permissão');
      }
    });
  });
  assert.deepStrictEqual(result, { fim: 'fim', baixados: 2, hung: null });
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.situacao, 'fim');
  assert.strictEqual(state.emAndamento, null);
  assert.ok(errors.length >= 1, 'reported on the console');
});

test('after a download the state says "baixando" (import and completing profiles), and the use is noted', async () => {
  /** @type {any[]} */
  const seen = [];
  const w = setup({
    colecoes: [COL(1), COL(2)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] }, [COL(2)]: { title: 'Exemplo 2', links: [M(3), M(4)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: '/biblioteca/3.3mf', [M(4)]: '/biblioteca/4.3mf' },
    details: { [M(3)]: [1, 2], [M(4)]: [1, 2] },
    accounts: ACCOUNTS.slice(0, 1)
  });
  await w.run({ during: (/** @type {string} */ url) => seen.push([url, w.lastFile().situacao, /** @type {any} */ (tables.readState(w.db)).situacao]) });
  assert.deepStrictEqual(seen, [
    [M(1), 'conferindo', 'conferindo'],
    [M(2), 'baixando', 'baixando'],
    [M(3), 'baixando', 'baixando'],
    [M(4), 'baixando', 'baixando']
  ]);
  // before M(4), the state came from completing M(3): reset it to see that one alone
  const half = setup({
    colecoes: [COL(2)],
    remote: { [COL(2)]: { title: 'Exemplo 2', links: [M(3), M(4)] } },
    library: { [M(3)]: '/biblioteca/3.3mf', [M(4)]: '/biblioteca/4.3mf' },
    details: { [M(3)]: [1, 2], [M(4)]: [1, 2] },
    accounts: ACCOUNTS.slice(0, 1)
  });
  /** @type {string[]} */
  const halfSeen = [];
  await half.run({ during: (/** @type {string} */ url) => url === M(4) && halfSeen.push(half.lastFile().situacao) });
  assert.deepStrictEqual(halfSeen, ['baixando']);
  assert.strictEqual(tables.readAccountUse(half.db)['a@exemplo.invalid'], S0 + 90, 'completing profiles notes the account use');
});

test('ocupado goes back to false right after "outro resultado" and after STL-only (before the 90 s)', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) },
    imports: {
      [M(1)]: [{ status: 'exists', warning: 'Not downloaded: MakerWorld answered 500. The online model stays.' }],
      [M(2)]: [{ status: 'exists', warning: NO_PROFILE_WARNING }]
    }
  });
  /** @type {any[]} */
  const atWait = [];
  await w.run({
    shouldStop: () => {
      if (w.files.length) atWait.push(w.lastFile().ocupado);
      return null;
    }
  });
  // asked before each model and before each wait; the asks right after M(1) and M(2) see the file at rest
  assert.ok(atWait.length >= 2);
  assert.ok(
    atWait.every((ocupado) => ocupado === false),
    JSON.stringify(atWait)
  );
});

test('motivo: one account hit the real limit, the last one had no sign-in → "limite"', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) },
    accounts: ACCOUNTS.slice(0, 2),
    imports: {
      [M(1)]: [
        { status: 'exists', warning: LIMIT_WARNING },
        { status: 'exists', warning: LOGIN_WARNING }
      ]
    }
  });
  assert.strictEqual((await w.run()).fim, 'limite');
  assert.strictEqual(w.lastFile().motivo, 'limite');
});

test('STL-only also counts in the library collections; { signIn: true } without text still says why', async () => {
  const w = setup({
    library: { [M(4)]: 'url::' + M(4) },
    libCollections: [{ id: 7, name: 'Exemplo 4', smart: false, models: [{ filePath: 'url::' + M(4) }] }],
    imports: { [M(4)]: [{ status: 'exists', warning: NO_PROFILE_WARNING }] }
  });
  await w.run();
  assert.deepStrictEqual(/** @type {any} */ (tables.readState(w.db)).painel.minhas, [{ titulo: 'Exemplo 4', id: 7, total: 1, faltam: 0, so_stl: [M(4)] }]);

  const login = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] } },
    library: { [M(1)]: '/biblioteca/1.3mf' },
    details: { [M(1)]: [1, 2] },
    completes: { [M(1)]: [{ result: { signIn: true }, error: '' }] }
  });
  assert.strictEqual((await login.run()).fim, 'limite');
  assert.ok(login.texts().includes('PAREI (0 baixados nesta rodada): login do MakerWorld vencido'), login.texts().join('\n'));
  assert.strictEqual(login.lastFile().motivo, 'login');
});

// ---------------------------------------------------------------- R-organizar

test('R-organizar: setting off (the default) → no collection is touched and the links are checked once', async () => {
  const w = setup({
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2)] } },
    library: { [M(1)]: '/biblioteca/1.3mf', [M(2)]: 'url::' + M(2) },
    details: { [M(1)]: [1, 1] }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.strictEqual(w.callsOf('importLink').length, 1, 'something was downloaded');
  assert.strictEqual(w.callsOf('placeInCollection').length, 0);
  assert.strictEqual(w.callsOf('checkLinks').length, 1);
  assert.ok(!('organizados' in /** @type {any} */ (tables.readState(w.db)).painel.colecoes[0]));
});

test('R-organizar: only the models this round downloaded for the collection — not older ones, not completed ones, not link-only ones, not other links', async () => {
  const w = setup({
    organizar: true,
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2), M(3), M(4), M(5), M(6)] } },
    library: {
      [M(1)]: '/biblioteca/1.3mf', // had a file before
      [M(2)]: 'url::' + M(2), // downloaded now
      [M(3)]: 'url::' + M(3), // link-only: no print profile now
      [M(4)]: '/biblioteca/4.3mf', // had a file, only gets its missing profiles
      [M(6)]: 'url::' + M(6), // ignored
      [M(7)]: 'url::' + M(7) // link-only, in no queued collection: downloaded by the last part of the round
    },
    // M(5): not in the library, downloaded now
    ignorar: [M(6)],
    details: { [M(1)]: [1, 1], [M(4)]: [1, 2] },
    imports: { [M(3)]: [{ status: 'exists', warning: NO_PROFILE_WARNING }] }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('downloadProfiles').map((c) => c.arg),
    [M(4)]
  );
  const placed = w.callsOf('placeInCollection');
  assert.strictEqual(placed.length, 1, 'only the queued collection');
  assert.strictEqual(placed[0].arg.name, 'Exemplo 1', 'the MakerWorld title, without "Collection … by …"');
  assert.deepStrictEqual(placed[0].arg.paths, ['/biblioteca/900002/900002.3mf', '/biblioteca/900005/900005.3mf']);
  assert.strictEqual(w.callsOf('checkLinks').length, 1, 'the paths come from the downloads, not from a new lookup');
  const names = w.calls.map((c) => (c.name === 'importLink' ? `${c.name} ${c.arg}` : c.name));
  assert.deepStrictEqual(names.slice(names.indexOf('placeInCollection') - 2), [
    'siteDetails',
    'downloadProfiles',
    'placeInCollection',
    'modelReferences',
    `importLink ${M(7)}`
  ]);
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).painel.colecoes[0].organizados, 2);
  assert.ok(w.texts().includes('Exemplo 1: 2 modelos colocados na coleção'), w.texts().join('\n'));
});

test('R-organizar: a model downloaded with a warning (some profiles missing) still goes in', async () => {
  const w = setup({
    organizar: true,
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1)] } },
    library: { [M(1)]: 'url::' + M(1) },
    imports: { [M(1)]: [{ status: 'downloaded', saved: ['Um.3mf'], name: 'Um', warning: 'Some profiles were not downloaded' }] }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => c.arg.paths),
    [['/biblioteca/900001/900001.3mf']]
  );
});

test('R-organizar: nothing downloaded → nothing placed or said; a made collection and 0 added are told apart', async () => {
  const w = setup({
    organizar: true,
    colecoes: [COL(1), COL(2), COL(3)],
    remote: {
      [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1)] },
      [COL(2)]: { title: 'Collection "Exemplo 2" by Fulano', links: [M(2)] },
      [COL(3)]: { title: 'Collection "Exemplo 3" by Fulano', links: [M(3)] }
    },
    library: { [M(1)]: '/biblioteca/1.3mf', [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3) },
    details: { [M(1)]: [1, 1] },
    place: (/** @type {string} */ name) =>
      name === 'Exemplo 2' ? { id: 3, name, created: true, added: 1, smart: false } : { id: 4, name, created: false, added: 0, smart: false }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.strictEqual(w.callsOf('checkLinks').length, 3, 'once per collection, never again after a download');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => [c.arg.name, c.arg.paths]),
    [
      ['Exemplo 2', ['/biblioteca/900002/900002.3mf']],
      ['Exemplo 3', ['/biblioteca/900003/900003.3mf']]
    ],
    'each collection only its own downloads'
  );
  assert.ok(w.texts().includes('Exemplo 2: 1 modelos colocados na coleção (coleção criada)'), w.texts().join('\n'));
  assert.ok(!w.texts().some((line) => line.startsWith('Exemplo 1:') || line.startsWith('Exemplo 3:')), 'nothing to say when nothing changed');
  assert.deepStrictEqual(
    /** @type {any} */ (tables.readState(w.db)).painel.colecoes.map((/** @type {any} */ c) => c.organizados),
    [0, 1, 0]
  );
});

test('R-organizar: a failure or a smart collection with the name is logged and the round goes on', async () => {
  const w = setup({
    organizar: true,
    colecoes: [COL(1), COL(2), COL(3)],
    remote: {
      [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1)] },
      [COL(2)]: { title: 'Collection "Exemplo 2" by Fulano', links: [M(2)] },
      [COL(3)]: { title: 'Collection "Exemplo 3" by Fulano', links: [M(3)] }
    },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3) },
    place: (/** @type {string} */ name) => {
      if (name === 'Exemplo 1') throw new Error('Collection names are at most 120 characters');
      if (name === 'Exemplo 2') return { id: 5, name, created: false, added: 0, smart: true };
      return { id: 6, name, created: false, added: 1, smart: false };
    }
  });
  /** @type {any} */
  let result;
  const errors = await quietErrors(async () => {
    result = await w.run();
  });
  assert.strictEqual(result.fim, 'fim');
  assert.strictEqual(w.callsOf('placeInCollection').length, 3);
  const texts = w.texts();
  assert.ok(texts.includes('Exemplo 1: não consegui colocar os modelos na coleção: Collection names are at most 120 characters'), texts.join('\n'));
  assert.ok(texts.includes('Exemplo 2: o nome é de uma coleção inteligente; os modelos não foram colocados nela'), texts.join('\n'));
  assert.ok(texts.includes('Exemplo 3: 1 modelos colocados na coleção'));
  assert.ok(
    errors.some((args) => String(args[0]).startsWith('[Fila] ')),
    'also on the server log'
  );
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).situacao, 'fim');
});

test('R-organizar: a round that stops in the middle of a collection puts in only what it downloaded before; the next collection is not touched', async () => {
  const w = setup({
    organizar: true,
    colecoes: [COL(1), COL(2)],
    remote: {
      [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2), M(3), M(4)] },
      [COL(2)]: { title: 'Collection "Exemplo 2" by Fulano', links: [M(5)] }
    },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3), [M(4)]: '/biblioteca/4.3mf', [M(5)]: 'url::' + M(5) },
    accounts: ACCOUNTS.slice(0, 1),
    imports: { [M(3)]: [{ status: 'exists', warning: LIMIT_WARNING }] }
  });
  assert.strictEqual((await w.run()).fim, 'limite');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => [c.arg.name, c.arg.paths]),
    [['Exemplo 1', ['/biblioteca/900001/900001.3mf', '/biblioteca/900002/900002.3mf']]]
  );
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).situacao, 'limite', 'the stop stays what the page shows');

  // a stop asked after the 1st download: the same
  const stopped = setup({
    organizar: true,
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) }
  });
  let asked = false;
  assert.strictEqual((await stopped.run({ during: () => (asked = true), shouldStop: () => (asked ? 'pedido' : null) })).fim, 'parada');
  assert.deepStrictEqual(
    stopped.callsOf('placeInCollection').map((c) => c.arg.paths),
    [['/biblioteca/900001/900001.3mf']]
  );
});

test('R-organizar: only a MakerWorld collection with its real name — not a designer list, not a collection without a title', async () => {
  const DESIGNER = 'https://makerworld.com/en/@fulano';
  const w = setup({
    organizar: true,
    colecoes: [DESIGNER, COL(1), COL(2), COL(3)],
    remote: {
      [DESIGNER]: { title: 'Models by Fulano', links: [M(1)] },
      [COL(1)]: { title: 'MakerWorld collection', links: [M(2)] },
      [COL(2)]: { title: 'MakerWorld collection', links: [M(3)] },
      [COL(3)]: { title: 'Collection "Exemplo 3"', links: [M(4)] }
    },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3), [M(4)]: 'url::' + M(4) }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => c.arg.name),
    ['Exemplo 3'],
    'the title without " by …" too'
  );
  const texts = w.texts();
  assert.ok(texts.includes('Models by Fulano: não é uma coleção do MakerWorld; os modelos não foram colocados em coleção'), texts.join('\n'));
  assert.strictEqual(
    texts.filter((line) => line === 'MakerWorld collection: o MakerWorld não deu o nome da coleção; os modelos não foram colocados em coleção').length,
    2
  );
  const painel = /** @type {any} */ (tables.readState(w.db)).painel;
  assert.deepStrictEqual(
    painel.colecoes.map((/** @type {any} */ c) => c.organizados),
    [0, 0, 0, 1]
  );
});

test('R-organizar: a list line with "-> Name" goes into that collection; the site is asked for the link alone', async () => {
  const DESIGNER = 'https://makerworld.com/en/@fulano';
  const w = setup({
    organizar: true,
    colecoes: [`${COL(1)} -> Minha coleção`, COL(2), `${DESIGNER} -> Do Fulano`, `${COL(4)} -> Minha coleção`],
    remote: {
      [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1)] },
      [COL(2)]: { title: 'Collection "Exemplo 2" by Fulano', links: [M(2)] },
      [DESIGNER]: { title: 'Models by Fulano', links: [M(3)] },
      [COL(4)]: new Error('private')
    },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3) }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => c.arg.name),
    ['Minha coleção', 'Exemplo 2', 'Do Fulano']
  );
  const painel = /** @type {any} */ (tables.readState(w.db)).painel;
  assert.deepStrictEqual(
    painel.colecoes.map((/** @type {any} */ c) => c.link),
    [COL(1), COL(2), DESIGNER, COL(4)],
    'the panel has the links, without the destination'
  );
  assert.strictEqual(painel.colecoes[0].titulo, 'Exemplo 1', 'the line keeps its MakerWorld name');
});

test('R-organizar: the site comes from the link, not the title; a name with " by " inside stays whole', async () => {
  const PRINTABLES = 'https://www.printables.com/@fulano_123/collections/456';
  const w = setup({
    organizar: true,
    colecoes: [PRINTABLES, COL(1)],
    remote: {
      // a title in the MakerWorld form on another site's collection: refused by the link's site
      [PRINTABLES]: { title: 'Collection "Vasos" by Fulano', links: [M(1)] },
      [COL(1)]: { title: 'Collection "A" by B" by C', links: [M(2)] }
    },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2) }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => c.arg.name),
    ['A" by B'],
    'only the MakerWorld collection, named up to its last " by "'
  );
  const texts = w.texts();
  assert.ok(texts.includes('Vasos: não é uma coleção do MakerWorld; os modelos não foram colocados em coleção'), texts.join('\n'));
});

test("R-organizar: with the real collections — the user's own organization is never changed; only new models in no collection go in; the 2nd round writes nothing", async () => {
  const collections = require('../../core/collections');
  const { mergeOnlineModel } = require('../../core/merge-online-model');
  const { placeInCollection } = require('./organize');
  /** @type {any} */
  let w = null;
  // the models table the fake library stands for; a download folds the link-only row into the file, as the app does
  const sync = () => {
    for (const [url, filePath] of w.library) {
      if (w.db.prepare('SELECT 1 FROM models WHERE filePath = ?').get(filePath)) continue;
      w.db.prepare('INSERT INTO models (filePath, fileName) VALUES (?, ?)').run(filePath, path.basename(filePath));
      if (!filePath.startsWith('url::') && w.db.prepare('SELECT 1 FROM models WHERE filePath = ?').get('url::' + url))
        mergeOnlineModel(w.db, 'url::' + url, [filePath], filePath);
    }
  };
  w = setup({
    organizar: true,
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2), M(3), M(4), M(5)] } },
    library: {
      [M(1)]: '/biblioteca/1.3mf', // old, in the user's "Minha coleção"
      [M(2)]: 'url::' + M(2), // link-only the user put in "Outra", downloaded now
      [M(3)]: 'url::' + M(3), // link-only in no collection, downloaded now
      [M(4)]: '/biblioteca/4.3mf', // old, in no collection
      [M(5)]: '/biblioteca/5.3mf' // old, in no collection, only gets its missing profiles
    },
    details: { [M(1)]: [1, 1], [M(2)]: [1, 1], [M(3)]: [1, 1], [M(4)]: [1, 1], [M(5)]: [1, 2] },
    place: (/** @type {string} */ name, /** @type {string[]} */ paths) => {
      sync();
      return placeInCollection(w.db, name, paths, new Date(w.clock.now()));
    }
  });
  w.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, license TEXT, source TEXT,
    size INTEGER, notes TEXT, print_status TEXT, print_count INTEGER, last_printed_at TEXT, printed INTEGER, rating INTEGER, favorite INTEGER,
    bundleKey TEXT, bundleLabel TEXT, bundleKind TEXT, dateAdded TEXT, title TEXT);
    CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));`);
  sync();
  const minha = collections.createCollection(w.db, { name: 'Minha coleção' });
  collections.addToCollection(w.db, minha.id, ['/biblioteca/1.3mf']);
  const outra = collections.createCollection(w.db, { name: 'Outra' });
  collections.addToCollection(w.db, outra.id, ['url::' + M(2)]);
  /** @param {number} id */
  const members = (id) =>
    collections
      .getCollection(w.db, id)
      .models.map((/** @type {any} */ m) => m.filePath)
      .sort();

  assert.strictEqual((await w.run()).fim, 'fim');
  const made = collections.listCollections(w.db).find((c) => c.name === 'Exemplo 1');
  assert.ok(made, 'made');
  assert.deepStrictEqual(members(made.id), ['/biblioteca/900003/900003.3mf'], 'only the new model in no collection');
  assert.deepStrictEqual(members(minha.id), ['/biblioteca/1.3mf']);
  assert.deepStrictEqual(members(outra.id), ['/biblioteca/900002/900002.3mf'], "the downloaded file kept the user's collection, and only it");
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).painel.colecoes[0].organizados, 1);

  // 2nd round: nothing downloaded → nothing written to the collections
  const snapshot = () =>
    JSON.stringify([w.db.prepare('SELECT * FROM collections').all(), w.db.prepare('SELECT * FROM collection_models ORDER BY model_id').all()]);
  const before = snapshot();
  const placedBefore = w.callsOf('placeInCollection').length;
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.strictEqual(snapshot(), before);
  assert.strictEqual(w.callsOf('placeInCollection').length, placedBefore);
});

test('R-organizar: the path is the one the download answered — not looked up again by the link (an older file with that source would come back)', async () => {
  const collections = require('../../core/collections');
  const { mergeOnlineModel } = require('../../core/merge-online-model');
  const { placeInCollection } = require('./organize');
  const { checkLinks } = require('../link-import');
  /** @type {any} */
  let w = null;
  w = setup({
    organizar: true,
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1)] } },
    library: {},
    // the library's own link lookup (link-import.js knownModels): a link-only model wins over a file naming it as source
    realCheckLinks: (/** @type {string} */ text) => checkLinks(w.db, text),
    details: { [M(1)]: [1, 1] },
    place: (/** @type {string} */ name, /** @type {string[]} */ paths) => placeInCollection(w.db, name, paths, new Date(w.clock.now())),
    // the download: new file row, the link-only one folded into it (as finishFolder does)
    during: () => {
      w.db.prepare('INSERT INTO models (filePath, fileName) VALUES (?, ?)').run('/biblioteca/900001/novo.3mf', 'novo.3mf');
      mergeOnlineModel(w.db, 'url::' + M(1), ['/biblioteca/900001/novo.3mf'], '/biblioteca/900001/novo.3mf');
    },
    imports: { [M(1)]: [{ status: 'downloaded', saved: ['novo.3mf'], name: 'Novo', filePath: '/biblioteca/900001/novo.3mf' }] }
  });
  w.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, designer TEXT, license TEXT, source TEXT,
    size INTEGER, notes TEXT, print_status TEXT, print_count INTEGER, last_printed_at TEXT, printed INTEGER, rating INTEGER, favorite INTEGER,
    bundleKey TEXT, bundleLabel TEXT, bundleKind TEXT, dateAdded TEXT, title TEXT);
    CREATE TABLE model_tags (model_id INTEGER, tag_id INTEGER, PRIMARY KEY (model_id, tag_id));`);
  // an older file whose source was typed by hand as the link, in no collection; and the link-only model
  w.db.prepare('INSERT INTO models (filePath, fileName, source) VALUES (?, ?, ?)').run('/biblioteca/antigo.3mf', 'antigo.3mf', M(1));
  w.db.prepare('INSERT INTO models (filePath, fileName) VALUES (?, ?)').run('url::' + M(1), 'Um');
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [M(1)]
  );
  const made = collections.listCollections(w.db).find((c) => c.name === 'Exemplo 1');
  assert.ok(made);
  assert.deepStrictEqual(
    collections.getCollection(w.db, made.id).models.map((/** @type {any} */ m) => m.filePath),
    ['/biblioteca/900001/novo.3mf'],
    'the new file, not the older one'
  );
  assert.strictEqual(w.callsOf('checkLinks').length, 1, 'no lookup after the download');
});

test('R-organizar: a download without the path of its file is not placed, and says so; answers that are not a download place nothing', async () => {
  const w = setup({
    organizar: true,
    colecoes: [COL(1)],
    remote: { [COL(1)]: { title: 'Collection "Exemplo 1" by Fulano', links: [M(1), M(2), M(3), M(4)] } },
    library: { [M(1)]: 'url::' + M(1), [M(2)]: 'url::' + M(2), [M(3)]: 'url::' + M(3), [M(4)]: 'url::' + M(4) },
    imports: {
      [M(1)]: [{ status: 'downloaded', saved: ['um.3mf'], name: 'Um', filePath: null }],
      [M(2)]: [{ status: 'added', warning: null }],
      [M(3)]: [{ status: 'exists', warning: null }]
    }
  });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('placeInCollection').map((c) => c.arg.paths),
    [['/biblioteca/900004/900004.3mf']]
  );
  assert.ok(w.texts().includes(`Exemplo 1: ${M(1)} foi baixado sem o caminho do arquivo; não foi colocado em coleção`), w.texts().join('\n'));
});

// ---------------------------------------------------------------- R-colecao

const HIDDEN = 'MakerWorld lists no models in this collection (it may be private)';

test('R-colecao: a collection the site cannot list is skipped — the next ones are checked and downloaded; one log line; the panel row has the error', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2), COL(3)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] }, [COL(2)]: new Error(HIDDEN), [COL(3)]: { title: 'Exemplo 3', links: [M(3)] } },
    library: { [M(1)]: 'url::' + M(1), [M(3)]: 'url::' + M(3) }
  });
  const result = await w.run();
  assert.deepStrictEqual(result, { fim: 'fim', baixados: 2, hung: null });
  assert.deepStrictEqual(
    w.callsOf('listLinks').map((c) => c.arg),
    [COL(1), COL(2), COL(3)]
  );
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [M(1), M(3)]
  );
  const skipped = w.texts().filter((t) => t.includes(COL(2)));
  assert.deepStrictEqual(skipped, [`${COL(2)}: não consegui ler a coleção, pulei: ${HIDDEN}`]);
  assert.ok(!w.texts().some((t) => t.startsWith('todas as coleções')), w.texts().join('\n'));
  assert.strictEqual(
    w.texts()[w.texts().length - 1],
    '1 coleção da lista não pôde ser lida; as outras e os links da biblioteca estão com arquivo (2 baixados nesta rodada)'
  );
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.deepStrictEqual(state.painel.colecoes[1], { titulo: COL(2), link: COL(2), total: 0, faltam: 0, so_stl: [], erro: HIDDEN });
  assert.strictEqual(state.painel.colecoes[2].titulo, 'Exemplo 3');
  assert.strictEqual(state.situacao, 'fim');
  assert.strictEqual(state.motivo, 'colecoes');
  assert.strictEqual(state.mensagem, `${COL(2)}: ${HIDDEN}`);
  assert.deepStrictEqual(w.lastFile(), {
    situacao: 'fim',
    link: '',
    quando: w.lastFile().quando,
    conta: '',
    ocupado: false,
    motivo: 'colecoes',
    mensagem: `${COL(2)}: ${HIDDEN}`
  });
});

test('R-colecao: two unreadable collections → two lines, "2 coleções"; the next round says each once more and a clean round clears the motivo', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2), COL(3)],
    remote: { [COL(1)]: new Error('MakerWorld answered 500'), [COL(2)]: { title: 'Exemplo 2', links: [] }, [COL(3)]: new Error(HIDDEN) }
  });
  await w.run();
  await w.run();
  assert.strictEqual(w.texts().filter((t) => t.includes(COL(1))).length, 2);
  assert.strictEqual(w.texts().filter((t) => t.includes(COL(3))).length, 2);
  assert.ok(w.texts().includes('2 coleções da lista não puderam ser lidas; as outras e os links da biblioteca estão com arquivo (0 baixados nesta rodada)'));
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).mensagem, `${COL(1)}: MakerWorld answered 500; ${COL(3)}: ${HIDDEN}`);
  tables.saveLists(w.db, { colecoes: [COL(2)], ignorar: [] });
  await w.run();
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.situacao, 'fim');
  assert.strictEqual(state.motivo, undefined);
  assert.strictEqual(state.mensagem, undefined);
});

test('R-colecao: after an unreadable collection, the robot check and the limit still end the round; the next collection is not listed', async () => {
  const robot = setup({
    colecoes: [COL(1), COL(2), COL(3)],
    remote: { [COL(1)]: new Error(HIDDEN), [COL(2)]: { title: 'Exemplo 2', links: [M(2)] }, [COL(3)]: { title: 'Exemplo 3', links: [] } },
    library: { [M(2)]: 'url::' + M(2) },
    imports: { [M(2)]: [{ status: 'link-only', warning: ROBOT_WARNING }] }
  });
  assert.strictEqual((await robot.run()).fim, 'verificacao');
  assert.deepStrictEqual(
    robot.callsOf('listLinks').map((c) => c.arg),
    [COL(1), COL(2)]
  );
  assert.strictEqual(/** @type {any} */ (tables.readState(robot.db)).situacao, 'verificacao');

  const limit = setup({
    colecoes: [COL(1), COL(2), COL(3)],
    remote: { [COL(1)]: new Error(HIDDEN), [COL(2)]: { title: 'Exemplo 2', links: [M(2)] }, [COL(3)]: { title: 'Exemplo 3', links: [] } },
    library: { [M(2)]: 'url::' + M(2) },
    imports: { [M(2)]: [{ status: 'link-only', warning: LIMIT_WARNING }] }
  });
  assert.strictEqual((await limit.run()).fim, 'limite');
  assert.deepStrictEqual(
    limit.callsOf('listLinks').map((c) => c.arg),
    [COL(1), COL(2)]
  );
});

test('R-colecao: Stop round asked after an unreadable collection still stops before the next one', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2), COL(3)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [] }, [COL(2)]: new Error(HIDDEN), [COL(3)]: { title: 'Exemplo 3', links: [] } }
  });
  const result = await w.run({ shouldStop: () => (w.callsOf('listLinks').length >= 2 ? 'pedido' : null) });
  assert.strictEqual(result.fim, 'parada');
  assert.deepStrictEqual(
    w.callsOf('listLinks').map((c) => c.arg),
    [COL(1), COL(2)]
  );
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).motivo, 'pedido');
});

test('R-colecao: every collection unreadable (no internet) → "erro" with the first message, each said once, link-only models not tried', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2)],
    remote: { [COL(1)]: new Error('getaddrinfo EAI_AGAIN api.bambulab.com'), [COL(2)]: new Error('fetch failed') },
    library: { [M(5)]: 'url::' + M(5) }
  });
  /** @type {any} */
  let result;
  await quietErrors(async () => {
    result = await w.run();
  });
  assert.deepStrictEqual(result, { fim: 'erro', baixados: 0, hung: null });
  assert.deepStrictEqual(w.texts(), [
    `${COL(1)}: não consegui ler a coleção, pulei: getaddrinfo EAI_AGAIN api.bambulab.com`,
    `${COL(2)}: não consegui ler a coleção, pulei: fetch failed`,
    'ERRO: getaddrinfo EAI_AGAIN api.bambulab.com'
  ]);
  assert.strictEqual(w.callsOf('importLink').length, 0);
  assert.strictEqual(w.callsOf('modelReferences').length, 0);
  const state = /** @type {any} */ (tables.readState(w.db));
  assert.strictEqual(state.situacao, 'erro');
  assert.strictEqual(state.mensagem, 'getaddrinfo EAI_AGAIN api.bambulab.com');
  assert.strictEqual(state.painel.colecoes.length, 2);
});

test('R-colecao: only reading the list is skipped — the database failing on the next step still ends the round in "erro"', async () => {
  const w = setup({
    colecoes: [COL(1), COL(2)],
    remote: { [COL(1)]: { title: 'Exemplo 1', links: [M(1)] }, [COL(2)]: { title: 'Exemplo 2', links: [] } },
    realCheckLinks: () => {
      throw new Error('database is locked');
    }
  });
  /** @type {any} */
  let result;
  await quietErrors(async () => {
    result = await w.run();
  });
  assert.strictEqual(result.fim, 'erro');
  assert.deepStrictEqual(
    w.callsOf('listLinks').map((c) => c.arg),
    [COL(1)]
  );
  assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).mensagem, 'database is locked');
});

// ---------------------------------------------------------------- R-creality

/** @param {number} n */
const CR = (n) => `https://www.crealitycloud.com/model-detail/exemplo-${n}`;
const CR_SIGN_IN = 'Not downloaded: Sign in to Creality Cloud (Settings → Integrations → Creality Cloud) to download its files. The online model stays.';
const CR_EXPIRED =
  'Not downloaded: Your Creality Cloud sign-in expired: sign in to Creality Cloud again (Settings → Integrations → Creality Cloud). The online model stays.';
const CR_LATER = 'Not downloaded: Creality Cloud did not give this file now (it limits downloads); try again later. The online model stays.';

test('R-creality: link-only Creality Cloud models are downloaded after the MakerWorld ones, with its sign-in, without touching MakerWorld accounts', async () => {
  const w = setup({
    creality: true,
    accounts: ACCOUNTS.slice(0, 2),
    library: { [CR(1)]: 'url::' + CR(1), [M(1)]: 'url::' + M(1), [CR(2)]: 'url::' + CR(2), [M(2)]: '/biblioteca/2/2.3mf' }
  });
  const result = await w.run();
  assert.strictEqual(result.fim, 'fim');
  assert.strictEqual(result.baixados, 3);
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => [c.arg, c.at - T0]),
    [
      [M(1), 0],
      [CR(1), 90000],
      [CR(2), 180000]
    ]
  );
  assert.deepStrictEqual(w.texts().slice(0, 2), ['biblioteca: 1 modelos do MakerWorld só como link', 'biblioteca: 2 modelos do Creality Cloud só como link']);
  assert.deepStrictEqual(tables.readAccountUse(w.db), { 'a@exemplo.invalid': S0 }, 'a Creality download is not counted as a MakerWorld account use');
  assert.strictEqual(w.callsOf('activate').length, 0);
  const painel = /** @type {any} */ (tables.readState(w.db)).painel;
  assert.deepStrictEqual(painel.links, { total: 3, faltam: 0, so_stl: [], sem_colecao: 0 });
});

test('R-creality: without a Creality Cloud sign-in (or a queue that cannot ask) its link-only models are left alone', async () => {
  for (const creality of [false, undefined]) {
    const w = setup({ creality, library: { [CR(1)]: 'url::' + CR(1), [M(1)]: 'url::' + M(1) } });
    const result = await w.run();
    assert.strictEqual(result.fim, 'fim');
    assert.deepStrictEqual(
      w.callsOf('importLink').map((c) => c.arg),
      [M(1)]
    );
    assert.strictEqual(/** @type {any} */ (tables.readState(w.db)).painel.links.total, 1, 'not counted as missing either');
  }
});

test('R-creality: a missing or expired sign-in, or "try later", skips the other Creality models in this round; MakerWorld is not stopped nor switched', async () => {
  for (const warning of [CR_SIGN_IN, CR_EXPIRED, CR_LATER]) {
    const w = setup({
      creality: true,
      accounts: ACCOUNTS.slice(0, 2),
      library: { [CR(1)]: 'url::' + CR(1), [CR(2)]: 'url::' + CR(2), [M(1)]: 'url::' + M(1) },
      imports: { [CR(1)]: [{ status: 'exists', warning }] }
    });
    const result = await w.run();
    assert.strictEqual(result.fim, 'fim', warning);
    assert.deepStrictEqual(
      w.callsOf('importLink').map((c) => c.arg),
      [M(1), CR(1)],
      warning
    );
    assert.strictEqual(w.callsOf('activate').length, 0, 'no MakerWorld account switch');
    assert.ok(
      w.texts().some((t) => t.startsWith('Creality Cloud: parei os modelos do Creality nesta rodada')),
      w.texts().join('\n')
    );
  }
});

test('R-creality: another answer (a paid model) is logged and the next Creality model is tried', async () => {
  const w = setup({
    creality: true,
    library: { [CR(1)]: 'url::' + CR(1), [CR(2)]: 'url::' + CR(2) },
    imports: {
      [CR(1)]: [
        { status: 'exists', warning: 'Not downloaded: This Creality Cloud model is paid: buy it and download it on Creality Cloud. The online model stays.' }
      ]
    }
  });
  await w.run();
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [CR(1), CR(2)]
  );
});

test('R-creality: a model left with files missing ("try later") stays link-only and is tried again in the next round', async () => {
  const partial = {
    status: 'downloaded',
    saved: ['parte-1.3mf'],
    keepsLink: true,
    warning: 'Creality Cloud did not give this file now (it limits downloads); try again later. Not downloaded yet: parte-2.3mf; add the link again to add them'
  };
  const w = setup({ creality: true, library: { [CR(1)]: 'url::' + CR(1), [CR(2)]: 'url::' + CR(2) }, imports: { [CR(1)]: [partial] } });
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [CR(1)],
    '"try later": the other Creality models wait for the next round'
  );
  assert.strictEqual(w.library.get(CR(1)), 'url::' + CR(1));
  assert.strictEqual((await w.run()).fim, 'fim');
  assert.deepStrictEqual(
    w.callsOf('importLink').map((c) => c.arg),
    [CR(1), CR(1), CR(2)],
    'the next round asks for it again (the download keeps its folder and skips the files it has)'
  );
});

test('R-creality: a Creality answer never switches or stops MakerWorld accounts, nor puts the link in the STL-only list', async () => {
  for (const warning of [
    'Not downloaded: you reached the daily download limit. The online model stays.',
    'Not downloaded: sign in to MakerWorld to download. The online model stays.',
    'Not downloaded: your MakerWorld sign-in has expired. The online model stays.',
    'Not downloaded: the site asked if you are not a robot. The online model stays.',
    'Not downloaded: this model has no print profile. The online model stays.'
  ]) {
    const w = setup({
      creality: true,
      accounts: ACCOUNTS.slice(0, 2),
      library: { [CR(1)]: 'url::' + CR(1), [CR(2)]: 'url::' + CR(2) },
      imports: { [CR(1)]: [{ status: 'exists', warning }] }
    });
    const result = await w.run();
    assert.strictEqual(result.fim, 'fim', warning);
    assert.deepStrictEqual(
      w.callsOf('importLink').map((c) => c.arg),
      [CR(1), CR(2)],
      warning
    );
    assert.strictEqual(w.callsOf('activate').length, 0, warning);
    assert.deepStrictEqual(tables.readLists(w.db).soStl, [], warning);
  }
});

test('R-creality: a paid model goes into the ignored list, so later rounds do not try it (nor wait for it)', async () => {
  const paid = 'Not downloaded: This Creality Cloud model is paid: buy it and download it on Creality Cloud. The online model stays.';
  const w = setup({
    creality: true,
    library: { [CR(1)]: 'url::' + CR(1), [CR(2)]: 'url::' + CR(2) },
    imports: { [CR(1)]: [{ status: 'exists', warning: paid }] }
  });
  await w.run();
  assert.deepStrictEqual(tables.readLists(w.db).ignorar, [{ link: CR(1), comentario: 'pago no Creality Cloud' }]);
  assert.ok(w.texts().includes(`Creality Cloud: ${CR(1)} é pago; anotado na lista de links ignorados`), w.texts().join('\n'));
  const before = w.callsOf('importLink').length;
  await w.run();
  assert.strictEqual(w.callsOf('importLink').length, before, 'the next round skips it');
});

(async () => {
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log('ok ' + name);
    } catch (err) {
      console.error('FAIL ' + name + ': ' + (err && err.message));
      process.exitCode = 1;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
})();
