'use strict';

/**
 * One-time import of the files the external backup script kept (collection list, ignore list,
 * STL-only list, account usage, last state and panel). The files are dropped in `fila-importar/`
 * inside the data folder; once they are stored the folder is renamed to `fila-importado-<date>`,
 * which keeps the originals as the way back.
 */

const fs = require('fs');
const path = require('path');
const tables = require('./tables');

const INBOX = 'fila-importar';

/**
 * @param {string} folder
 * @param {string} name
 * @returns {string | null} the file's text, or null when the file does not exist
 */
function readOptional(folder, name) {
  const file = path.join(folder, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

/**
 * @param {string | null} text
 * @param {string} name file name, for the error message
 * @returns {any} the parsed JSON, or null when there is no text
 */
function parseOptionalJson(text, name) {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`${name} não é um JSON válido (${/** @type {Error} */ (err).message})`, { cause: err });
  }
}

/**
 * @param {number} ms
 * @returns {string} AAAAMMDD-HHMMSS in UTC
 */
function stamp(ms) {
  return new Date(ms)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, '')
    .replace('T', '-');
}

/**
 * Reads and checks every file; nothing is stored here, so a bad file refuses the whole import.
 * @param {string} folder
 */
function readFiles(folder) {
  const collectionsText = readOptional(folder, 'colecoes.txt');
  if (collectionsText === null) throw new Error('a pasta não tem colecoes.txt');
  const collections = collectionsText.split(/\r?\n/);
  // The old script took the first word as the link and the rest of the line as a comment.
  const ignored = (readOptional(folder, 'ignorar.txt') || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [link, ...rest] = line.split(/\s+/);
      return { link, comentario: rest.join(' ') };
    });
  const stlOnly = (readOptional(folder, 'so-stl.txt') || '').split(/\s+/).filter(Boolean);
  const use = parseOptionalJson(readOptional(folder, 'contas-uso.json'), 'contas-uso.json') ?? {};
  if (!isPlainObject(use)) throw new Error('contas-uso.json precisa ser um objeto');
  for (const seconds of Object.values(use)) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds)) throw new Error('contas-uso.json: valor inválido numa das contas');
  }
  const state = parseOptionalJson(readOptional(folder, 'estado.json'), 'estado.json');
  if (state !== null) {
    if (!isPlainObject(state)) throw new Error('estado.json precisa ser um objeto');
    for (const key of ['situacao', 'link', 'conta']) {
      if (state[key] !== undefined && typeof state[key] !== 'string') throw new Error(`estado.json: "${key}" precisa ser texto`);
    }
    if (state.quando !== undefined && (typeof state.quando !== 'number' || !Number.isFinite(state.quando)))
      throw new Error('estado.json: "quando" precisa ser número');
  }
  const panel = parseOptionalJson(readOptional(folder, 'estado.js'), 'estado.js');
  if (panel !== null && !isPlainObject(panel)) throw new Error('estado.js precisa ser um objeto');
  return { collections, ignored, stlOnly, use, state, panel };
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {string} userData
 * @param {number} nowMs
 * @param {(from: string, to: string) => void} rename
 * @returns {string | undefined} the reason the rename failed, if it did
 */
function moveInbox(userData, nowMs, rename) {
  try {
    rename(path.join(userData, INBOX), path.join(userData, `fila-importado-${stamp(nowMs)}`));
    return undefined;
  } catch (err) {
    const message = /** @type {Error} */ (err).message;
    console.warn(`[Fila] importação gravada, mas não consegui renomear ${INBOX}: ${message}`);
    return `renomear falhou: ${message}`;
  }
}

/**
 * Imports the files once. Runs in one transaction; the folder is renamed only after the commit, so
 * a crash in between is finished by the next call (which only renames). Leaves the queue switched off.
 * Never throws: a problem refuses the import (nothing stored, folder untouched) and is logged.
 * @param {import('better-sqlite3').Database} db
 * @param {string} userData the server's data folder
 * @param {number} nowMs
 * @param {{ rename?: (from: string, to: string) => void }} [options] `rename` is replaceable for tests
 * @returns {{ importado: boolean, motivo?: string, pasta?: string, colecoes?: number, ignorados?: number, soStl?: number, contas?: number }}
 */
function importFiles(db, userData, nowMs, { rename = fs.renameSync } = {}) {
  const inbox = path.join(userData, INBOX);
  if (!fs.existsSync(inbox)) return { importado: false, motivo: 'sem pasta para importar' };
  /** @type {ReturnType<typeof readFiles>} */
  let files;
  try {
    if (!fs.statSync(inbox).isDirectory()) throw new Error(`${INBOX} não é uma pasta`);
    if (tables.readConfig(db).importadoEm !== null) {
      console.log(`[Fila] ${INBOX} ignorada: já importado`);
      const failure = moveInbox(userData, nowMs, rename);
      return { importado: false, motivo: failure || 'já importado; pasta renomeada' };
    }
    files = readFiles(inbox);
    db.transaction(() => {
      tables.saveLists(db, { colecoes: files.collections, ignorar: files.ignored });
      for (const link of files.stlOnly) tables.addSoStl(db, link, nowMs);
      for (const [account, seconds] of Object.entries(files.use)) tables.noteAccountUse(db, account, seconds);
      if (files.state || files.panel) {
        const state = files.state || {};
        const panel = files.panel || {};
        tables.writeState(db, {
          situacao: state.situacao ?? panel.situacao ?? 'fim',
          link: state.link ?? (typeof panel.link === 'string' ? panel.link : ''),
          quando: state.quando ?? (typeof panel.quando === 'number' ? panel.quando : Math.floor(nowMs / 1000)),
          conta: state.conta ?? '',
          ...(files.panel ? { painel: files.panel } : {})
        });
      }
      tables.saveConfig(db, { ligada: false, importadoEm: nowMs });
    })();
  } catch (err) {
    const message = /** @type {Error} */ (err).message;
    console.warn(`[Fila] importação recusada: ${message}`);
    return { importado: false, motivo: `recusada: ${message}` };
  }
  const stored = tables.readLists(db);
  const counts = { colecoes: stored.colecoes.length, ignorados: stored.ignorar.length, soStl: stored.soStl.length, contas: Object.keys(files.use).length };
  const failure = moveInbox(userData, nowMs, rename);
  const pasta = `fila-importado-${stamp(nowMs)}`;
  console.log(
    `[Fila] importação feita: ${counts.colecoes} coleções, ${counts.ignorados} ignorados, ${counts.soStl} só-STL, ${counts.contas} contas; pasta ${failure ? INBOX : pasta}`
  );
  return { importado: true, ...(failure ? { motivo: failure } : {}), pasta: failure ? INBOX : pasta, ...counts };
}

module.exports = { importFiles };
