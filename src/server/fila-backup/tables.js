'use strict';

/**
 * Tables of the backup queue (all named jp_fila_*) and the reads and writes on them.
 * Every function takes the database object as an argument and never keeps it: restoring a backup
 * closes and reopens the library database, and the copy may be older than the queue, so the tables
 * are checked again whenever the object is one we have not prepared yet.
 */

const { VALID_INTERVALS, parseHHMM, isValidZone } = require('./schedule');

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS jp_fila_config (chave TEXT PRIMARY KEY, valor TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jp_fila_colecoes (posicao INTEGER PRIMARY KEY, link TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS jp_fila_ignorar (link TEXT PRIMARY KEY, comentario TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS jp_fila_so_stl (link TEXT PRIMARY KEY, anotado_em INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS jp_fila_contas_uso (conta TEXT PRIMARY KEY, usada_em INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS jp_fila_estado (
    id INTEGER PRIMARY KEY CHECK (id = 1), situacao TEXT NOT NULL, link TEXT NOT NULL DEFAULT '',
    quando INTEGER NOT NULL, conta TEXT NOT NULL DEFAULT '', motivo TEXT, mensagem TEXT, painel TEXT, em_andamento TEXT
  );
`;

/** Database objects whose tables were already checked. */
const prepared = new WeakSet();

/**
 * Creates the tables if they are missing. Safe to call any number of times.
 * @param {import('better-sqlite3').Database} db
 * @returns {void}
 */
function ensureTables(db) {
  if (prepared.has(db)) return;
  db.exec(SCHEMA_SQL);
  prepared.add(db);
}

/**
 * @typedef {{ inicio: string, fim: string }} Janela
 * @typedef {{ ligada: boolean, intervaloMin: number, janela: Janela | null, fuso: string | null, proxima: number | null, ultimaInicio: number | null, importadoEm: number | null, organizar: boolean }} Config
 *   `organizar`: each queued collection's models also go into the library collection with its name (round.js).
 */

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function toNumberOrNull(value) {
  if (value === undefined || value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * The saved settings; without any, the queue is off, hourly, with no window and no zone (= UTC).
 * @param {import('better-sqlite3').Database} db
 * @returns {Config}
 */
function readConfig(db) {
  ensureTables(db);
  /** @type {Record<string, string>} */
  const raw = {};
  for (const row of /** @type {{ chave: string, valor: string }[]} */ (db.prepare('SELECT chave, valor FROM jp_fila_config').all())) raw[row.chave] = row.valor;
  const interval = Number(raw.intervalo_min);
  const inicio = raw.janela_inicio;
  const fim = raw.janela_fim;
  const hasWindow = parseHHMM(inicio) !== null && parseHHMM(fim) !== null && inicio !== fim;
  return {
    ligada: raw.ligada === '1',
    intervaloMin: VALID_INTERVALS.includes(interval) ? interval : 60,
    janela: hasWindow ? { inicio, fim } : null,
    fuso: isValidZone(raw.fuso) ? raw.fuso : null,
    proxima: toNumberOrNull(raw.proxima),
    ultimaInicio: toNumberOrNull(raw.ultima_inicio),
    importadoEm: toNumberOrNull(raw.importado_em),
    organizar: raw.organizar === '1'
  };
}

/**
 * Validates every change first, then stores them all in one transaction. A refused call stores
 * nothing. Keys not mentioned stay as they are; `janela: null` and `fuso: null` remove the setting.
 * @param {import('better-sqlite3').Database} db
 * @param {{ ligada?: boolean, intervaloMin?: number, janela?: Janela | null, fuso?: string | null, importadoEm?: number, organizar?: boolean }} changes
 * @returns {Config}
 */
function saveConfig(db, changes) {
  ensureTables(db);
  /** @type {[string, string | null][]} */
  const writes = [];
  if (changes.ligada !== undefined) {
    if (typeof changes.ligada !== 'boolean') throw new Error('O valor de "ligada" precisa ser sim ou não.');
    writes.push(['ligada', changes.ligada ? '1' : '0']);
  }
  if (changes.organizar !== undefined) {
    if (typeof changes.organizar !== 'boolean') throw new Error('O valor de "organizar" precisa ser sim ou não.');
    writes.push(['organizar', changes.organizar ? '1' : '0']);
  }
  if (changes.intervaloMin !== undefined) {
    if (!VALID_INTERVALS.includes(changes.intervaloMin)) throw new Error('O intervalo precisa ser 30 min, 1 h, 2 h, 4 h ou 6 h.');
    writes.push(['intervalo_min', String(changes.intervaloMin)]);
  }
  if (changes.janela !== undefined) {
    if (changes.janela === null) {
      writes.push(['janela_inicio', null], ['janela_fim', null]);
    } else {
      const { inicio, fim } = changes.janela;
      if (parseHHMM(inicio) === null || parseHHMM(fim) === null) throw new Error('O horário precisa estar no formato HH:MM (de 00:00 a 23:59).');
      if (inicio === fim) throw new Error('O início e o fim do horário não podem ser iguais.');
      writes.push(['janela_inicio', inicio], ['janela_fim', fim]);
    }
  }
  if (changes.fuso !== undefined) {
    if (changes.fuso !== null && !isValidZone(changes.fuso)) throw new Error('Fuso horário desconhecido.');
    writes.push(['fuso', changes.fuso]);
  }
  if (changes.importadoEm !== undefined) {
    if (!Number.isFinite(changes.importadoEm)) throw new Error('Data da importação inválida.');
    writes.push(['importado_em', String(changes.importadoEm)]);
  }
  storeConfig(db, writes);
  return readConfig(db);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {[string, string | null][]} writes key and value; a null value removes the key
 * @returns {void}
 */
function storeConfig(db, writes) {
  const put = db.prepare('INSERT OR REPLACE INTO jp_fila_config (chave, valor) VALUES (?, ?)');
  const drop = db.prepare('DELETE FROM jp_fila_config WHERE chave = ?');
  db.transaction(() => {
    for (const [key, value] of writes) {
      if (value === null) drop.run(key);
      else put.run(key, value);
    }
  })();
}

/**
 * Stores when the next round is due and when the last one started (ms). Unmentioned values stay;
 * `null` removes the value.
 * @param {import('better-sqlite3').Database} db
 * @param {{ proxima?: number | null, ultimaInicio?: number | null }} times
 * @returns {void}
 */
function setRunTimes(db, { proxima, ultimaInicio }) {
  ensureTables(db);
  /** @type {[string, string | null][]} */
  const writes = [];
  if (proxima !== undefined) writes.push(['proxima', proxima === null ? null : String(proxima)]);
  if (ultimaInicio !== undefined) writes.push(['ultima_inicio', ultimaInicio === null ? null : String(ultimaInicio)]);
  storeConfig(db, writes);
}

/**
 * One line of the collection list: the link, and after "->" the library collection its downloads go
 * into (the `organizar` setting) in place of the one with its MakerWorld name. A link has no spaces.
 * @param {string} line
 * @returns {{ link: string, destino: string | null }}
 */
function parseCollectionLine(line) {
  const m = /^(\S+?)\s*->\s*(.*\S)\s*$/.exec(line);
  return m ? { link: m[1], destino: m[2] } : { link: line, destino: null };
}

/**
 * @param {import('better-sqlite3').Database} db
 * @returns {{ colecoes: string[], ignorar: { link: string, comentario: string }[], soStl: string[] }}
 */
function readLists(db) {
  ensureTables(db);
  return {
    colecoes: /** @type {{ link: string }[]} */ (db.prepare('SELECT link FROM jp_fila_colecoes ORDER BY posicao').all()).map((r) => r.link),
    ignorar: /** @type {{ link: string, comentario: string }[]} */ (db.prepare('SELECT link, comentario FROM jp_fila_ignorar ORDER BY rowid').all()),
    soStl: /** @type {{ link: string }[]} */ (db.prepare('SELECT link FROM jp_fila_so_stl ORDER BY rowid').all()).map((r) => r.link)
  };
}

/**
 * Replaces the collection list and the ignore list as a whole, in one transaction (the STL-only list
 * is not touched). Lines and links are trimmed first; those that are then empty or start with # are
 * dropped (the old script's comment lines), without refusing the list.
 * @param {import('better-sqlite3').Database} db
 * @param {{ colecoes: string[], ignorar: { link: string, comentario?: string }[] }} lists
 * @returns {ReturnType<typeof readLists>}
 */
function saveLists(db, { colecoes, ignorar }) {
  ensureTables(db);
  if (!Array.isArray(colecoes) || colecoes.some((line) => typeof line !== 'string')) throw new Error('A lista de coleções é inválida.');
  if (!Array.isArray(ignorar) || ignorar.some((item) => !item || typeof item.link !== 'string')) throw new Error('A lista de links ignorados é inválida.');
  const links = colecoes.map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
  const kept = ignorar
    .map((item) => ({ link: item.link.trim(), comentario: String(item.comentario ?? '') }))
    .filter((item) => item.link && !item.link.startsWith('#'));
  db.transaction(() => {
    db.prepare('DELETE FROM jp_fila_colecoes').run();
    const addCollection = db.prepare('INSERT INTO jp_fila_colecoes (posicao, link) VALUES (?, ?)');
    links.forEach((link, index) => addCollection.run(index, link));
    db.prepare('DELETE FROM jp_fila_ignorar').run();
    const addIgnored = db.prepare('INSERT OR IGNORE INTO jp_fila_ignorar (link, comentario) VALUES (?, ?)');
    for (const item of kept) addIgnored.run(item.link, item.comentario);
  })();
  return readLists(db);
}

/**
 * Remembers a model that has no print profile (STL only). Repeating it keeps the first time.
 * @param {import('better-sqlite3').Database} db
 * @param {string} link
 * @param {number} quandoMs
 * @returns {void}
 */
function addSoStl(db, link, quandoMs) {
  ensureTables(db);
  db.prepare('INSERT OR IGNORE INTO jp_fila_so_stl (link, anotado_em) VALUES (?, ?)').run(link, quandoMs);
}

/**
 * Adds a link to the ignored list (the page shows it and can take it out). One already there is kept as it is.
 * @param {import('better-sqlite3').Database} db
 * @param {string} link
 * @param {string} comentario
 * @returns {void}
 */
function addIgnored(db, link, comentario) {
  ensureTables(db);
  db.prepare('INSERT OR IGNORE INTO jp_fila_ignorar (link, comentario) VALUES (?, ?)').run(link, comentario);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @returns {Record<string, number>} account name → seconds since the epoch of the last time the queue used it
 */
function readAccountUse(db) {
  ensureTables(db);
  /** @type {Record<string, number>} */
  const use = {};
  for (const row of /** @type {{ conta: string, usada_em: number }[]} */ (db.prepare('SELECT conta, usada_em FROM jp_fila_contas_uso').all()))
    use[row.conta] = row.usada_em;
  return use;
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} conta
 * @param {number} segundos
 * @returns {void}
 */
function noteAccountUse(db, conta, segundos) {
  ensureTables(db);
  db.prepare('INSERT OR REPLACE INTO jp_fila_contas_uso (conta, usada_em) VALUES (?, ?)').run(conta, segundos);
}

/**
 * @param {string | null | undefined} text
 * @returns {any}
 */
function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * @typedef {{ situacao: string, link: string, quando: number, conta: string, painel: any, emAndamento: { link: string, desde: number } | null, motivo?: string, mensagem?: string }} FilaState
 */

/**
 * @param {import('better-sqlite3').Database} db
 * @returns {FilaState | null} null before the first write
 */
function readState(db) {
  ensureTables(db);
  const row = /** @type {any} */ (db.prepare('SELECT * FROM jp_fila_estado WHERE id = 1').get());
  if (!row) return null;
  /** @type {FilaState} */
  const state = {
    situacao: row.situacao,
    link: row.link,
    quando: row.quando,
    conta: row.conta,
    painel: parseJson(row.painel),
    emAndamento: parseJson(row.em_andamento)
  };
  if (row.motivo !== null) state.motivo = row.motivo;
  if (row.mensagem !== null) state.mensagem = row.mensagem;
  return state;
}

/**
 * A new situation without its own motivo/mensagem clears both, so "baixando" never inherits the old
 * "parada/janela" reason; without a new situation they stay unless given.
 * @param {{ situacao?: string, motivo?: string | null, mensagem?: string | null }} partial
 * @param {{ motivo: string | null, mensagem: string | null }} row
 * @returns {[string | null, string | null]}
 */
function reasonAndMessage(partial, row) {
  const reset = partial.situacao !== undefined;
  const pick = (/** @type {string | null | undefined} */ given, /** @type {string | null} */ old) => (given !== undefined ? given : reset ? null : old);
  return [pick(partial.motivo, row.motivo), pick(partial.mensagem, row.mensagem)];
}

/**
 * Merges the given fields into the single state row (created on the first write). `quando` is in
 * seconds since 1970, as in estado.json; the first write without one uses the current time. `null` clears
 * `motivo`, `mensagem`, `painel` and `emAndamento`; a field left out stays as it was.
 * @param {import('better-sqlite3').Database} db
 * @param {Partial<Omit<FilaState, 'motivo' | 'mensagem'>> & { motivo?: string | null, mensagem?: string | null }} partial
 * @returns {void}
 */
function writeState(db, partial) {
  ensureTables(db);
  const row = /** @type {any} */ (db.prepare('SELECT * FROM jp_fila_estado WHERE id = 1').get()) || {
    situacao: 'conferindo',
    link: '',
    quando: Math.floor(Date.now() / 1000),
    conta: '',
    motivo: null,
    mensagem: null,
    painel: null,
    em_andamento: null
  };
  /** @param {unknown} value @param {string | null} current */
  const json = (value, current) => (value === undefined ? current : value === null ? null : JSON.stringify(value));
  db.prepare(
    `INSERT OR REPLACE INTO jp_fila_estado (id, situacao, link, quando, conta, motivo, mensagem, painel, em_andamento)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    partial.situacao ?? row.situacao,
    partial.link ?? row.link,
    partial.quando ?? row.quando,
    partial.conta ?? row.conta,
    ...reasonAndMessage(partial, row),
    json(partial.painel, row.painel),
    json(partial.emAndamento, row.em_andamento)
  );
}

module.exports = {
  parseCollectionLine,
  ensureTables,
  readConfig,
  saveConfig,
  setRunTimes,
  readLists,
  saveLists,
  addSoStl,
  addIgnored,
  readAccountUse,
  noteAccountUse,
  readState,
  writeState
};
