'use strict';

/**
 * In the background, with the setting on (src/core/thumbnail-files.js): pictures still in the
 * database become files, and files no row uses any more are deleted after 35 days.
 *
 * Pictures land in the database when a backup from before the files is restored, or when the
 * setting is turned on over an existing library without the command line tool
 * (thumbnail-files-cli.js). They are moved a little at a time on the main thread: about 50 ms of
 * work, then 200 ms for everything else, so the server keeps answering. The database file keeps its
 * size until it is compacted (thumbnail-files-cli.js compact, with the app stopped).
 *
 * A model folder's cover and the folder's model files are moved together. A cover still in the
 * database in front of lists already in files is put back in front of them as a data URL by
 * reapplyAllCovers (src/server/model-folders.js, after every thumbnail job): every list rewritten,
 * every grid copy dropped, and moved again by the next pass, for as long as the cover stays.
 *
 * The sweep: a file no row references is listed in photos/model/.orphans.json with the time it was
 * first seen unused, and deleted once it stays unused for 35 days, so a recent backup restored
 * meanwhile finds its pictures. It only runs right after a pass that found nothing left to move and
 * nothing failing, and deletes nothing when what it sees looks wrong (see sweep()). Deleting goes
 * in pieces of about 50 ms too, each checked against the database just before.
 */

const fs = require('fs');
const path = require('path');
const database = require('../core/database');
const thumbnailFiles = require('../core/thumbnail-files');
// Called through the module object (convert.convertBatch): the tests replace it.
const convert = require('./thumbnail-files-convert');

const START_DELAY_MS = 2 * 60 * 1000;
const EVERY_MS = 24 * 60 * 60 * 1000;
const BUDGET_MS = 50;
const PAUSE_MS = 200;
/** Rows looked at in one batch: the time budget is what stops a batch, this only bounds the query. */
const BATCH_ROWS = 1000;
/** Passes in one run: a library where something keeps saving pictures into the database never settles. */
const MAX_PASSES = 3;
const GRACE_MS = 35 * 24 * 60 * 60 * 1000;
/** More unused files than this share of all of them: a wrong database or folder, nothing is deleted. */
const MAX_ORPHAN_SHARE = 0.2;
/**
 * A file is only seen unused when a sweep runs: when the previous one is older than this (the app
 * stopped, the setting off, sweeps refused), the file may have been used and left again unseen
 * meanwhile, so every count starts over. The run is daily; 2 days leave room for one that starts
 * late (a long pass after a restore, a restart) without starting over for nothing.
 */
const MAX_GAP_MS = 2 * 24 * 60 * 60 * 1000;
/** Longer than this for one folder and its files: said in the log (the server waited that long). */
const SLOW_FOLDER_MS = 2000;
const ORPHANS_FILE = '.orphans.json';
const LOG = '[Thumbnail files]';

const escapeLike = (value) => value.replace(/[\\%_]/g, (c) => `\\${c}`);
const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

/** The ids of the model files directly in a model folder: the files reapplyCover puts the cover on (modelFiles there). */
function folderModelIds(db, folder) {
  return db
    .prepare("SELECT id, filePath FROM models WHERE filePath LIKE ? ESCAPE '\\' AND filePath NOT LIKE '%::%'")
    .all(`${escapeLike(folder)}${path.sep}%`)
    .filter((row) => path.dirname(row.filePath) === folder)
    .map((row) => row.id);
}

/**
 * A pass over the library: folders whose cover is still in the database (with their files), then models, then the other covers.
 * @typedef {{ table: string, id: number | null }} Row
 * @typedef {{ db: any, phase: 'folders' | 'models' | 'covers', afterId: number | null, stopAt: number | null, converted: number, stuck: Row[], failed: Row[], aborted: boolean, replaced: boolean, done: boolean }} Pass
 * @returns {Pass}
 */
function newPass(db) {
  return { db, phase: 'folders', afterId: null, stopAt: null, converted: 0, stuck: [], failed: [], aborted: false, replaced: false, done: false };
}

