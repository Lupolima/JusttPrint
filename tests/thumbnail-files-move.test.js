#!/usr/bin/env node
'use strict';

// The app's background job (src/server/thumbnail-files-job.js): with the setting on, pictures still in
// the database (a restored backup, a save that went around the files) become files a little at a
// time, a folder together with its cover; files no row uses any more are deleted after 35 days.

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-thumbnail-files-move-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
const database = require('../src/core/database');
const files = require('../src/core/thumbnail-files');
const { readThumbnailColumn } = require('../src/core/thumbnails');
const convert = require('../src/server/thumbnail-files-convert');
const grid = require('../src/server/grid-thumbnails');
const mf = require('../src/server/model-folders');
const job = require('../src/server/thumbnail-files-job');

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

const DAY = 24 * 60 * 60 * 1000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A made-up PNG: its bytes depend on n, so each n is a different file. */
const picture = (n, size = 0) =>
  `data:image/png;base64,${Buffer.concat([PNG_SIGNATURE, Buffer.from(`picture ${n}`), Buffer.alloc(size, n % 251)]).toString('base64')}`;
const GRID_COPY = 'data:image/webp;base64,UklGRgAAAABXRUJQ';
const dbPath = process.env.JUSTTPRINT_DB_PATH;
const picturesDir = path.join(tmp, 'photos', 'model');

