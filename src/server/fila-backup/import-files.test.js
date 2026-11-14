#!/usr/bin/env node
'use strict';

// Tests for the one-time import of the old script's files (import-files.js), on throw-away
// folders and SQLite files. All data here is invented, in the same format as the real files.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const tables = require('./tables');
const { importFiles } = require('./import-files');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-import-'));
let counter = 0;
const NOW = Date.UTC(2026, 10, 14, 12, 30, 45);
const link = (n) => `https://makerworld.com/en/models/${9000000 + n}`;
const collection = (n) => `https://makerworld.com/en/collections/${9100000 + n}`;

function test(name, fn) {
  try {
    fn();
    console.log('ok ' + name);
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message);
    process.exitCode = 1;
  }
}

const PAINEL = {
  situacao: 'fim',
  inicio: 1700000000,
  colecoes: [{ titulo: 'Exemplo 1', link: collection(1), total: 3, faltam: 0, so_stl: [] }],
  minhas: [{ titulo: 'Exemplo 1', id: 1, total: 3, faltam: 0, so_stl: [] }],
  links: { total: 5, faltam: 0, so_stl: [], sem_colecao: 0 },
  baixados: 2,
  ultimo: { link: link(1), nome: 'Modelo', quando: 1700000100 },
  link: '',
  quando: 1700000200
};

/** A fresh database, a fresh data folder and, optionally, a fila-importar folder with the sample files. */
function setup({ full = true } = {}) {
  const n = ++counter;
  const db = new Database(path.join(root, `t${n}.db`));
  const userData = path.join(root, `dados${n}`);
  const inbox = path.join(userData, 'fila-importar');
  fs.mkdirSync(inbox, { recursive: true });
  if (full) {
    fs.writeFileSync(inbox + '/colecoes.txt', `# comentário\n${collection(1)}\n\n  ${collection(2)}  \n# outro\n${collection(3)}\n`);
    fs.writeFileSync(inbox + '/ignorar.txt', `# cabeçalho\n${link(1)}  um comentário com espaços\n${link(2)}\n`);
    fs.writeFileSync(inbox + '/so-stl.txt', `${link(3)}\n${link(4)} ${link(5)}\n`);
    fs.writeFileSync(inbox + '/contas-uso.json', JSON.stringify({ 'conta1@exemplo.invalid': 1700000000, 'conta2@exemplo.invalid': 1700000500 }));
    fs.writeFileSync(inbox + '/estado.json', JSON.stringify({ situacao: 'fim', link: '', quando: 1700000200, conta: 'conta1@exemplo.invalid' }));
    fs.writeFileSync(inbox + '/estado.js', JSON.stringify(PAINEL));
  }
  return { db, userData, inbox };
}