/** The next folder whose cover is still in the database, with its model files, in one transaction. */
function folderUnit(pass, { dir, now }) {
  const { db } = pass;
  const started = now();
  const folder = db
    .prepare(
      `SELECT rowid AS id, path FROM model_folders WHERE ${pass.afterId === null ? '1' : 'rowid > ?'} AND cover_thumbnail LIKE 'data:%' ORDER BY rowid LIMIT 1`
    )
    .get(...(pass.afterId === null ? [] : [pass.afterId]));
  if (!folder) return nextPhase(pass);
  /** @type {{ table: string, id: number, status: string }[]} */
  let outcomes = [];
  try {
    db.transaction(() => {
      for (const id of folderModelIds(db, folder.path)) {
        outcomes.push({ table: 'models', id, status: convert.convertRow(db, id, { dir, durable: true }) });
      }
      outcomes.push({ table: 'model_folders', id: folder.id, status: convert.convertRow(db, folder.id, { table: 'model_folders', dir, durable: true }) });
    })();
  } catch (error) {
    // Rolled back: the folder stays as it was; its files and cover are tried again by the next passes.
    reportFailed(pass, 'model_folders', folder.id, error);
    outcomes = [];
  }
  pass.afterId = folder.id;
  const took = now() - started;
  if (took > SLOW_FOLDER_MS) console.warn(`${LOG} one folder and its files took ${took} ms (model_folders ${folder.id})`);
  for (const outcome of outcomes) {
    if (outcome.status === 'converted') pass.converted++;
    else if (outcome.status === 'stuck') reportStuck(pass, outcome.table, outcome.id);
  }
}

/** One batch of `table` (convertBatch, src/server/thumbnail-files-convert.js) within what is left of the budget. */
function batchUnit(pass, table, { dir, now, budgetMs, limit }) {
  const { db } = pass;
  const { key } = convert.TABLES[/** @type {keyof typeof convert.TABLES} */ (table)];
  let rows = limit;
  if (pass.stopAt !== null) {
    // After a failure the batch was rolled back: the rows before the failing one are done again
    // first (without them they would fail with it in every pass), then it is skipped.
    rows = db
      .prepare(`SELECT count(*) FROM ${table} WHERE ${pass.afterId === null ? '1' : `${key} > ?`} AND ${key} < ?`)
      .pluck()
      .get(...(pass.afterId === null ? [] : [pass.afterId]), pass.stopAt);
    if (!rows) {
      pass.afterId = pass.stopAt;
      pass.stopAt = null;
      return;
    }
  }
  let result;
  try {
    result = convert.convertBatch(db, { table, afterId: pass.afterId, limit: rows, dir, durable: true, budgetMs, now });
  } catch (error) {
    const rowId = error && typeof error === 'object' ? error.rowId : undefined;
    if (typeof rowId !== 'number' || (pass.afterId !== null && rowId <= pass.afterId)) {
      // No row to skip past: going on could fail the same way for ever. The next run tries again.
      reportFailed(pass, table, null, error);
      pass.aborted = true;
      pass.done = true;
      return;
    }
    reportFailed(pass, table, rowId, error);
    pass.stopAt = rowId;
    return;
  }
  pass.afterId = result.afterId;
  pass.converted += result.converted;
  for (const id of result.stuck) reportStuck(pass, table, id);
  if (result.done && pass.stopAt === null) nextPhase(pass);
}

function nextPhase(pass) {
  pass.afterId = null;
  pass.stopAt = null;
  if (pass.phase === 'folders') pass.phase = 'models';
  else if (pass.phase === 'models') pass.phase = 'covers';
  else pass.done = true;
  if (pass.phase !== 'models' && !pass.done && !hasTable(pass.db, 'model_folders')) pass.done = true;
}

function reportStuck(pass, table, id) {
  pass.stuck.push({ table, id });
  console.warn(`${LOG} left in the database, its text does not compare back the same: ${table} ${id}`);
}

