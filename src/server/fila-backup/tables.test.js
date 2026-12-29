#!/usr/bin/env node
'use strict';

// Tests for the backup queue's tables (tables.js), on throw-away SQLite files.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const tables = require('./tables');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fila-tables-'));
let counter = 0;
const newDb = () => new Database(path.join(dir, `t${++counter}.db`));

function test(name, fn) {
  try {
    fn();
    console.log('ok ' + name);
  } catch (err) {
    console.error('FAIL ' + name + ': ' + err.message);
    process.exitCode = 1;
  }
}

const tableNames = (db) =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'jp_fila_%' ORDER BY name")
    .all()
    .map((r) => r.name);

test('ensureTables creates the six tables and can run twice', () => {
  const db = newDb();
  tables.ensureTables(db);
  tables.ensureTables(db);
  assert.deepStrictEqual(tableNames(db), ['jp_fila_colecoes', 'jp_fila_config', 'jp_fila_contas_uso', 'jp_fila_estado', 'jp_fila_ignorar', 'jp_fila_so_stl']);
});

test('tables are recreated on a fresh database object (a restored backup lacks them)', () => {
  const file = path.join(dir, 'restored.db');
  const first = new Database(file);
  tables.saveConfig(first, { ligada: true });
  first.close();
  // the restore swaps in an older copy of the file that has no queue tables
  fs.rmSync(file);
  const second = new Database(file);
  assert.deepStrictEqual(tableNames(second), []);
  assert.strictEqual(tables.readConfig(second).ligada, false, 'comes back switched off');
  assert.strictEqual(tableNames(second).length, 6);
});

test('defaults without any saved configuration: off, hourly, no window, no zone', () => {
  assert.deepStrictEqual(tables.readConfig(newDb()), {
    ligada: false,
    intervaloMin: 60,
    janela: null,
    fuso: null,
    proxima: null,
    ultimaInicio: null,
    importadoEm: null,
    organizar: false
  });
});

test('organizar (put the models in the collection named as on MakerWorld): off by default, saved alone, refused when not yes/no', () => {
  const db = newDb();
  tables.saveConfig(db, { ligada: true, intervaloMin: 120 });
  assert.strictEqual(tables.saveConfig(db, { organizar: true }).organizar, true);
  assert.deepStrictEqual([tables.readConfig(db).ligada, tables.readConfig(db).intervaloMin], [true, 120], 'the other settings stay');
  assert.strictEqual(tables.saveConfig(db, { ligada: false }).organizar, true, 'stays when not mentioned');
  assert.strictEqual(tables.saveConfig(db, { organizar: false }).organizar, false);
  assert.throws(() => tables.saveConfig(db, /** @type {any} */ ({ organizar: 'sim', ligada: true })), /organizar/i);
  assert.deepStrictEqual([tables.readConfig(db).organizar, tables.readConfig(db).ligada], [false, false], 'nothing stored');
});

test('saveConfig stores and returns the configuration, keeping what is not mentioned', () => {
  const db = newDb();
  const saved = tables.saveConfig(db, { ligada: true, intervaloMin: 120, janela: { inicio: '22:00', fim: '06:00' }, fuso: 'America/Argentina/Buenos_Aires' });
  assert.strictEqual(saved.ligada, true);
  assert.strictEqual(saved.intervaloMin, 120);
  assert.deepStrictEqual(saved.janela, { inicio: '22:00', fim: '06:00' });
  const again = tables.saveConfig(db, { ligada: false });
  assert.strictEqual(again.ligada, false);
  assert.strictEqual(again.intervaloMin, 120);
  assert.deepStrictEqual(again.janela, { inicio: '22:00', fim: '06:00' });
  assert.deepStrictEqual(tables.readConfig(db), again);
  assert.strictEqual(tables.saveConfig(db, { janela: null }).janela, null, 'null removes the window');
});

test('every valid interval is accepted', () => {
  const db = newDb();
  for (const min of [30, 60, 120, 240, 360]) assert.strictEqual(tables.saveConfig(db, { intervaloMin: min }).intervaloMin, min);
});