/** Runs fn with console.log/warn captured; returns what it returned and the lines printed. */
function quiet(fn) {
  /** @type {{ logs: string[], warnings: string[] }} */
  const lines = { logs: [], warnings: [] };
  const { log, warn } = console;
  console.log = (...args) => lines.logs.push(args.join(' '));
  console.warn = (...args) => lines.warnings.push(args.join(' '));
  try {
    return { result: fn(), ...lines };
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const importedFolders = (userData) => fs.readdirSync(userData).filter((name) => name.startsWith('fila-importado-'));

test('imports every file and renames the folder', () => {
  const { db, userData, inbox } = setup();
  const before = Object.fromEntries(fs.readdirSync(inbox).map((f) => [f, sha(path.join(inbox, f))]));
  const { result, logs } = quiet(() => importFiles(db, userData, NOW));
  assert.deepStrictEqual(result, { importado: true, pasta: 'fila-importado-20261114-123045', colecoes: 3, ignorados: 2, soStl: 3, contas: 2 });
  assert.deepStrictEqual(logs, ['[Fila] importação feita: 3 coleções, 2 ignorados, 3 só-STL, 2 contas; pasta fila-importado-20261114-123045']);
  const lists = tables.readLists(db);
  assert.deepStrictEqual(lists.colecoes, [collection(1), collection(2), collection(3)]);
  assert.deepStrictEqual(lists.ignorar, [
    { link: link(1), comentario: 'um comentário com espaços' },
    { link: link(2), comentario: '' }
  ]);
  assert.deepStrictEqual(lists.soStl, [link(3), link(4), link(5)]);
  assert.deepStrictEqual(tables.readAccountUse(db), { 'conta1@exemplo.invalid': 1700000000, 'conta2@exemplo.invalid': 1700000500 });
  const state = /** @type {NonNullable<ReturnType<typeof tables.readState>>} */ (tables.readState(db));
  assert.strictEqual(state.situacao, 'fim');
  assert.strictEqual(state.conta, 'conta1@exemplo.invalid');
  assert.strictEqual(state.quando, 1700000200);
  assert.deepStrictEqual(state.painel, PAINEL);
  const config = tables.readConfig(db);
  assert.strictEqual(config.ligada, false);
  assert.strictEqual(config.importadoEm, NOW);
  assert.ok(!fs.existsSync(inbox));
  const [moved] = importedFolders(userData);
  assert.strictEqual(moved, 'fila-importado-20261114-123045');
  for (const [file, hash] of Object.entries(before)) assert.strictEqual(sha(path.join(userData, moved, file)), hash);
});

test('the queue stays off even if it was on before', () => {
  const { db, userData } = setup();
  tables.saveConfig(db, { ligada: true });
  quiet(() => importFiles(db, userData, NOW));
  assert.strictEqual(tables.readConfig(db).ligada, false);
});

test('running twice does not duplicate and does not import again', () => {
  const { db, userData, inbox } = setup();
  quiet(() => importFiles(db, userData, NOW));
  tables.addSoStl(db, link(6), NOW);
  fs.mkdirSync(inbox);
  fs.writeFileSync(inbox + '/colecoes.txt', collection(7) + '\n');
  const { result: second, logs } = quiet(() => importFiles(db, userData, NOW + 60000));
  assert.strictEqual(second.importado, false);
  assert.deepStrictEqual(logs, ['[Fila] fila-importar ignorada: já importado']);
  assert.deepStrictEqual(tables.readLists(db).colecoes, [collection(1), collection(2), collection(3)]);
  assert.strictEqual(tables.readLists(db).soStl.length, 4);
  assert.strictEqual(tables.readConfig(db).importadoEm, NOW);
});

test('without the folder nothing happens', () => {
  const { db, userData, inbox } = setup();
  fs.rmSync(inbox, { recursive: true });
  assert.strictEqual(quiet(() => importFiles(db, userData, NOW)).result.importado, false);
  assert.strictEqual(tables.readConfig(db).importadoEm, null);
});

test('missing optional files give empty lists and no error', () => {
  const { db, userData, inbox } = setup({ full: false });
  fs.writeFileSync(inbox + '/colecoes.txt', collection(1) + '\n');
  assert.strictEqual(quiet(() => importFiles(db, userData, NOW)).result.importado, true);
  const lists = tables.readLists(db);
  assert.deepStrictEqual(lists, { colecoes: [collection(1)], ignorar: [], soStl: [] });
  assert.deepStrictEqual(tables.readAccountUse(db), {});
  assert.strictEqual(tables.readState(db), null);
  assert.strictEqual(tables.readConfig(db).importadoEm, NOW);
});

test('a broken contas-uso.json stores nothing and leaves the folder for another try', () => {
  const { db, userData, inbox } = setup();
  fs.writeFileSync(inbox + '/contas-uso.json', '{"conta1@exemplo.invalid": 17000');
  const { result, warnings } = quiet(() => importFiles(db, userData, NOW));
  assert.strictEqual(result.importado, false);
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].startsWith('[Fila] importação recusada: contas-uso.json'), warnings[0]);
  assert.deepStrictEqual(tables.readLists(db), { colecoes: [], ignorar: [], soStl: [] });
  assert.strictEqual(tables.readConfig(db).importadoEm, null);
  assert.ok(fs.existsSync(inbox));
  assert.strictEqual(importedFolders(userData).length, 0);
  fs.writeFileSync(inbox + '/contas-uso.json', '{}');
  assert.strictEqual(quiet(() => importFiles(db, userData, NOW)).result.importado, true);
});

test('a failure in the middle undoes everything', () => {
  const { db, userData, inbox } = setup();
  // The state table is gone: the failure comes after the lists and the usage were written.
  tables.ensureTables(db);
  db.exec('DROP TABLE jp_fila_estado');
  const { result, warnings } = quiet(() => importFiles(db, userData, NOW));
  assert.strictEqual(result.importado, false);
  assert.strictEqual(warnings.length, 1);
  assert.deepStrictEqual(tables.readLists(db), { colecoes: [], ignorar: [], soStl: [] });
  assert.deepStrictEqual(tables.readAccountUse(db), {});
  assert.strictEqual(tables.readConfig(db).importadoEm, null);
  assert.ok(fs.existsSync(inbox));
});

test('a rename that fails after the commit is finished on the next start', () => {
  const { db, userData, inbox } = setup();
  const { result } = quiet(() =>
    importFiles(db, userData, NOW, {
      rename: () => {
        throw new Error('disco cheio');
      }
    })
  );
  assert.strictEqual(result.importado, true);
  assert.strictEqual(result.pasta, 'fila-importar');
  assert.strictEqual(tables.readConfig(db).importadoEm, NOW);
  assert.ok(fs.existsSync(inbox));
  const second = quiet(() => importFiles(db, userData, NOW + 5000)).result;
  assert.strictEqual(second.importado, false);
  assert.ok(!fs.existsSync(inbox));
  assert.strictEqual(importedFolders(userData).length, 1);
  assert.strictEqual(tables.readConfig(db).importadoEm, NOW);
  assert.strictEqual(tables.readLists(db).colecoes.length, 3);
});

