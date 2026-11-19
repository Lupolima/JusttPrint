'use strict';

/**
 * A page of the library's list without working out the columns of every model that matches. With
 * ORDER BY … LIMIT, SQLite computes all of a row's columns before it knows whether the row ends up
 * on the page (and carries them through the sort), so a page near the end of a large library paid
 * for the subqueries (tag list, places) of every model before it. readPage finds the page's rows
 * first and works out the columns for those rows only, in the same order as the single query.
 */

/**
 * Add `columns` (SQL select expressions over `models`, with aliases) to each row of `rows` (which
 * have `id`), in their order, as if they had been selected with the rows.
 * @param {import('better-sqlite3').Database} db
 * @param {Array<Record<string, unknown>>} rows
 * @param {string} columns
 */
function addPageColumns(db, rows, columns) {
  if (!rows.length) return rows;
  const found = db
    .prepare(`SELECT models.id AS id, ${columns} FROM models WHERE models.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(rows.map((row) => row.id)));
  const byId = new Map(found.map((row) => [row.id, row]));
  for (const row of rows) {
    const more = byId.get(row.id);
    for (const key of Object.keys(more)) if (key !== 'id') row[key] = more[key];
  }
  return rows;
}

/** SQLite's plan for `SELECT <select> <from>`, a covering index read as the same index. */
const planOf = (db, select, from, params) =>
  db
    .prepare(`EXPLAIN QUERY PLAN SELECT ${select} ${from}`)
    .all(...params)
    .map((row) => row.detail.replace('USING COVERING INDEX', 'USING INDEX'))
    .join('\n');

/**
 * The rows of `SELECT <columns>, <laterColumns> <from>` (`from`: FROM models … ORDER BY … LIMIT …,
 * `columns` starting with models.id). When SQLite reads the page's ids with the same plan as the
 * page's columns, it walks the same rows in the same order and sorts them the same way (with a
 * LIMIT, SQLite keeps ties in the order it read them), so the ids are read alone, without carrying every column through
 * the sort, and the columns are then read for those ids. Otherwise the page is read with its
 * columns and the later ones added (addPageColumns).
 * @param {import('better-sqlite3').Database} db
 * @param {string} columns
 * @param {string} laterColumns
 * @param {string} from
 * @param {unknown[]} params
 */
function readPageNow(db, columns, laterColumns, from, params) {
  if (planOf(db, 'models.id', from, params) !== planOf(db, columns, from, params)) {
    return addPageColumns(db, db.prepare(`SELECT ${columns} ${from}`).all(...params), laterColumns);
  }
  const ids = db
    .prepare(`SELECT models.id ${from}`)
    .pluck()
    .all(...params);
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT ${columns}, ${laterColumns} FROM models WHERE models.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return ids.map((id) => byId.get(id));
}

/**
 * readPage in one read transaction: the page is read by more than one query, and another connection
 * (the scan worker, say) could remove a model between them; in a transaction every query sees the
 * same snapshot, as the single query did.
 * @param {import('better-sqlite3').Database} db
 * @param {string} columns
 * @param {string} laterColumns
 * @param {string} from
 * @param {unknown[]} params
 */
function readPage(db, columns, laterColumns, from, params) {
  return db.transaction(() => readPageNow(db, columns, laterColumns, from, params))();
}

module.exports = { addPageColumns, readPage };