/** An error's text without the folders of the paths in it (file names stay: they say which picture). */
const withoutFolders = (error) => String(error && error.message ? error.message : error).replace(/'[^']*[\\/]([^'\\/]*)'/g, "'$1'");

function reportFailed(pass, table, id, error) {
  pass.failed.push({ table, id });
  console.error(`${LOG} could not move the pictures of ${table} ${id === null ? '(no row)' : id}:`, withoutFolders(error));
}

/**
 * Work on the pass for about budgetMs (at least one unit: a folder, or one batch, which always does
 * one row), and answer whether the pass is over. A replaced database (a restore) ends it.
 */
function step(pass, options) {
  const started = options.now();
  do {
    if (database.db !== pass.db || !pass.db.open) {
      pass.replaced = true;
      pass.done = true;
      break;
    }
    const left = Math.max(0, options.budgetMs - (options.now() - started));
    if (pass.phase === 'folders') {
      if (!hasTable(pass.db, 'model_folders')) nextPhase(pass);
      else folderUnit(pass, options);
    } else batchUnit(pass, pass.phase === 'models' ? 'models' : 'model_folders', { ...options, budgetMs: left });
  } while (!pass.done && options.now() - started < options.budgetMs);
  return pass.done;
}

/**
 * One run: passes until one finds nothing to move (at most MAX_PASSES; a restore starts over), then
 * the sweep when that pass was clean. Null when the setting is off.
 * @param {{ dir?: string, now?: () => number, budgetMs?: number, pauseMs?: number, limit?: number, sleep?: (ms: number) => Promise<void>, graceMs?: number }} [options]
 */
async function runOnce({ dir, now = Date.now, budgetMs = BUDGET_MS, pauseMs = PAUSE_MS, limit = BATCH_ROWS, sleep = pause, graceMs = GRACE_MS } = {}) {
  const on = () => !!database.db && database.db.open && thumbnailFiles.enabled();
  if (!on()) return null;
  const mine = generation;
  const go = () => generation === mine && on();
  const at = () => dir || thumbnailFiles.filesDir();
  /** @type {{ passes: object[], sweep: object | null }} */
  const summary = { passes: [], sweep: null };
  let counted = 0;
  /** @type {Pass | null} */
  let last = null;
  while (counted < MAX_PASSES) {
    const pass = newPass(database.db);
    while (!step(pass, { dir: at(), now, budgetMs, limit })) {
      await sleep(pauseMs);
      if (!go()) return summary;
    }
    const { converted, stuck, failed, aborted, replaced } = pass;
    summary.passes.push({ converted, stuck, failed, aborted, replaced });
    if (replaced) {
      console.log(`${LOG} the database was replaced: starting over`);
      if (!on()) return summary;
      continue;
    }
    counted++;
    last = pass;
    if (pass.converted) console.log(`${LOG} moved the pictures of ${pass.converted} rows into files; the database file keeps its size until compacted`);
    if (!pass.converted || pass.aborted) break;
    await sleep(pauseMs);
    if (!go()) return summary;
  }
  if (last && !last.converted && !last.failed.length && !last.aborted && database.db === last.db) {
    summary.sweep = await sweep(last.db, { now: now(), graceMs, dir: at(), clock: now, budgetMs, pauseMs, sleep });
  }
  return summary;
}

/**
 * Every part of every list and cover that holds a reference, as stored (`thumbfile:<name>`): what
 * is referenced is `has(PREFIX + name)`. The parts are not checked one by one: building the set
 * this way takes about half the time, and a part that is not a reference never matches a name.
 */
function referencedParts(db) {
  const parts = new Set();
  const add = (sql) => {
    for (const value of db.prepare(sql).pluck().iterate()) for (const part of value.split('::')) parts.add(part);
  };
  add(`SELECT thumbnail FROM models WHERE instr(thumbnail, '${thumbnailFiles.PREFIX}') > 0`);
  if (hasTable(db, 'model_folders')) add(`SELECT cover_thumbnail FROM model_folders WHERE instr(cover_thumbnail, '${thumbnailFiles.PREFIX}') > 0`);
  return parts;
}

/** Changes when anything was written to the database since (by this connection, or by another one). */
const writesOf = (db) => `${db.prepare('SELECT total_changes()').pluck().get()}/${db.pragma('data_version', { simple: true })}`;

/**
 * The list kept between sweeps: when the last one ran, and since when each unused file has been
 * seen unused (ms). A list that cannot be read starts over: nothing in it is old enough to go.
 * @returns {{ sweptAt: number | null, seen: Record<string, unknown> }}
 */
function readOrphans(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (list && typeof list === 'object' && list.seen && typeof list.seen === 'object' && !Array.isArray(list.seen)) {
      return { sweptAt: Number.isFinite(list.sweptAt) ? list.sweptAt : null, seen: list.seen };
    }
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return { sweptAt: null, seen: {} };
  }
  console.warn(`${LOG} ${ORPHANS_FILE} could not be read: the list of unused files starts over (nothing is deleted for 35 days)`);
  return { sweptAt: null, seen: {} };
}

function writeOrphans(file, sweptAt, seen) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ sweptAt, seen }));
  fs.renameSync(temporary, file);
}

/**
 * List the files no row references and delete those unused for longer than graceMs. Deletes nothing
 * when no row references any file, when more than maxShare of the files are unused (a wrong
 * database, a wrong folder), when the clock is behind the previous sweep, or when the database is
 * replaced meanwhile. Deleting goes in pieces of about budgetMs with a pause between them; each
 * piece reads the references again first, in the same synchronous stretch as its deletes. Only
 * names the app makes are looked at: temporary files (a write under way) and anything else are
 * never touched.
 * @param {any} db
 * @param {{ now?: number, graceMs?: number, dir?: string, maxShare?: number, clock?: () => number, budgetMs?: number, pauseMs?: number, sleep?: (ms: number) => Promise<void> }} [options]
 * @returns {Promise<{ files: number, orphans: number, deleted: number, refused: string | null }>}
 */