/** Runs an import that must be refused and checks that nothing was stored and the folder is untouched. */
function assertRefused(db, userData, expectedMessage) {
  const { result, warnings } = quiet(() => importFiles(db, userData, NOW));
  assert.strictEqual(result.importado, false);
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].startsWith('[Fila] importação recusada: ') && warnings[0].includes(expectedMessage), warnings[0]);
  assert.deepStrictEqual(tables.readLists(db), { colecoes: [], ignorar: [], soStl: [] });
  assert.strictEqual(tables.readConfig(db).importadoEm, null);
  assert.strictEqual(importedFolders(userData).length, 0);
}

test('an empty fila-importar folder is refused and does not use up the import', () => {
  const { db, userData, inbox } = setup({ full: false });
  assertRefused(db, userData, 'colecoes.txt');
  assert.ok(fs.existsSync(inbox));
});

test('a file named fila-importar is refused', () => {
  const { db, userData, inbox } = setup({ full: false });
  fs.rmdirSync(inbox);
  fs.writeFileSync(inbox, 'x');
  assertRefused(db, userData, 'não é uma pasta');
  assert.ok(fs.statSync(inbox).isFile());
});

test('an unusable database is a refusal, not an exception', () => {
  const { db, userData } = setup();
  db.close();
  const { result, warnings } = quiet(() => importFiles(db, userData, NOW));
  assert.strictEqual(result.importado, false);
  assert.strictEqual(warnings.length, 1);
});

test('invalid contents are refused: state, panel, usage', () => {
  const cases = [
    ['estado.json', '[1]', 'estado.json precisa ser um objeto'],
    ['estado.json', JSON.stringify({ situacao: 5 }), '"situacao" precisa ser texto'],
    ['estado.json', JSON.stringify({ quando: 'ontem' }), '"quando" precisa ser número'],
    ['estado.js', '[1]', 'estado.js precisa ser um objeto'],
    ['contas-uso.json', '[1]', 'contas-uso.json precisa ser um objeto']
  ];
  for (const [file, text, message] of cases) {
    const { db, userData, inbox } = setup();
    fs.writeFileSync(path.join(inbox, file), text);
    assertRefused(db, userData, message);
    assert.ok(fs.existsSync(inbox));
  }
});

test('a bad usage value does not put the account name in the message', () => {
  const { db, userData, inbox } = setup();
  fs.writeFileSync(inbox + '/contas-uso.json', JSON.stringify({ 'conta9@exemplo.invalid': 'ontem' }));
  const { warnings } = quiet(() => importFiles(db, userData, NOW));
  assert.ok(warnings[0].includes('valor inválido numa das contas') && !warnings[0].includes('conta9'), warnings[0]);
});

test('without estado.json the panel supplies link and time', () => {
  const { db, userData, inbox } = setup();
  fs.rmSync(inbox + '/estado.json');
  fs.writeFileSync(inbox + '/estado.js', JSON.stringify({ ...PAINEL, link: link(7), quando: 1700000999 }));
  quiet(() => importFiles(db, userData, NOW));
  const state = /** @type {NonNullable<ReturnType<typeof tables.readState>>} */ (tables.readState(db));
  assert.strictEqual(state.link, link(7));
  assert.strictEqual(state.quando, 1700000999);
});

test('an existing destination folder is a failed rename, finished only when it is gone', () => {
  const { db, userData, inbox } = setup();
  const target = path.join(userData, 'fila-importado-20261114-123045');
  fs.mkdirSync(target);
  fs.writeFileSync(target + '/ocupado', 'x');
  const { result } = quiet(() => importFiles(db, userData, NOW));
  assert.strictEqual(result.importado, true);
  assert.ok(String(result.motivo).startsWith('renomear falhou'));
  assert.ok(fs.existsSync(inbox));
  assert.strictEqual(tables.readConfig(db).importadoEm, NOW);
  assert.strictEqual(tables.readLists(db).colecoes.length, 3);
});

test('files with Windows line endings give clean lists', () => {
  const { db, userData, inbox } = setup();
  fs.writeFileSync(inbox + '/colecoes.txt', `# c\r\n${collection(1)}\r\n${collection(2)}\r\n`);
  fs.writeFileSync(inbox + '/ignorar.txt', `${link(1)}  nota\r\n`);
  fs.writeFileSync(inbox + '/so-stl.txt', `${link(3)}\r\n${link(4)}\r\n`);
  quiet(() => importFiles(db, userData, NOW));
  assert.deepStrictEqual(tables.readLists(db), {
    colecoes: [collection(1), collection(2)],
    ignorar: [{ link: link(1), comentario: 'nota' }],
    soStl: [link(3), link(4)]
  });
});

process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