test('saveConfig refuses bad values with a Portuguese message and stores nothing', () => {
  const db = newDb();
  const before = tables.readConfig(db);
  /** @type {[any, RegExp][]} */
  const bad = [
    [{ intervaloMin: 45 }, /intervalo/i],
    [{ janela: { inicio: '25:00', fim: '06:00' } }, /hor[aá]rio/i],
    [{ janela: { inicio: '22:00', fim: '22:00' } }, /iguais/],
    [{ fuso: 'Lua/Marte' }, /fuso/i],
    [{ ligada: 'sim' }, /ligada/i],
    [{ ligada: true, intervaloMin: 45 }, /intervalo/i] // the valid half must not be stored either
  ];
  for (const [changes, pattern] of bad) {
    assert.throws(() => tables.saveConfig(db, changes), pattern, JSON.stringify(changes));
    assert.deepStrictEqual(tables.readConfig(db), before, 'nothing stored after ' + JSON.stringify(changes));
  }
});

test('setRunTimes stores the next run and the last start', () => {
  const db = newDb();
  tables.setRunTimes(db, { proxima: 1000, ultimaInicio: 500 });
  assert.strictEqual(tables.readConfig(db).proxima, 1000);
  assert.strictEqual(tables.readConfig(db).ultimaInicio, 500);
  tables.setRunTimes(db, { proxima: 2000 });
  assert.strictEqual(tables.readConfig(db).proxima, 2000);
  assert.strictEqual(tables.readConfig(db).ultimaInicio, 500, 'unmentioned value stays');
});

test('lists keep their order; saveLists replaces both lists and leaves the STL-only list alone', () => {
  const db = newDb();
  tables.addSoStl(db, 'https://makerworld.com/en/models/900001', 10);
  tables.saveLists(db, {
    colecoes: ['https://makerworld.com/en/collections/910003', 'https://makerworld.com/en/collections/910001', 'https://makerworld.com/en/collections/910002'],
    ignorar: [
      { link: 'https://makerworld.com/en/models/900010', comentario: 'grande demais' },
      { link: 'https://makerworld.com/en/models/900009', comentario: '' }
    ]
  });
  let lists = tables.readLists(db);
  assert.deepStrictEqual(lists.colecoes, [
    'https://makerworld.com/en/collections/910003',
    'https://makerworld.com/en/collections/910001',
    'https://makerworld.com/en/collections/910002'
  ]);
  assert.deepStrictEqual(lists.ignorar, [
    { link: 'https://makerworld.com/en/models/900010', comentario: 'grande demais' },
    { link: 'https://makerworld.com/en/models/900009', comentario: '' }
  ]);
  assert.deepStrictEqual(lists.soStl, ['https://makerworld.com/en/models/900001']);
  tables.saveLists(db, { colecoes: ['https://makerworld.com/en/collections/910009'], ignorar: [] });
  lists = tables.readLists(db);
  assert.deepStrictEqual(lists.colecoes, ['https://makerworld.com/en/collections/910009']);
  assert.deepStrictEqual(lists.ignorar, []);
  assert.deepStrictEqual(lists.soStl, ['https://makerworld.com/en/models/900001']);
});

test('saveLists is all or nothing and drops blank lines and # comments', () => {
  const db = newDb();
  tables.saveLists(db, { colecoes: ['  https://makerworld.com/en/collections/910001  ', '', '# desligada', '   '], ignorar: [] });
  assert.deepStrictEqual(tables.readLists(db).colecoes, ['https://makerworld.com/en/collections/910001']);
  assert.throws(() =>
    tables.saveLists(db, { colecoes: ['https://makerworld.com/en/collections/910002'], ignorar: /** @type {any} */ ([{ comentario: 'sem link' }]) })
  );
  assert.deepStrictEqual(tables.readLists(db).colecoes, ['https://makerworld.com/en/collections/910001'], 'first list not replaced when the second is bad');
});

test('addSoStl twice does not duplicate and keeps the first time', () => {
  const db = newDb();
  tables.addSoStl(db, 'https://makerworld.com/en/models/900001', 10);
  tables.addSoStl(db, 'https://makerworld.com/en/models/900002', 20);
  tables.addSoStl(db, 'https://makerworld.com/en/models/900001', 30);
  assert.deepStrictEqual(tables.readLists(db).soStl, ['https://makerworld.com/en/models/900001', 'https://makerworld.com/en/models/900002']);
  assert.strictEqual(db.prepare('SELECT anotado_em FROM jp_fila_so_stl WHERE link = ?').get('https://makerworld.com/en/models/900001').anotado_em, 10);
});

