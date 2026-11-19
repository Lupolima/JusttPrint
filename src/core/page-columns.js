'use strict';

/**
 * A page of the library's list without working out the per-model columns (tag list, places) of
 * every model that matches. With ORDER BY … LIMIT, SQLite computes all of a row's columns before
 * it knows whether the row ends up on the page, so a page near the end of a large library paid for
 * the subqueries of every model before it. The page is read with the models' own columns (the same
 * query otherwise, so the same plan and order) and these columns are read for its rows only.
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

module.exports = { addPageColumns };
