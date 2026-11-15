'use strict';

/**
 * Moving pictures already in the database into files (src/core/thumbnail-files.js), a batch of rows
 * at a time; and back (inline). Shared by the command line tool (thumbnail-files-cli.js: the whole
 * library with the app stopped) and the app's background job (what is left after a restore).
 *
 * - The files are written before the row points at them; if anything fails before the UPDATE, the
 *   batch is rolled back and the files stay unused (the next round finds them and writes nothing).
 * - The UPDATE only applies when the row still holds what was read (compare-and-set): pictures saved
 *   meanwhile are never overwritten with the older ones; that row is left for the next batch.
 * - A model's grid copy (grid_thumbnails) is kept: the author's trigger deletes it whenever the
 *   thumbnail text changes, and the grid would make every copy again (hours on a large library on a
 *   Raspberry Pi) although the pictures are the same. It is put back in the same transaction.
 *
 * The database connection is passed in (better-sqlite3); nothing here opens one.
 */

const fs = require('fs');
const thumbnailFiles = require('../core/thumbnail-files');

/** The columns that hold pictures, and how their rows are found (model_folders has no integer key). */
const TABLES = {
  models: { key: 'id', column: 'thumbnail' },
  model_folders: { key: 'rowid', column: 'cover_thumbnail' }
};

function tableOf(table) {
  const spec = TABLES[/** @type {keyof typeof TABLES} */ (table)];
  if (!spec) throw new Error(`not a table with pictures: ${table}`);
  return spec;
}

/** The grid copy of a model, to put back after its thumbnail text changes; undefined when none. */
function gridRowOf(db, id) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'grid_thumbnails'").get();
  return exists ? db.prepare('SELECT * FROM grid_thumbnails WHERE model_id = ?').get(id) : undefined;
}

/**
 * Store transform(value) in one row, when it differs and the row was not changed meanwhile.
 * @returns {'converted' | 'unchanged' | 'changed' | 'gone'}
 */
function rewriteRow(db, table, id, transform) {
  const { key, column } = tableOf(table);
  const row = db.prepare(`SELECT ${column} AS value FROM ${table} WHERE ${key} = ?`).get(id);
  if (!row) return 'gone';
  const next = transform(row.value);
  if (next === row.value) return 'unchanged';
  const grid = table === 'models' ? gridRowOf(db, id) : undefined;
  return db.transaction(() => {
    const { changes } = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ? AND ${column} = ?`).run(next, id, row.value);
    if (!changes) return 'changed';
    if (grid) {
      const columns = Object.keys(grid);
      db.prepare(`INSERT OR REPLACE INTO grid_thumbnails (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`).run(...Object.values(grid));
    }
    return 'converted';
  })();
}

/** Every picture of the value as a file reference (the parts that stay in the database are kept). */
const toReferences = (dir, durable) => (value) => thumbnailFiles.toStored(value, { force: true, dir, durable });

/** The value with every reference read back; a missing file stops it (it would drop the picture). */
const toDataUrls = (dir) => (value) => {
  const at = dir || thumbnailFiles.filesDir();
  for (const name of thumbnailFiles.namesIn(value)) {
    if (!fs.existsSync(thumbnailFiles.fileOf(name, at))) throw new Error(`a picture file is missing: ${name}`);
  }
  return thumbnailFiles.expand(value, { dir: at });
};

/**
 * Convert one row's pictures into files.
 * @param {any} db better-sqlite3 connection
 * @param {number} id models.id (model_folders: its rowid)
 * @param {{ table?: string, dir?: string, durable?: boolean }} [options] durable: false when the caller flushes the disk at the end.
 */
function convertRow(db, id, { table = 'models', dir, durable = true } = {}) {
  return rewriteRow(db, table, id, toReferences(dir, durable));
}

/**
 * Rows after `afterId`, at most `limit`, in one transaction (an error rolls back the whole batch).
 * Stops early once budgetMs is spent (checked after each row: one row is always done). beforeCommit
 * runs last inside the transaction: a caller that writes files without an fsync each flushes them
 * there, so no committed row points at a file that a power cut could still cut short.
 * Answers where to go on (afterId: before the first row that changed meanwhile, so it is done again),
 * and done when the end of the table was reached with nothing left behind.
 * @param {any} db
 * @param {{ table?: string, afterId?: number, limit?: number, budgetMs?: number, now?: () => number, beforeCommit?: () => void }} options
 * @param {(value: any) => any} transform
 */
function runBatch(db, { table = 'models', afterId = 0, limit = 200, budgetMs = Infinity, now = Date.now, beforeCommit }, transform) {
  const { key } = tableOf(table);
  const ids = db.prepare(`SELECT ${key} AS id FROM ${table} WHERE ${key} > ? ORDER BY ${key} LIMIT ?`).pluck().all(afterId, limit);
  const result = { afterId, rows: 0, converted: 0, skipped: 0, done: false };
  /** @type {number | null} */
  let retryAfter = null;
  const started = now();
  db.transaction(() => {
    for (const id of ids) {
      const status = rewriteRow(db, table, id, transform);
      result.rows++;
      result.afterId = id;
      if (status === 'converted') result.converted++;
      else if (status === 'changed') {
        result.skipped++;
        if (retryAfter === null) retryAfter = id - 1;
      }
      if (now() - started >= budgetMs) break;
    }
    if (beforeCommit) beforeCommit();
  })();
  result.done = ids.length < limit && result.rows === ids.length && retryAfter === null;
  if (retryAfter !== null) result.afterId = retryAfter;
  return result;
}

/**
 * Convert the pictures of the rows after afterId into files.
 * @param {any} db better-sqlite3 connection
 * @param {{ table?: string, afterId?: number, limit?: number, dir?: string, durable?: boolean, budgetMs?: number, now?: () => number, beforeCommit?: () => void }} [options]
 * @returns {{ afterId: number, rows: number, converted: number, skipped: number, done: boolean }}
 */
function convertBatch(db, { dir, durable = true, ...options } = {}) {
  return runBatch(db, options, toReferences(dir, durable));
}

/**
 * The way back: the references of the rows after afterId become data URLs again. Throws, rolling the
 * batch back, when a referenced file is missing.
 * @param {any} db better-sqlite3 connection
 * @param {{ table?: string, afterId?: number, limit?: number, dir?: string }} [options]
 */
function inlineBatch(db, { dir, ...options } = {}) {
  return runBatch(db, options, toDataUrls(dir));
}

module.exports = { TABLES, convertBatch, convertRow, inlineBatch };