test('account use: noteAccountUse overwrites, readAccountUse returns seconds', () => {
  const db = newDb();
  assert.deepStrictEqual(tables.readAccountUse(db), {});
  tables.noteAccountUse(db, 'a@exemplo.invalid', 100);
  tables.noteAccountUse(db, 'b@exemplo.invalid', 200);
  tables.noteAccountUse(db, 'a@exemplo.invalid', 300);
  assert.deepStrictEqual(tables.readAccountUse(db), { 'a@exemplo.invalid': 300, 'b@exemplo.invalid': 200 });
});

test('state: none at first, writeState merges into one row', () => {
  const db = newDb();
  assert.strictEqual(tables.readState(db), null);
  tables.writeState(db, { situacao: 'conferindo', quando: 1000, conta: 'a@exemplo.invalid', painel: { situacao: 'conferindo', baixados: 0 } });
  tables.writeState(db, {
    situacao: 'baixando',
    link: 'https://makerworld.com/en/models/900001',
    emAndamento: { link: 'https://makerworld.com/en/models/900001', desde: 1500 }
  });
  /** @type {any} */
  let st = tables.readState(db);
  assert.strictEqual(st.situacao, 'baixando');
  assert.strictEqual(st.link, 'https://makerworld.com/en/models/900001');
  assert.strictEqual(st.quando, 1000);
  assert.strictEqual(st.conta, 'a@exemplo.invalid');
  assert.deepStrictEqual(st.painel, { situacao: 'conferindo', baixados: 0 });
  assert.deepStrictEqual(st.emAndamento, { link: 'https://makerworld.com/en/models/900001', desde: 1500 });
  assert.strictEqual('motivo' in st, false);
  tables.writeState(db, { situacao: 'parada', motivo: 'janela', mensagem: 'x', emAndamento: null });
  st = tables.readState(db);
  assert.strictEqual(st.motivo, 'janela');
  assert.strictEqual(st.mensagem, 'x');
  assert.strictEqual(st.emAndamento, null);
  tables.writeState(db, { situacao: 'fim', motivo: null, mensagem: null });
  st = tables.readState(db);
  assert.strictEqual('motivo' in st, false, 'null clears the reason');
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM jp_fila_estado').get().n, 1);
});

test('the first state written without quando gets the current time in seconds, like estado.json', () => {
  const db = newDb();
  const before = Math.floor(Date.now() / 1000);
  tables.writeState(db, { painel: { situacao: 'conferindo' } });
  const quando = /** @type {any} */ (tables.readState(db)).quando;
  assert.ok(quando >= before && quando <= Math.floor(Date.now() / 1000) + 1, `seconds, got ${quando}`);
});

test('a new situation clears the old motivo and mensagem; without one they stay', () => {
  const db = newDb();
  tables.writeState(db, { situacao: 'parada', motivo: 'janela', mensagem: 'fora do horário', quando: 1 });
  tables.writeState(db, { link: 'https://makerworld.com/en/models/900001' });
  assert.strictEqual(/** @type {any} */ (tables.readState(db)).motivo, 'janela', 'kept when no situacao is given');
  tables.writeState(db, { situacao: 'baixando' });
  const st = /** @type {any} */ (tables.readState(db));
  assert.strictEqual('motivo' in st, false);
  assert.strictEqual('mensagem' in st, false);
  tables.writeState(db, { situacao: 'limite', motivo: 'login' });
  assert.strictEqual(/** @type {any} */ (tables.readState(db)).motivo, 'login');
});

test('saveLists trims before filtering # and blanks, and drops bad ignore entries without refusing', () => {
  const db = newDb();
  const lists = tables.saveLists(db, {
    colecoes: ['  # comentário com espaço', '\t', ' https://makerworld.com/en/collections/910001 '],
    ignorar: [
      { link: ' # comentário ', comentario: 'x' },
      { link: '   ', comentario: '' },
      { link: ' https://makerworld.com/en/models/900010 ', comentario: 'ok' }
    ]
  });
  assert.deepStrictEqual(lists.colecoes, ['https://makerworld.com/en/collections/910001']);
  assert.deepStrictEqual(lists.ignorar, [{ link: 'https://makerworld.com/en/models/900010', comentario: 'ok' }]);
});

