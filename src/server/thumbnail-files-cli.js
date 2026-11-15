#!/usr/bin/env node
'use strict';

/**
 * Command line tool for model pictures kept as files (src/core/thumbnail-files.js): moves the
 * pictures already in a database into files, compacts it, proves that nothing was lost, and moves
 * them back. It opens the database itself (better-sqlite3) and loads nothing of the app: no
 * database setup, no runtime (which takes over SIGINT/SIGTERM, so Ctrl+C would wait for the end).
 *
 *   extract --db <database> --photos <folder> [--limit N] [--pause-every-mb 50] [--pause-ms 50]
 *       Reads the database only and writes the picture files that are missing. Fine on a backup
 *       copy while the app runs, days before the move: the move then only finds the files.
 *   move    --db <copy> --photos <folder> [--batch 200] [--pause-every-mb 50] [--pause-ms 50]
 *       Pictures in models.thumbnail and model_folders.cover_thumbnail become references (one
 *       transaction a batch, grid copies kept). Only on a copy, with the app stopped. A row whose
 *       text cannot be stored back the same (bytes that are not valid UTF-8) is left as it is and
 *       reported: the command then fails.
 *   compact --db <copy> --out <new>
 *       VACUUM INTO <new>.partial, flushed, renamed to <new>: the space of the pictures comes back.
 *   verify  [--before <original>] --after <new> --photos <folder> [--allow <table>[:<key>]]...
 *       The proof (see verify below). Without --before: only the files and the integrity check.
 *   inline  --db <copy> --photos <folder> [--batch 200] [--pause-every-mb 50] [--pause-ms 50]
 *       The way back: references become data URLs again.
 *
 * --pause-ms after every --pause-every-mb of pictures read (extract, move, inline): a breath for the
 * disk under a long read (a USB drive); --pause-ms 0 turns it off.
 *
 * extract, compact and verify only read. Reading a database in WAL mode leaves an empty -wal and a
 * -shm next to it (SQLite makes them for any reader and does not remove them when the reader cannot
 * write the database); the tool never removes them, because an app may have opened the database
 * meanwhile and they are then its own. Remove them only with nothing else using the database, before
 * move or compact, which refuse a database with them. A -journal next to the database (a move or
 * inline stopped in the middle) is refused by the reading commands: running move or inline again
 * rolls it back first.
 *
 * Each command prints one JSON line (counts and times; no names, paths or titles of models). Exit
 * code 0 only when it succeeded (verify: when everything matches), 1 otherwise, 2 for a wrong
 * command line.
 */

const crypto = require('crypto');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const convert = require('./thumbnail-files-convert');
const thumbnailFiles = require('../core/thumbnail-files');

class UsageError extends Error {}

const COMMANDS = {
  extract: { required: ['db', 'photos'], optional: ['limit', 'pause-every-mb', 'pause-ms'], run: extract },
  move: { required: ['db', 'photos'], optional: ['batch', 'pause-every-mb', 'pause-ms'], run: (o) => rewrite(o, convert.convertBatch, syncDisk) },
  compact: { required: ['db', 'out'], optional: [], run: compact },
  verify: { required: ['after', 'photos'], optional: ['before', 'allow'], run: verify },
  inline: { required: ['db', 'photos'], optional: ['batch', 'pause-every-mb', 'pause-ms'], run: (o) => rewrite(o, convert.inlineBatch) }
};

const USAGE = `usage: thumbnail-files-cli.js <command> [options]
  extract --db <database> --photos <folder> [--limit N] [--pause-every-mb 50] [--pause-ms 50]
  move    --db <copy> --photos <folder> [--batch 200] [--pause-every-mb 50] [--pause-ms 50]
  compact --db <copy> --out <new>
  verify  [--before <original>] --after <new> --photos <folder> [--allow <table>[:<key>]]...
  inline  --db <copy> --photos <folder> [--batch 200] [--pause-every-mb 50] [--pause-ms 50]`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const spec = COMMANDS[/** @type {keyof typeof COMMANDS} */ (command)];
  if (!spec) throw new UsageError(command ? `unknown command ${command}` : 'no command');
  /** @type {Record<string, any>} */
  const options = { allow: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i].replace(/^--/, '');
    if (!rest[i].startsWith('--') || ![...spec.required, ...spec.optional].includes(name)) throw new UsageError(`unknown option ${rest[i]}`);
    if (i + 1 >= rest.length) throw new UsageError(`${rest[i]} needs a value`);
    if (name === 'allow') options.allow.push(rest[i + 1]);
    else options[name] = rest[i + 1];
  }
  for (const name of spec.required) if (options[name] === undefined) throw new UsageError(`--${name} is required`);
  return { command, spec, options };
}