async function sweep(
  db,
  {
    now = Date.now(),
    graceMs = GRACE_MS,
    dir = thumbnailFiles.filesDir(),
    maxShare = MAX_ORPHAN_SHARE,
    clock = Date.now,
    budgetMs = BUDGET_MS,
    pauseMs = PAUSE_MS,
    sleep = pause
  } = {}
) {
  const current = () => database.db === db && db.open;
  const result = { files: 0, orphans: 0, deleted: 0, refused: /** @type {string | null} */ (null) };
  const refuse = (reason) => {
    result.refused = reason;
    console.warn(`${LOG} unused files not deleted: ${reason}`);
    return result;
  };
  let written = writesOf(db);
  let referenced = referencedParts(db);
  const used = (name) => referenced.has(thumbnailFiles.PREFIX + name);
  let subfolders;
  try {
    subfolders = (await fs.promises.readdir(dir)).filter((name) => /^[0-9a-f]{2}$/.test(name)).sort();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return result;
    throw error;
  }
  const unused = [];
  for (const sub of subfolders) {
    // One folder at a time, so the server answers in between.
    for (const name of await fs.promises.readdir(path.join(dir, sub))) {
      if (!name.startsWith(sub) || !thumbnailFiles.isRef(thumbnailFiles.PREFIX + name)) continue;
      result.files++;
      if (!used(name)) unused.push(name);
    }
  }
  result.orphans = unused.length;
  if (!current()) return refuse('the database was replaced during the sweep');
  if (!result.files) return result;
  if (!referenced.size) return refuse('no row references any picture file');
  if (unused.length > result.files * maxShare) {
    return refuse(`${unused.length} of ${result.files} files are unused, more than ${Math.round(maxShare * 100)}%`);
  }
  const listFile = path.join(dir, ORPHANS_FILE);
  const before = readOrphans(listFile);
  // A clock set back (a machine without a clock of its own, before it got the time) would make
  // every count look older when it is right again.
  if (before.sweptAt !== null && now < before.sweptAt) return refuse('the clock is behind the previous sweep');
  const recent = before.sweptAt !== null && now - before.sweptAt <= MAX_GAP_MS;
  /** @type {Record<string, number>} */
  const seen = {};
  const due = [];
  for (const name of unused) {
    const mark = before.seen[name];
    const valid = typeof mark === 'number' && Number.isFinite(mark);
    // A time ahead of the clock is kept as it is: never lowered, so never older than it was.
    const since = valid && (mark > now || recent) ? mark : now;
    if (now - since > graceMs) due.push(name);
    else seen[name] = since;
  }
  for (let next = 0; next < due.length;) {
    if (next) await sleep(pauseMs);
    if (!current()) return refuse('the database was replaced during the sweep');
    // Checked and deleted with no pause in between: a picture saved meanwhile writes its file and its
    // row in one synchronous stretch too, so it is either seen here or not written yet. The
    // references are read again only when something was written since they were read (reading
    // them takes longer than a piece on a large library).
    const started = clock();
    if (writesOf(db) !== written) {
      written = writesOf(db);
      referenced = referencedParts(db);
    }
    do {
      const name = due[next++];
      if (used(name)) continue;
      try {
        fs.unlinkSync(thumbnailFiles.fileOf(name, dir));
        result.deleted++;
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
      }
    } while (next < due.length && clock() - started < budgetMs);
  }
  writeOrphans(listFile, now, seen);
  if (result.deleted) console.log(`${LOG} deleted ${result.deleted} picture files no model has used for ${Math.round(graceMs / 864e5)} days`);
  return result;
}

/** Changed by stop(): a run started before it does not go on after its pause. */
let generation = 0;
/** @type {NodeJS.Timeout | null} */
let timer = null;

/** A pause the server's other work runs in; after stop() it never ends, so no step runs on a closed database. */
function pause(ms) {
  return new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** At startup (app.js): with the setting on, the first run 2 minutes after the start, then every day. */
function start() {
  stop();
  const on = !!database.db && thumbnailFiles.enabled();
  console.log(`${LOG} ${on ? 'on' : 'off'}`);
  if (!on) return;
  const mine = generation;
  const run = () => {
    timer = null;
    runOnce()
      .catch((error) => console.error(`${LOG}`, error && error.message ? error.message : error))
      .finally(() => {
        if (generation !== mine) return;
        timer = setTimeout(run, EVERY_MS);
        timer.unref?.();
      });
  };
  timer = setTimeout(run, START_DELAY_MS);
  timer.unref?.();
}

/** On shutdown (app.js), before the database closes: no step runs after this. */
function stop() {
  generation++;
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = { GRACE_MS, MAX_ORPHAN_SHARE, runOnce, start, stop, sweep };