/** A new library database in place of the current one (the columns the job and the folders use). */
function newLibrary(file = dbPath) {
  if (database.db && database.db.open) database.db.close();
  for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(file + suffix, { force: true });
  fs.rmSync(path.join(tmp, 'lib'), { recursive: true, force: true });
  fs.rmSync(picturesDir, { recursive: true, force: true });
  database.db = new Database(file);
  database.db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE models (id INTEGER PRIMARY KEY AUTOINCREMENT, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT);
  `);
  grid._internal.table();
  setting('1');
  return database.db;
}
const setting = (value) => database.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('thumbnailFiles', ?)").run(value);
let modelCount = 0;
/** A model file with these thumbnails stored as they are, and a grid copy. */
function addModel(thumbnail, folder = path.join(tmp, 'lib')) {
  const filePath = path.join(folder, `model-${++modelCount}.stl`);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(filePath, 'solid x');
  const { lastInsertRowid } = database.db
    .prepare('INSERT INTO models (filePath, fileName, thumbnail) VALUES (?, ?, ?)')
    .run(filePath, path.basename(filePath), thumbnail);
  database.db
    .prepare('INSERT INTO grid_thumbnails (model_id, data_url, source_chars, made_at) VALUES (?, ?, ?, ?)')
    .run(lastInsertRowid, GRID_COPY, thumbnail.length, 'then');
  return { id: Number(lastInsertRowid), filePath };
}
/** A model folder whose cover (stored as it is) is the first picture of each of its files. */
function addFolder(name, cover, lists) {
  fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
  const folder = mf.makeFolder(path.join(tmp, 'lib'), name);
  const models = lists.map((list) => addModel([cover, ...list].join('::'), folder));
  database.db.prepare("UPDATE model_folders SET cover = 'cover.png', cover_thumbnail = ? WHERE path = ?").run(cover, folder);
  return { folder, models };
}
const raw = (id) => database.db.prepare('SELECT thumbnail FROM models WHERE id = ?').get(id).thumbnail;
const allModels = () => database.db.prepare('SELECT id, thumbnail FROM models ORDER BY id').all();
const allCovers = () => database.db.prepare('SELECT path, cover_thumbnail FROM model_folders ORDER BY rowid').all();
const gridCount = () => database.db.prepare('SELECT count(*) AS n FROM grid_thumbnails').get().n;
const changes = () => database.db.prepare('SELECT total_changes() AS n').get().n;
/** The picture files on disk (names). */
function pictureFiles() {
  if (!fs.existsSync(picturesDir)) return [];
  return fs
    .readdirSync(picturesDir)
    .filter((sub) => /^[0-9a-f]{2}$/.test(sub))
    .flatMap((sub) => fs.readdirSync(path.join(picturesDir, sub)))
    .sort();
}
const listFile = () => path.join(picturesDir, '.orphans.json');
/** The unused files listed by the sweeps ({name: since}), and when the last sweep ran. */
const orphansList = () => JSON.parse(fs.readFileSync(listFile(), 'utf8')).seen;
const sweptAt = () => JSON.parse(fs.readFileSync(listFile(), 'utf8')).sweptAt;
/** The list as a sweep on `sweptDay` left it. */
const writeList = (seen, sweptDay = null) => fs.writeFileSync(listFile(), JSON.stringify({ sweptAt: sweptDay === null ? null : sweptDay * DAY, seen }));
const noPause = async () => {};

/** Console output of these kinds during fn. */
async function capture(kinds, fn) {
  const seen = [];
  const saved = kinds.map((kind) => [kind, console[kind]]);
  for (const kind of kinds) console[kind] = (...args) => seen.push(`${kind}: ${args.join(' ')}`);
  try {
    return { value: await fn(), seen };
  } finally {
    for (const [kind, fn] of saved) console[kind] = fn;
  }
}

test('with the setting off nothing runs: start says off, no picture is moved, no file is deleted', async () => {
  newLibrary();
  const { id } = addModel(picture(1));
  const orphan = files.toFile(picture(2)).slice(files.PREFIX.length);
  writeList({ [orphan]: 0 }, 99);
  setting('0');
  const { value, seen } = await capture(['log', 'warn', 'error'], async () => {
    job.start();
    job.stop();
    return job.runOnce({ sleep: noPause, now: () => 100 * DAY });
  });
  assert.strictEqual(value, null);
  assert.deepStrictEqual(seen, ['log: [Thumbnail files] off']);
  assert.strictEqual(raw(id), picture(1));
  assert.deepStrictEqual(pictureFiles(), [orphan]);
  assert.deepStrictEqual(orphansList(), { [orphan]: 0 });

  // On: it says so, and starts 2 minutes after the server.
  setting('1');
  const delays = [];
  const setTimeoutBefore = global.setTimeout;
  global.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return setTimeoutBefore(fn, ms, ...rest);
  };
  let started;
  try {
    started = await capture(['log'], async () => job.start());
  } finally {
    global.setTimeout = setTimeoutBefore;
    job.stop();
  }
  assert.deepStrictEqual(started.seen, ['log: [Thumbnail files] on']);
  assert.deepStrictEqual(delays, [2 * 60 * 1000]);
});

test('pictures left in the database become files a little at a time: at most 50 ms of work, then 200 ms of pause', async () => {
  newLibrary();
  // A folder first: its step goes on with the models in what is left of the 50 ms.
  addFolder('Budget', picture(900), [[]]);
  const models = [];
  for (let n = 0; n < 40; n++) models.push(addModel(picture(n, n === 7 ? 1000 : 0)));
  // A made-up clock: each picture costs 10 ms (the big one 120 ms) when it is read.
  let clock = 0;
  const createHash = crypto.createHash;
  /** @type {number[][]} */
  const steps = [[]];
  const pauses = [];
  crypto.createHash = (...args) => {
    const hash = createHash(...args);
    const update = hash.update.bind(hash);
    hash.update = (data, ...rest) => {
      const cost = Buffer.isBuffer(data) && data.length > 1000 ? 120 : 10;
      clock += cost;
      steps[steps.length - 1].push(cost);
      return update(data, ...rest);
    };
    return hash;
  };
  let summary;
  try {
    ({ value: summary } = await capture(['log'], () =>
      job.runOnce({
        now: () => clock,
        sleep: async (ms) => {
          pauses.push(ms);
          steps.push([]);
        }
      })
    ));
  } finally {
    crypto.createHash = createHash;
  }
  const work = steps.filter((step) => step.length);
  for (const step of work) {
    const sum = step.reduce((a, b) => a + b, 0);
    // Checked after each row: a step stops at the first row that reaches 50 ms (one long row may pass it).
    assert.ok(sum - step[step.length - 1] < 50, `a step went on after 50 ms: ${JSON.stringify(step)}`);
    assert.ok(sum <= 50 || step[step.length - 1] === 120, `a step did ${JSON.stringify(step)}`);
  }
  assert.ok(work.length >= 9, `${work.length} steps`);
  assert.ok(pauses.length >= work.length - 1 && pauses.every((ms) => ms === 200), JSON.stringify(pauses));
  assert.strictEqual(summary.passes[0].converted, 42);
  assert.strictEqual(summary.passes[summary.passes.length - 1].converted, 0);
  for (const { thumbnail } of allModels()) assert.ok(files.isRef(thumbnail), thumbnail.slice(0, 30));
  assert.strictEqual(gridCount(), 41, 'every grid copy kept');
  assert.strictEqual(readThumbnailColumn(models[7].filePath), picture(7, 1000));
});

test('a folder and its cover become files together: putting the covers first again writes nothing meanwhile', async () => {
  newLibrary();
  const folders = [];
  for (let f = 0; f < 6; f++) {
    folders.push(addFolder(`Folder ${f}`, picture(100 + f), [[picture(200 + f), picture(300 + f)], [picture(400 + f), picture(500 + f)], [picture(600 + f)]]));
  }
  for (let n = 0; n < 10; n++) addModel(picture(700 + n));
  // The covers are put first after every thumbnail job: here after every step of the job.
  let written = 0;
  let calls = 0;
  const { value: summary } = await capture(['log'], () =>
    job.runOnce({
      budgetMs: 0,
      sleep: async () => {
        const before = allModels();
        mf.reapplyAllCovers();
        written += allModels().filter((row, i) => row.thumbnail !== before[i].thumbnail).length;
        calls++;
      }
    })
  );
  assert.ok(calls > 10, `${calls} steps`);
  assert.strictEqual(written, 0, 'no list was written back while the job ran');
  assert.strictEqual(gridCount(), 6 * 3 + 10, 'no grid copy lost');
  assert.strictEqual(summary.passes[0].converted, 6 * 3 + 6 + 10);
  for (const { folder, models } of folders) {
    const cover = database.db.prepare('SELECT cover_thumbnail FROM model_folders WHERE path = ?').get(folder).cover_thumbnail;
    assert.ok(files.isRef(cover), 'the cover is a file');
    for (const { id } of models) {
      assert.ok(raw(id).startsWith(`${cover}::`) || raw(id) === cover, 'the cover first');
      assert.ok(raw(id).split('::').every(files.isRef), 'all files');
    }
  }
  const before = changes();
  mf.reapplyAllCovers();
  assert.strictEqual(changes(), before, 'nothing to put first afterwards either');
});

test('a row that cannot be stored back the same is reported once a pass and left; the job ends', async () => {
  newLibrary();
  const ids = [];
  for (let n = 0; n < 8; n++) ids.push(addModel(picture(n)).id);
  // As with text that is not valid UTF-8: the compare-and-set never matches.
  database.db.prepare("UPDATE models SET thumbnail = CAST(CAST(? AS BLOB) || x'3a3aff3364' AS TEXT) WHERE id = ?").run(picture(3), ids[3]);
  const { value: summary, seen } = await capture(['log', 'warn', 'error'], () => job.runOnce({ sleep: noPause }));
  assert.deepStrictEqual(
    summary.passes.map((pass) => [pass.converted, pass.stuck, pass.failed]),
    [
      [7, [{ table: 'models', id: ids[3] }], []],
      [0, [{ table: 'models', id: ids[3] }], []]
    ]
  );
  assert.ok(
    seen.some((line) => line.startsWith('warn:') && line.includes(`models ${ids[3]}`)),
    seen.join('\n')
  );
  assert.ok(summary.sweep, 'a row left as it is points at no file: the sweep still runs');
  assert.ok(!files.isRef(raw(ids[3])));
});

test('a row whose pictures cannot be written is skipped and logged, the rows before it still move; no sweep then', async () => {
  newLibrary();
  const ids = [];
  for (let n = 0; n < 10; n++) ids.push(addModel(picture(n)).id);
  // A folder where the file of model 5's picture would go: it cannot be written.
  const blocked = files.fileOf(files.refOf(picture(4)).slice(files.PREFIX.length), picturesDir);
  fs.mkdirSync(path.join(blocked, 'x'), { recursive: true });
  const { value: summary, seen } = await capture(['log', 'warn', 'error'], () => job.runOnce({ sleep: noPause }));
  assert.deepStrictEqual(
    summary.passes.map((pass) => [pass.converted, pass.failed]),
    [
      [9, [{ table: 'models', id: ids[4] }]],
      [0, [{ table: 'models', id: ids[4] }]]
    ]
  );
  assert.ok(
    seen.some((line) => line.startsWith('error:') && line.includes(`models ${ids[4]}`)),
    seen.join('\n')
  );
  assert.strictEqual(summary.sweep, null, 'a pass that failed: no sweep');
  assert.deepStrictEqual(
    allModels().map(({ thumbnail }) => files.isRef(thumbnail)),
    ids.map((_, i) => i !== 4)
  );
});

test('a folder whose pictures cannot be written is left as it was, logged, and stops the sweep', async () => {
  newLibrary();
  const { models } = addFolder('Blocked', picture(1), [[picture(3)], [picture(2)]]);
  const { id } = database.db.prepare('SELECT rowid AS id FROM model_folders').get();
  // A folder where the file of the second file's own picture would go: it cannot be written.
  fs.mkdirSync(path.join(files.fileOf(files.refOf(picture(2)).slice(files.PREFIX.length), picturesDir), 'x'), { recursive: true });
  let firstPause = true;
  const { value: summary, seen } = await capture(['log', 'warn', 'error'], () =>
    job.runOnce({
      budgetMs: 0,
      sleep: async () => {
        // Right after the folder: all of it as it was, the file that could be moved too.
        if (firstPause) assert.strictEqual(raw(models[0].id), `${picture(1)}::${picture(3)}`);
        firstPause = false;
      }
    })
  );
  assert.ok(!firstPause);
  assert.deepStrictEqual(summary.passes[0].failed[0], { table: 'model_folders', id });
  assert.ok(!seen.some((line) => line.includes(picturesDir)), 'no folder paths in the log');
  assert.ok(
    seen.some((line) => line.startsWith('error:') && line.includes(`model_folders ${id}`)),
    seen.join('\n')
  );
  assert.strictEqual(summary.sweep, null);
});

test('stop() ends a run at its next pause: no step after it', async () => {
  newLibrary();
  for (let n = 0; n < 10; n++) addModel(picture(n));
  let pauses = 0;
  const summary = await job.runOnce({
    budgetMs: 0,
    sleep: async () => {
      pauses++;
      job.stop();
    }
  });
  assert.strictEqual(pauses, 1);
  assert.deepStrictEqual(summary.passes, []);
  assert.ok(allModels().filter(({ thumbnail }) => files.isRef(thumbnail)).length <= 1);

  // Stopped in the pause between two passes: no second pass, no sweep.
  pauses = 0;
  const { value: between } = await capture(['log'], () =>
    job.runOnce({
      budgetMs: 60_000,
      sleep: async () => {
        pauses++;
        job.stop();
      }
    })
  );
  assert.strictEqual(pauses, 1);
  assert.deepStrictEqual([between.passes.length, between.sweep], [1, null]);
});

test('start: off schedules nothing; on, the first run 2 minutes after and then every 24 hours; stop cancels', async () => {
  newLibrary();
  const { id } = addModel(picture(1));
  const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout };
  /** @type {{ fn: Function, ms: number, handle: any }[]} */
  const scheduled = [];
  const cleared = [];
  global.setTimeout = /** @type {any} */ (
    (fn, ms, ...rest) => {
      if (ms < 60_000) return real.setTimeout(fn, ms, ...rest);
      const handle = real.setTimeout(() => {}, 0);
      scheduled.push({ fn, ms, handle });
      return handle;
    }
  );
  global.clearTimeout = /** @type {any} */ (
    (handle) => {
      cleared.push(handle);
      return real.clearTimeout(handle);
    }
  );
  try {
    setting('0');
    await capture(['log'], async () => job.start());
    assert.deepStrictEqual(scheduled, [], 'off: no timer');
    setting('1');
    await capture(['log'], async () => job.start());
    assert.deepStrictEqual(
      scheduled.map((timer) => timer.ms),
      [2 * 60 * 1000]
    );
    await capture(['log', 'warn'], async () => {
      scheduled[0].fn();
      for (let i = 0; i < 250 && scheduled.length < 2; i++) await new Promise((resolve) => real.setTimeout(resolve, 20));
    });
    assert.ok(files.isRef(raw(id)), 'the first run moved the picture');
    assert.deepStrictEqual(
      scheduled.map((timer) => timer.ms),
      [2 * 60 * 1000, 24 * 60 * 60 * 1000]
    );
    job.stop();
    assert.ok(cleared.includes(scheduled[1].handle), 'stop cancels the next run');
  } finally {
    Object.assign(global, real);
    job.stop();
  }
});

test('a cover that comes into the database after the folders were done is moved in the same pass', async () => {
  newLibrary();
  addModel(picture(1));
  let added = false;
  const { value: summary } = await capture(['log'], () =>
    job.runOnce({
      budgetMs: 0,
      sleep: async () => {
        if (added) return;
        added = true;
        addFolder('Late', picture(2), [[]]);
      }
    })
  );
  assert.ok(files.isRef(allCovers()[0].cover_thumbnail));
  assert.strictEqual(summary.passes[0].converted, 3, 'its file in the models, its cover with the covers');
});

test('the job never loops: an error with no row, or rows that keep coming, end it until the next day', async () => {
  newLibrary();
  for (let n = 0; n < 5; n++) addModel(picture(n));
  const convertBatch = convert.convertBatch;
  let calls = 0;
  try {
    convert.convertBatch = () => {
      calls++;
      throw new Error('disk I/O error');
    };
    const failing = await capture(['log', 'warn', 'error'], () => job.runOnce({ sleep: noPause }));
    assert.ok(calls <= 3, `${calls} calls`);
    assert.ok(failing.value.passes.every((pass) => pass.aborted));
    assert.strictEqual(failing.value.sweep, null);

    calls = 0;
    convert.convertBatch = (db, { afterId }) => {
      calls++;
      return { afterId: (afterId || 0) + 1, rows: 1, converted: 1, stuck: [], chars: 1, done: true };
    };
    const endless = await capture(['log', 'warn', 'error'], () => job.runOnce({ sleep: noPause }));
    assert.ok(calls < 20, `${calls} calls`);
    assert.strictEqual(endless.value.sweep, null, 'never settled: no sweep');

    // A failure on a row already behind: going back to it would never end.
    calls = 0;
    convert.convertBatch = (db, { afterId }) => {
      calls++;
      if (afterId === null) return { afterId: 3, rows: 3, converted: 0, stuck: [], chars: 1, done: false };
      throw Object.assign(new Error('disk I/O error'), { rowId: 2 });
    };
    const backwards = await capture(['log', 'warn', 'error'], () => job.runOnce({ sleep: noPause }));
    assert.ok(calls < 20, `${calls} calls`);
    assert.ok(backwards.value.passes.every((pass) => pass.aborted));
  } finally {
    convert.convertBatch = convertBatch;
  }
});

test('a restored backup with the pictures inside reads right away; the job moves them to the same files and sweeps only after', async () => {
  newLibrary();
  const { models } = addFolder('Restored', picture(1), [[picture(2), picture(3)], [picture(4)]]);
  const loose = addModel(`${picture(5)}::3d.png`);
  const before = { models: allModels(), covers: allCovers() };
  // The backup, with the pictures inside, as it was before the pictures became files.
  const backup = path.join(tmp, 'backup.db');
  fs.rmSync(backup, { force: true });
  database.db.exec(`VACUUM INTO '${backup}'`);
  await capture(['log', 'warn'], () => job.runOnce({ sleep: noPause }));
  const made = pictureFiles();
  assert.strictEqual(made.length, 5);
  assert.ok(allModels().every(({ thumbnail }) => thumbnail.split('::').every((part) => files.isRef(part) || part === '3d.png')));

  // More pictures come in the database; the backup is restored in the middle of the pass that moves
  // them, as ipc/backup.js does it: close, put the file in place, open.
  for (let n = 0; n < 30; n++) addModel(picture(1000 + n));
  let restored = false;
  const { value: summary, seen } = await capture(['log', 'warn'], () =>
    job.runOnce({
      budgetMs: 0,
      sleep: async () => {
        if (restored || pictureFiles().length === made.length) return;
        restored = true;
        database.db.close();
        fs.copyFileSync(backup, `${dbPath}.restore-upload`);
        fs.renameSync(`${dbPath}.restore-upload`, dbPath);
        database.db = new Database(dbPath);
        // Read right away, with the pictures inside.
        assert.strictEqual(readThumbnailColumn(models[0].filePath), before.models[0].thumbnail);
        assert.strictEqual(readThumbnailColumn(loose.filePath), `${picture(5)}::3d.png`);
      }
    })
  );
  assert.ok(restored);
  assert.ok(
    seen.some((line) => line.includes('replaced')),
    seen.join('\n')
  );
  const after = allModels();
  assert.strictEqual(after.length, before.models.length);
  for (const [i, row] of after.entries()) {
    assert.ok(row.thumbnail.split('::').every((part) => files.isRef(part) || part === '3d.png'));
    assert.strictEqual(files.expand(row.thumbnail), before.models[i].thumbnail);
  }
  for (const [i, row] of allCovers().entries()) {
    assert.ok(files.isRef(row.cover_thumbnail));
    assert.strictEqual(files.expand(row.cover_thumbnail), before.covers[i].cover_thumbnail);
  }
  assert.strictEqual(gridCount(), 3, 'the grid copies of the backup kept');
  // The same files again, and the one written for the replaced library before the restore.
  const now = pictureFiles();
  assert.strictEqual(now.length, made.length + 1);
  for (const name of made) assert.ok(now.includes(name));
  // Swept only once the restored library had nothing left: the one file it does not use is listed.
  assert.ok(summary.passes.some((pass) => pass.converted > 0));
  assert.strictEqual(summary.passes[summary.passes.length - 1].converted, 0);
  assert.deepStrictEqual([summary.sweep.files, summary.sweep.orphans, summary.sweep.deleted, summary.sweep.refused], [6, 1, 0, null]);
  assert.deepStrictEqual(
    Object.keys(orphansList()),
    now.filter((name) => !made.includes(name))
  );
});

/** A library of `used` pictures in models, and `unused` more files no row uses. */
function sweepLibrary(used, unused) {
  newLibrary();
  const models = [];
  for (let n = 0; n < used; n++) models.push(addModel(files.toFile(picture(n))));
  const orphans = [];
  for (let n = 0; n < unused; n++) orphans.push(files.toFile(picture(9000 + n)).slice(files.PREFIX.length));
  return { models, orphans };
}
const sweepAt = (day, options = {}) => capture(['log', 'warn'], () => job.sweep(database.db, { now: day * DAY, sleep: noPause, ...options }));
/** A sweep every day from `from` to `to`, as the daily run does; the last one's result. */
async function daily(from, to) {
  let result;
  for (let day = from; day <= to; day++) result = (await sweepAt(day)).value;
  return result;
}

test('a file no row uses is deleted after 35 days, not before; one used again leaves the list', async () => {
  const { models, orphans } = sweepLibrary(10, 2);
  const [kept, gone] = orphans;
  // A file only a folder cover uses is used.
  fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
  const covered = mf.makeFolder(path.join(tmp, 'lib'), 'Cover only');
  const coverRef = files.toFile(picture(8000));
  database.db.prepare("UPDATE model_folders SET cover = 'c.png', cover_thumbnail = ? WHERE path = ?").run(coverRef, covered);
  let result = (await sweepAt(0)).value;
  assert.deepStrictEqual([result.files, result.orphans, result.deleted, result.refused], [13, 2, 0, null]);
  assert.deepStrictEqual(orphansList(), { [kept]: 0, [gone]: 0 });
  assert.strictEqual(sweptAt(), 0);
  await daily(1, 9);

  // Day 10: a model uses `kept` again; it leaves the list. Day 11: not any more; it starts again.
  const own = raw(models[0].id);
  database.db.prepare('UPDATE models SET thumbnail = ? WHERE id = ?').run(`${own}::${files.PREFIX}${kept}`, models[0].id);
  await sweepAt(10);
  assert.deepStrictEqual(orphansList(), { [gone]: 0 });
  database.db.prepare('UPDATE models SET thumbnail = ? WHERE id = ?').run(own, models[0].id);
  await sweepAt(11);
  assert.deepStrictEqual(orphansList(), { [gone]: 0, [kept]: 11 * DAY });

  result = await daily(12, 35);
  assert.strictEqual(result.deleted, 0);
  assert.ok(pictureFiles().includes(gone), 'still there on day 35');
  result = (await sweepAt(36)).value;
  assert.strictEqual(result.deleted, 1);
  assert.ok(!pictureFiles().includes(gone), 'deleted on day 36');
  assert.ok(pictureFiles().includes(kept), 'listed on day 11: not yet');
  assert.deepStrictEqual(orphansList(), { [kept]: 11 * DAY });
  assert.strictEqual(pictureFiles().length, 12);
  assert.ok(pictureFiles().includes(coverRef.slice(files.PREFIX.length)), 'the cover file stays');
  for (const { filePath } of models) assert.ok(readThumbnailColumn(filePath), 'every model keeps its picture');
});

test('the counts start over after a gap between sweeps; a clock set back deletes nothing', async () => {
  // No sweep for 40 days (the app stopped, the setting off, sweeps refused): the file may have been
  // used and left meanwhile. Its count starts over.
  let { orphans } = sweepLibrary(10, 1);
  writeList({ [orphans[0]]: 0 }, 0);
  let result = (await sweepAt(40)).value;
  assert.strictEqual(result.deleted, 0);
  assert.deepStrictEqual(orphansList(), { [orphans[0]]: 40 * DAY });
  result = await daily(41, 75);
  assert.strictEqual(result.deleted, 0);
  assert.strictEqual((await sweepAt(76)).value.deleted, 1, '35 days after the count started over');

  // The clock jumps a year ahead for one sweep: nothing deleted.
  ({ orphans } = sweepLibrary(10, 1));
  writeList({ [orphans[0]]: 0 }, 1);
  assert.strictEqual((await sweepAt(400)).value.deleted, 0);
  // 2 days between sweeps is still recent, 3 is not.
  ({ orphans } = sweepLibrary(10, 2));
  writeList({ [orphans[0]]: 0 }, 98);
  assert.strictEqual((await sweepAt(100)).value.deleted, 1);
  writeList({ [orphans[1]]: 0 }, 97);
  assert.strictEqual((await sweepAt(100)).value.deleted, 0);

  // The clock set back (no clock of its own, before it got the time): refused, the list untouched.
  ({ orphans } = sweepLibrary(10, 1));
  writeList({ [orphans[0]]: 100 * DAY }, 100);
  const before = fs.readFileSync(listFile(), 'utf8');
  const { value, seen } = await sweepAt(30);
  assert.deepStrictEqual([value.deleted, typeof value.refused], [0, 'string']);
  assert.ok(
    seen.some((line) => line.startsWith('warn:')),
    'said'
  );
  assert.strictEqual(fs.readFileSync(listFile(), 'utf8'), before);
  assert.strictEqual((await sweepAt(101)).value.deleted, 0, 'right again a day later: 1 day, not 70');

  // A time ahead of the clock is kept as it is: never lowered.
  ({ orphans } = sweepLibrary(10, 1));
  writeList({ [orphans[0]]: 150 * DAY }, 99);
  result = await daily(100, 185);
  assert.strictEqual(result.deleted, 0);
  assert.deepStrictEqual(orphansList(), { [orphans[0]]: 150 * DAY });
  assert.strictEqual((await sweepAt(186)).value.deleted, 1);
});

test('many files are deleted in pieces of 50 ms, each checked against the database just before', async () => {
  const { models, orphans } = sweepLibrary(40, 10);
  writeList(Object.fromEntries(orphans.map((name) => [name, 0])), 99);
  // A made-up clock: each delete costs 20 ms.
  let clock = 0;
  const unlinkSync = fs.unlinkSync;
  /** @type {number[]} */
  const pieces = [0];
  fs.unlinkSync = (...args) => {
    clock += 20;
    pieces[pieces.length - 1]++;
    return unlinkSync(...args);
  };
  const pauses = [];
  // The last one deleted (subfolders go in order): used again before its piece.
  const late = [...orphans].sort().pop();
  // Used again by another connection to the same database (it is seen through data_version).
  const other = [...orphans].sort()[8];
  let result;
  try {
    ({ value: result } = await capture(['log', 'warn'], () =>
      job.sweep(database.db, {
        now: 100 * DAY,
        clock: () => clock,
        sleep: async (ms) => {
          pauses.push(ms);
          pieces.push(0);
          // Used again during a pause: the next piece sees it.
          if (pauses.length === 1)
            database.db.prepare('UPDATE models SET thumbnail = ? WHERE id = ?').run(`${raw(models[0].id)}::${files.PREFIX}${late}`, models[0].id);
          if (pauses.length === 2) {
            const connection = new Database(dbPath);
            connection.prepare('UPDATE models SET thumbnail = ? WHERE id = ?').run(`${raw(models[1].id)}::${files.PREFIX}${other}`, models[1].id);
            connection.close();
          }
        }
      })
    ));
  } finally {
    fs.unlinkSync = unlinkSync;
  }
  assert.deepStrictEqual(pieces.slice(0, 3), [3, 3, 2]);
  assert.ok(
    pieces.slice(3).every((n) => n === 0),
    JSON.stringify(pieces)
  );
  assert.ok(
    pauses.every((ms) => ms === 200),
    JSON.stringify(pauses)
  );
  assert.strictEqual(result.deleted, 8);
  assert.deepStrictEqual(orphans.filter((name) => pictureFiles().includes(name)).sort(), [other, late].sort());
});

test('the sweep deletes nothing when it cannot trust what it sees', async () => {
  // A broken list starts over: nothing is old enough to go.
  let { orphans } = sweepLibrary(10, 1);
  fs.writeFileSync(listFile(), '{"broken');
  let { value: result, seen } = await sweepAt(100);
  assert.strictEqual(result.deleted, 0);
  assert.deepStrictEqual(orphansList(), { [orphans[0]]: 100 * DAY });
  assert.ok(
    seen.some((line) => line.startsWith('warn:')),
    'said'
  );
  writeList({ [orphans[0]]: 'yesterday' }, 199);
  result = (await sweepAt(200)).value;
  assert.strictEqual(result.deleted, 0, 'a time that is not a number is not old');

  // More than 20% of the files unused (a wrong database, a wrong folder): nothing deleted, nothing listed.
  ({ orphans } = sweepLibrary(79, 21));
  writeList(Object.fromEntries(orphans.map((name) => [name, 0])), 99);
  const untouched = fs.readFileSync(listFile(), 'utf8');
  ({ value: result, seen } = await sweepAt(100));
  assert.deepStrictEqual([result.deleted, result.orphans, typeof result.refused], [0, 21, 'string']);
  assert.ok(
    seen.some((line) => line.startsWith('warn:')),
    'said'
  );
  assert.strictEqual(pictureFiles().length, 100);
  assert.strictEqual(fs.readFileSync(listFile(), 'utf8'), untouched, 'the list untouched');
  // Exactly 20% still sweeps.
  ({ orphans } = sweepLibrary(8, 2));
  writeList(Object.fromEntries(orphans.map((name) => [name, 0])), 99);
  assert.strictEqual((await sweepAt(100)).value.deleted, 2);

  // No row references any file (an empty or wrong database): nothing deleted.
  ({ orphans } = sweepLibrary(0, 1));
  writeList({ [orphans[0]]: 0 }, 99);
  result = (await sweepAt(100, { maxShare: 1 })).value;
  assert.strictEqual(result.deleted, 0);
  assert.strictEqual(typeof result.refused, 'string');

  // Used again between the listing and the delete, by a model or only by a folder cover: kept.
  const readdir = fs.promises.readdir;
  for (const by of ['model', 'cover']) {
    const library = sweepLibrary(10, 1);
    orphans = library.orphans;
    fs.mkdirSync(path.join(tmp, 'lib'), { recursive: true });
    const folder = mf.makeFolder(path.join(tmp, 'lib'), 'Used again');
    writeList({ [orphans[0]]: 0 }, 99);
    let reads = 0;
    fs.promises.readdir = async (...args) => {
      const listed = await readdir(...args);
      if (++reads === 2) {
        if (by === 'model') database.db.prepare('UPDATE models SET thumbnail = ? WHERE id = ?').run(`${files.PREFIX}${orphans[0]}`, library.models[0].id);
        else database.db.prepare("UPDATE model_folders SET cover = 'c.png', cover_thumbnail = ? WHERE path = ?").run(`${files.PREFIX}${orphans[0]}`, folder);
      }
      return listed;
    };
    try {
      result = (await sweepAt(100)).value;
    } finally {
      fs.promises.readdir = readdir;
    }
    assert.strictEqual(result.deleted, 0, by);
    assert.ok(pictureFiles().includes(orphans[0]), by);
  }

  // The database replaced during the listing (a restore): it stops, the list untouched.
  ({ orphans } = sweepLibrary(10, 1));
  writeList({ [orphans[0]]: 99 * DAY }, 99);
  const list = fs.readFileSync(listFile(), 'utf8');
  const swept = database.db;
  fs.promises.readdir = async (...args) => {
    const listed = await readdir(...args);
    if (database.db === swept) database.db = new Database(':memory:');
    return listed;
  };
  try {
    result = (await capture(['log', 'warn'], () => job.sweep(swept, { now: 100 * DAY }))).value;
  } finally {
    fs.promises.readdir = readdir;
    database.db.close();
    database.db = swept;
  }
  assert.deepStrictEqual([result.deleted, typeof result.refused], [0, 'string']);
  assert.ok(pictureFiles().includes(orphans[0]));
  assert.strictEqual(fs.readFileSync(listFile(), 'utf8'), list);

  // Replaced in a pause between two pieces of deletes: the next piece is not deleted.
  ({ orphans } = sweepLibrary(40, 10));
  writeList(Object.fromEntries(orphans.map((name) => [name, 0])), 99);
  const before = database.db;
  try {
    result = (
      await capture(['log', 'warn'], () =>
        job.sweep(before, {
          now: 100 * DAY,
          budgetMs: 0,
          sleep: async () => {
            if (database.db === before) database.db = new Database(':memory:');
          }
        })
      )
    ).value;
  } finally {
    if (database.db !== before) database.db.close();
    database.db = before;
  }
  assert.deepStrictEqual([result.deleted, typeof result.refused], [1, 'string']);
  assert.strictEqual(orphans.filter((name) => pictureFiles().includes(name)).length, 9);

  // A temporary file (a write under way, or left by a crash) is never touched, nor counted.
  sweepLibrary(10, 0);
  const sub = path.join(picturesDir, 'ab');
  fs.mkdirSync(sub, { recursive: true });
  const temporary = path.join(sub, `.${'ab'.padEnd(64, '0')}.png.123-abcd.tmp`);
  fs.writeFileSync(temporary, 'half');
  fs.utimesSync(temporary, new Date(0), new Date(0));
  const other = path.join(sub, 'ab-notes.txt');
  fs.writeFileSync(other, 'not a picture');
  // A name the app makes, in the wrong subfolder: not one of its files.
  const misplaced = `${'cd'.padEnd(64, '0')}.png`;
  fs.writeFileSync(path.join(sub, misplaced), 'x');
  writeList({ [path.basename(temporary)]: 0, 'ab-notes.txt': 0, [misplaced]: 0 }, 99);
  result = (await sweepAt(100)).value;
  assert.deepStrictEqual([result.files, result.orphans, result.deleted], [10, 0, 0]);
  assert.ok(fs.existsSync(temporary));
  assert.ok(fs.existsSync(other), 'only names the app makes are looked at');
  assert.ok(fs.existsSync(path.join(sub, misplaced)), 'only in their own subfolder');
});

(async () => {
  try {
    for (const [name, fn] of tests) {
      try {
        await fn();
        console.log(`ok ${name}`);
      } catch (err) {
        console.error(`FAIL ${name}:`, err.stack || err.message);
        process.exitCode = 1;
      }
    }
  } finally {
    job.stop();
    if (database.db && database.db.open) database.db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