function count(value, name, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a whole number`);
  return n;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * --pause-ms after every --pause-every-mb read: called with the characters read since the last call.
 * @param {Record<string, any>} options
 * @param {(ms: number) => void} [wait]
 */
function brakeFrom(options, wait = sleep) {
  const pauseMs = count(options['pause-ms'], 'pause-ms', 50);
  const every = count(options['pause-every-mb'], 'pause-every-mb', 50) * 1024 * 1024;
  let read = 0;
  return (/** @type {number} */ chars) => {
    if (!pauseMs) return;
    // --pause-every-mb 0: one pause each call (each row of extract, each batch of move and inline).
    if (!every) return wait(pauseMs);
    read += chars;
    // One pause for each full --pause-every-mb: a 120 MB row waits as long as 120 MB of small ones.
    const pauses = Math.floor(read / every);
    read -= pauses * every;
    if (pauses) wait(pauses * pauseMs);
  };
}

/** Files written without an fsync each (durable: false) reach the disk here, before the tool says it is done. */
function syncDisk() {
  const result = spawnSync('sync');
  if (result.error || result.status !== 0) throw new Error('sync failed');
}

function fsyncPath(file) {
  const fd = fs.openSync(file, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Picture files in the folder (the 256 subfolders; temporary files left out). */
function countFiles(dir) {
  let total = 0;
  for (const sub of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!/^[0-9a-f]{2}$/.test(sub)) continue;
    total += fs.readdirSync(path.join(dir, sub)).filter((name) => !name.startsWith('.')).length;
  }
  return total;
}

/** The tables with pictures this database has. */
const pictureTables = (db) =>
  Object.keys(convert.TABLES).filter((name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

/**
 * A read-only connection. It never removes anything: on a database in WAL mode SQLite leaves an
 * empty -wal and a -shm after it, and an app that opened the database meanwhile would lose what it
 * writes if they were removed under it (see the usage text above). A -journal means a move or inline
 * stopped in the middle: the rollback needs to write, so it is left to running that command again.
 */
function openReadOnly(file) {
  if (fs.existsSync(`${file}-journal`))
    throw new Error(`refused: ${path.basename(file)}-journal is next to the database (a move or inline stopped in the middle: run it again first)`);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  return { db, close: () => db.close() };
}

/** A -wal or -shm next to the file: an app has it open, or did not close it. */
function refuseSideFiles(file) {
  for (const ext of ['-wal', '-shm'])
    if (fs.existsSync(file + ext)) throw new Error(`refused: ${path.basename(file)}${ext} is next to the database (is the app running?)`);
}

/** The references and the data URLs left in the picture columns. */
function countParts(db) {
  let references = 0;
  let kept = 0;
  for (const table of pictureTables(db)) {
    for (const value of db.prepare(`SELECT ${convert.TABLES[table].column} FROM ${table}`).pluck().iterate()) {
      if (typeof value !== 'string') continue;
      for (const part of value.split('::')) {
        if (thumbnailFiles.isRef(part)) references++;
        else if (part.startsWith('data:')) kept++;
      }
    }
  }
  return { references, kept };
}

function extract(options) {
  const { db: file, photos, limit } = options;
  const max = count(limit, 'limit', Infinity);
  const brake = brakeFrom(options);
  const dir = path.resolve(photos);
  const before = countFiles(dir);
  const { db, close } = openReadOnly(path.resolve(file));
  let rows = 0;
  let pictures = 0;
  let kept = 0;
  try {
    for (const table of pictureTables(db)) {
      const { key, column } = convert.TABLES[table];
      // Nothing else runs on this connection, so the rows can be read one by one.
      for (const value of db.prepare(`SELECT ${column} FROM ${table} ORDER BY ${key}`).pluck().iterate()) {
        if (rows >= max) break;
        rows++;
        if (typeof value !== 'string') continue;
        brake(value.length);
        if (!value.includes('data:')) continue;
        for (const part of value.split('::')) {
          if (!part.startsWith('data:')) continue;
          if (thumbnailFiles.isRef(thumbnailFiles.toFile(part, { dir, durable: false }))) pictures++;
          else kept++;
        }
      }
    }
  } finally {
    close();
  }
  syncDisk();
  return { rows, pictures, kept, files: countFiles(dir) - before };
}

/**
 * move and inline: the same checks, then every picture table in batches. beforeCommit (move: sync)
 * puts each batch's files on disk before the batch's rows point at them.
 */
function rewrite(options, runBatch, beforeCommit) {
  const { db: given, photos, batch } = options;
  const file = path.resolve(given);
  const limit = count(batch, 'batch', 200) || 1;
  const brake = brakeFrom(options);
  const dir = path.resolve(photos);
  if (path.basename(file) === 'justtprint.db') throw new Error("refused: this is the app's own database; work on a copy");
  if (!fs.existsSync(file)) throw new Error('refused: the database does not exist');
  refuseSideFiles(file);
  const filesBefore = countFiles(dir);
  // timeout 0: a lock held by another process is a refusal, not a wait.
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  const totals = { rows: 0, converted: 0 };
  /** @type {number[]} */
  const stuck = [];
  try {
    try {
      db.exec('BEGIN EXCLUSIVE');
      db.exec('COMMIT');
    } catch (error) {
      throw new Error(`refused: another process has the database open (${error.message})`, { cause: error });
    }
    // Held from the first write to the end: no other connection can come in between the batches.
    db.pragma('locking_mode = EXCLUSIVE');
    // A rollback journal from here on: a stop in the middle leaves a -journal that SQLite rolls back
    // when the file is opened again, so running the command again ends the same.
    if (String(db.pragma('journal_mode = DELETE', { simple: true })).toLowerCase() !== 'delete') throw new Error('refused: the database cannot leave WAL mode');
    // On, it would overwrite every freed page with zeros: the whole size of the pictures written again.
    db.pragma('secure_delete = OFF');
    for (const table of pictureTables(db)) {
      /** @type {number | null} */
      let afterId = null;
      for (;;) {
        const result = runBatch(db, { table, afterId, limit, dir, durable: false, beforeCommit });
        totals.rows += result.rows;
        totals.converted += result.converted;
        stuck.push(...result.stuck);
        afterId = result.afterId;
        if (result.done) break;
        brake(result.chars);
      }
    }
    Object.assign(totals, countParts(db));
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  syncDisk();
  const report = { ...totals, files: countFiles(dir) - filesBefore };
  if (!stuck.length) return report;
  // Left as they were, so the copy is not the whole library moved: the command fails.
  return { ...report, ok: false, error: `${stuck.length} row(s) could not be stored back the same and were left as they were`, stuck: stuck.slice(0, 100) };
}

function compact({ db: given, out: target }) {
  const file = path.resolve(given);
  const out = path.resolve(target);
  refuseSideFiles(file);
  if (fs.existsSync(out)) throw new Error('refused: the output file exists');
  // Only this command writes <out>.partial; one left by a stop in the middle is not a database.
  const partial = `${out}.partial`;
  fs.rmSync(partial, { force: true });
  const { db, close } = openReadOnly(file);
  try {
    db.prepare('VACUUM INTO ?').run(partial);
  } finally {
    close();
  }
  fsyncPath(partial);
  fs.renameSync(partial, out);
  try {
    fsyncPath(path.dirname(out));
  } catch (_) {
    /* not possible on every system */
  }
  return { bytesBefore: fs.statSync(file).size, bytes: fs.statSync(out).size };
}

const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

/** Same value, as better-sqlite3 gives them in raw mode with safe integers. */
const same = (a, b) => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b);

/** Tables to compare row by row: [name, ORDER BY]. Virtual tables are left out (their shadow tables are compared). */
function tablesToCompare(db) {
  return db
    .prepare(
      "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') AND name NOT IN ('sqlite_schema', 'sqlite_temp_schema') ORDER BY name"
    )
    .all()
    .map(({ name, wr }) => [name, wr ? '' : 'ORDER BY rowid']);
}

/** The single primary key column of a table, or rowid. */
function keyOf(db, table) {
  const keys = db.prepare(`SELECT name FROM pragma_table_info(?) WHERE pk > 0`).pluck().all(table);
  return keys.length === 1 ? keys[0] : 'rowid';
}

/**
 * Both tables row by row in the same order: every column the same, except the picture column,
 * whose expanded text must equal the original. The first difference (row number, id when the key is
 * a number, column; never a value) is answered.
 * @param {any} before
 * @param {any} after
 * @param {string} table
 * @param {string} order
 * @param {{ picture?: string, where?: string, args?: any[], dir: string }} options
 */
function compareRows(before, after, table, order, { picture, where = '', args = [], dir }) {
  const sql = `SELECT * FROM ${quote(table)} ${where} ${order}`;
  const left = before.prepare(sql).raw(true).safeIntegers(true);
  const right = after.prepare(sql).raw(true).safeIntegers(true);
  const columns = left.columns().map((c) => c.name);
  if (JSON.stringify(columns) !== JSON.stringify(right.columns().map((c) => c.name))) return { rows: 0, difference: { check: 'columns', table } };
  const at = columns.indexOf(picture);
  const key = keyOf(before, table);
  const keyAt = columns.indexOf(key);
  const a = left.iterate(...args);
  const b = right.iterate(...args);
  let rows = 0;
  try {
    for (;;) {
      const x = a.next();
      const y = b.next();
      if (x.done && y.done) return { rows };
      rows++;
      const id = !x.done && keyAt >= 0 && typeof x.value[keyAt] === 'bigint' ? Number(x.value[keyAt]) : undefined;
      const differ = (column) => ({ difference: { check: 'rows', table, row: rows, ...(id === undefined ? {} : { id }), column }, rows });
      if (x.done || y.done) return differ(x.done ? 'added' : 'missing');
      for (let i = 0; i < columns.length; i++) {
        const ok = i === at ? thumbnailFiles.expand(y.value[i], { dir }) === x.value[i] : same(x.value[i], y.value[i]);
        if (!ok) return differ(columns[i]);
      }
    }
  } finally {
    a.return?.();
    b.return?.();
  }
}

/** --allow <table> (left out) or <table>:<key> (that row left out); what changed in each is reported. */
function parseAllow(list, before) {
  return list.map((item) => {
    const [table, ...rest] = item.split(':');
    return { item, table, key: rest.length ? rest.join(':') : null, column: rest.length ? keyOf(before, table) : null };
  });
}

/**
 * Every referenced file is there and its bytes hash to its name; answered as counts. A file that
 * cannot be read for another reason than missing stops the proof (thrown).
 */
function checkFiles(db, dir) {
  const names = new Set();
  for (const table of pictureTables(db)) {
    for (const value of db.prepare(`SELECT ${convert.TABLES[table].column} FROM ${table}`).pluck().iterate()) {
      for (const name of thumbnailFiles.namesIn(value)) names.add(name);
    }
  }
  let bad = 0;
  let missing = 0;
  for (const name of names) {
    let bytes;
    try {
      bytes = fs.readFileSync(thumbnailFiles.fileOf(name, dir));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      missing++;
      continue;
    }
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== name.slice(0, 64)) bad++;
  }
  return { files: names.size, bad, missing };
}

/**
 * The proof that the new database is the old one with its pictures in files:
 * (0) the same schema (every object's type, name, table and SQL) and user_version;
 * (1) every other table: the same rows in the same order, all columns (except the --allow list);
 * (2) models and model_folders: row by row, every other column the same and the expanded pictures
 *     equal to the original text;
 * (3) every referenced file there, its bytes hashing to its name;
 * (4) PRAGMA integrity_check ok.
 * Without --before only (3) and (4).
 */
function verify({ before: beforeFile, after: afterFile, photos, allow }) {
  const dir = path.resolve(photos);
  /** @type {any[]} */
  const differences = [];
  /** @type {Record<string, any>} */
  const report = {};
  const after = openReadOnly(path.resolve(afterFile));
  const before = beforeFile ? openReadOnly(path.resolve(beforeFile)) : null;
  try {
    if (before) {
      const schema = (db) => db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all();
      const [left, right] = [schema(before.db), schema(after.db)];
      const firstDifferent = [...left, ...right].find((object) => {
        const other = (left.includes(object) ? right : left).find((o) => o.type === object.type && o.name === object.name);
        return !other || other.tbl_name !== object.tbl_name || other.sql !== object.sql;
      });
      if (firstDifferent) differences.push({ check: 'schema', name: firstDifferent.name });
      const version = (db) => db.pragma('user_version', { simple: true });
      if (version(before.db) !== version(after.db)) differences.push({ check: 'user_version' });

      const allowed = parseAllow(allow, before.db);
      report.allowed = [];
      for (const rule of allowed) {
        if (rule.table in convert.TABLES) {
          (report.warnings ||= []).push(`--allow ${rule.item} is not used: ${rule.table} is always compared row by row`);
        }
      }
      report.rows = 0;
      const names = new Set(tablesToCompare(after.db).map(([name]) => name));
      for (const [table, order] of tablesToCompare(before.db)) {
        if (!names.has(table)) continue; // reported by the schema check
        const picture = convert.TABLES[/** @type {keyof typeof convert.TABLES} */ (table)]?.column;
        const rule = picture ? undefined : allowed.find((a) => a.table === table);
        if (rule && !rule.key) {
          const rowsIn = (db) =>
            db
              .prepare(`SELECT COUNT(*) FROM ${quote(table)}`)
              .pluck()
              .get();
          report.allowed.push({ allow: rule.item, rowsBefore: rowsIn(before.db), rowsAfter: rowsIn(after.db) });
          continue;
        }
        const where = rule ? { where: `WHERE ${quote(rule.column)} IS NOT ?`, args: [rule.key] } : {};
        const result = compareRows(before.db, after.db, table, order, { picture, dir, ...where });
        report.rows += result.rows;
        if (result.difference) differences.push(result.difference);
        if (rule) {
          const changed = compareRows(before.db, after.db, table, order, { dir, where: `WHERE ${quote(rule.column)} IS ?`, args: [rule.key] });
          report.allowed.push({ allow: rule.item, changed: !!changed.difference });
        }
      }
    }
    Object.assign(report, countParts(after.db));
    report.files = checkFiles(after.db, dir);
    if (report.files.bad || report.files.missing) differences.push({ check: 'files', ...report.files });
    const integrity = after.db.pragma('integrity_check', { simple: true });
    if (integrity !== 'ok') differences.push({ check: 'integrity' });
  } finally {
    after.close();
    before?.close();
  }
  return { ok: differences.length === 0, differences, ...report };
}

/** Runs one command; answers the exit code. */
function main(argv = process.argv.slice(2)) {
  const started = Date.now();
  /** @type {string | undefined} */
  let command = argv[0];
  try {
    const parsed = parseArgs(argv);
    command = parsed.command;
    /** @type {Record<string, any>} */
    const report = parsed.spec.run(/** @type {any} */ (parsed.options));
    console.log(JSON.stringify({ command, ok: true, ...report, ms: Date.now() - started }));
    return report.ok === false ? 1 : 0;
  } catch (error) {
    if (error instanceof UsageError) console.error(`${error.message}\n${USAGE}`);
    const rowId = error && typeof error === 'object' && error.rowId !== undefined ? { rowId: error.rowId } : {};
    console.log(JSON.stringify({ command, ok: false, error: error.message, ...rowId, ms: Date.now() - started }));
    return error instanceof UsageError ? 2 : 1;
  }
}

if (require.main === module) process.exitCode = main();

module.exports = { brakeFrom, main };