test('parseCollectionLine: the link alone, or with the library collection its downloads go into', () => {
  const link = 'https://makerworld.com/pt/collections/910001-exemplo';
  assert.deepStrictEqual(tables.parseCollectionLine(link), { link, destino: null });
  for (const line of [`${link} -> Minha coleção`, `${link}->Minha coleção`, `${link}  ->   Minha coleção  `])
    assert.deepStrictEqual(tables.parseCollectionLine(line), { link, destino: 'Minha coleção' }, line);
  assert.deepStrictEqual(tables.parseCollectionLine(`${link} -> A -> B`), { link, destino: 'A -> B' });
  // no name after the arrow: not a destination (the page refuses the line)
  assert.deepStrictEqual(tables.parseCollectionLine(`${link} -> `), { link: `${link} -> `, destino: null });
  // the whole line is what is stored and shown again
  const db = newDb();
  assert.deepStrictEqual(tables.saveLists(db, { colecoes: [`${link} -> Minha coleção`], ignorar: [] }).colecoes, [`${link} -> Minha coleção`]);
});

test('setRunTimes with null removes the value instead of storing the text null', () => {
  const db = newDb();
  tables.setRunTimes(db, { proxima: 1000, ultimaInicio: 500 });
  tables.setRunTimes(db, { proxima: null });
  assert.strictEqual(tables.readConfig(db).proxima, null);
  assert.strictEqual(tables.readConfig(db).ultimaInicio, 500);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM jp_fila_config WHERE valor = 'null'").get().n, 0);
});

test('invalid stored values read as the defaults', () => {
  const db = newDb();
  tables.ensureTables(db);
  const put = db.prepare('INSERT INTO jp_fila_config (chave, valor) VALUES (?, ?)');
  for (const [k, v] of [
    ['intervalo_min', '45'],
    ['janela_inicio', '25:00'],
    ['janela_fim', '06:00'],
    ['fuso', 'Lua/Marte'],
    ['proxima', 'abc'],
    ['ligada', 'talvez'],
    ['organizar', 'talvez']
  ])
    put.run(k, v);
  assert.deepStrictEqual(tables.readConfig(db), {
    ligada: false,
    intervaloMin: 60,
    janela: null,
    fuso: null,
    proxima: null,
    ultimaInicio: null,
    importadoEm: null,
    organizar: false
  });
  put.run('janela_inicio2', 'x');
  db.prepare("UPDATE jp_fila_config SET valor = '22:00' WHERE chave = 'janela_inicio'").run();
  db.prepare("INSERT OR REPLACE INTO jp_fila_config VALUES ('janela_fim', '22:00')").run();
  assert.strictEqual(tables.readConfig(db).janela, null, 'start equal to end counts as no window');
});

test('inside an outer transaction, every write is undone together when it fails', () => {
  const db = newDb();
  tables.saveConfig(db, { intervaloMin: 30 });
  assert.throws(() =>
    db.transaction(() => {
      tables.saveConfig(db, { ligada: true, intervaloMin: 240 });
      tables.setRunTimes(db, { proxima: 5 });
      tables.saveLists(db, { colecoes: ['https://makerworld.com/en/collections/910001'], ignorar: [] });
      tables.addSoStl(db, 'https://makerworld.com/en/models/900001', 1);
      tables.noteAccountUse(db, 'a@exemplo.invalid', 9);
      tables.writeState(db, { situacao: 'fim', quando: 3 });
      throw new Error('falhou no meio');
    })()
  );
  assert.strictEqual(tables.readConfig(db).intervaloMin, 30);
  assert.strictEqual(tables.readConfig(db).ligada, false);
  assert.strictEqual(tables.readConfig(db).proxima, null);
  assert.deepStrictEqual(tables.readLists(db), { colecoes: [], ignorar: [], soStl: [] });
  assert.deepStrictEqual(tables.readAccountUse(db), {});
  assert.strictEqual(tables.readState(db), null);
  // and when the outer transaction succeeds, everything stays
  db.transaction(() => {
    tables.saveConfig(db, { ligada: true });
    tables.writeState(db, { situacao: 'fim', quando: 3 });
  })();
  assert.strictEqual(tables.readConfig(db).ligada, true);
  assert.strictEqual(/** @type {any} */ (tables.readState(db)).situacao, 'fim');
});

fs.rmSync(dir, { recursive: true, force: true });
