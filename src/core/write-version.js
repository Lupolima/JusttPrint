'use strict';

/**
 * Reads that can be answered again until the library database is written to. The version is the
 * connection's own count of changed rows (total_changes(), which also counts rows changed by
 * triggers) and SQLite's data_version, which changes when another connection commits: any write
 * anywhere in the database gives a new version, so an answer is never older than the data.
 */

/** @type {Map<string, { db: object, version: string, value: unknown }>} */
const answers = new Map();

/**
 * The database's current version (see above), or null inside a transaction: what is read there may
 * still be rolled back, and total_changes() does not go back down when it is.
 */
function writeVersion(db) {
  if (db.inTransaction) return null;
  return `${db.prepare('SELECT total_changes()').pluck().get()}:${db.pragma('data_version', { simple: true })}`;
}

/**
 * `read()`'s answer, kept under `key` for the same database connection until it is written to. The
 * answer is shared between callers: read it, do not change it.
 * @template T
 * @param {object} db the better-sqlite3 connection `read` uses
 * @param {string} key
 * @param {() => T} read
 * @returns {T}
 */
function sameUntilWrite(db, key, read) {
  const version = writeVersion(db);
  if (version === null) return read();
  const kept = answers.get(key);
  if (kept && kept.db === db && kept.version === version) return /** @type {T} */ (kept.value);
  const value = read();
  answers.set(key, { db, version, value });
  return value;
}

module.exports = { sameUntilWrite, writeVersion };
