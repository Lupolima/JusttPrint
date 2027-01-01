'use strict';

// When a Generate Missing job says which files it drew, only the model folders of those files get
// their cover put back first; Regenerate All (and a job that lists nothing) still does every folder.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-job-covers-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
const database = require('../src/core/database');
const runtime = require('../src/server/runtime');
const mf = require('../src/server/model-folders');
const thumbnailWorker = require('../src/server/thumbnail-worker');
require('../src/server/ipc/thumbnails');

// The job is started the way the app does, with the worker stubbed: the server keeps the mode itself.
thumbnailWorker.ready = () => true;
thumbnailWorker.send = () => {};

const call = (channel, ...args) => runtime.ipcMain._handlers.get(channel)({}, ...args);
const COVER = 'data:image/png;base64,COVER';
const RENDER = 'data:image/png;base64,RENDER';

database.db = new Database(process.env.JUSTTPRINT_DB_PATH);
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT,
  has_thumb INTEGER GENERATED ALWAYS AS (thumbnail IS NOT NULL AND thumbnail <> '') VIRTUAL);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
mf.reapplyAllCovers(); // makes the model_folders table

// Three model folders with a cover, each with one model file that has only a render of its own.
const lib = path.join(tmp, 'lib');
const folders = ['A', 'B', 'C'].map((name) => {
  const folder = path.join(lib, name);
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, 'Model.stl');
  fs.writeFileSync(file, 'x');
  database.db.prepare('INSERT INTO models (filePath, fileName, thumbnail) VALUES (?, ?, ?)').run(file, 'Model.stl', RENDER);
  database.db.prepare('INSERT INTO model_folders (path, cover_thumbnail, created_at) VALUES (?, ?, ?)').run(folder, COVER, 'now');
  return { folder, file };
});
const [a, b, c] = folders;
const thumb = (f) => database.db.prepare('SELECT thumbnail FROM models WHERE filePath = ?').get(f.file).thumbnail;
const withCover = `${COVER}::${RENDER}`;
const reset = () => database.db.prepare('UPDATE models SET thumbnail = ?').run(RENDER);

/** Start a job of this mode, then report it finished the way the page's worker does. */
const finishJob = async (mode, report) => {
  await call('start-server-thumbnail-job', { mode });
  reset(); // a Regenerate All start empties every thumbnail: put the renders back for the check
  await call('report-server-thumbnail-complete', { mode, ...report });
};

(async () => {
  // The job drew A's file: A gets its cover back, B and C are not looked at.
  await finishJob('missing', { count: 1, filePaths: [a.file] });
  assert.strictEqual(thumb(a), withCover, "the drawn file's folder");
  assert.strictEqual(thumb(b), RENDER, 'a folder the job did not draw is not touched');
  assert.strictEqual(thumb(c), RENDER, 'a folder the job did not draw is not touched');

  // Two files of one folder, a file outside any model folder and an entry inside an archive: no failure, one pass per folder.
  reset();
  await finishJob('missing', {
    count: 3,
    filePaths: [b.file, path.join(b.folder, 'Other.stl'), path.join(lib, 'loose.stl'), `${b.folder}${path.sep}x.zip::in.stl`]
  });
  assert.strictEqual(thumb(b), withCover);
  assert.strictEqual(thumb(a), RENDER);
  assert.strictEqual(thumb(c), RENDER);

  // Regenerate All, a missing job without a list, and an empty list: every folder for the first two, none for the empty list.
  reset();
  await finishJob('all', { count: 3, filePaths: [a.file] });
  assert.deepStrictEqual([thumb(a), thumb(b), thumb(c)], [withCover, withCover, withCover], 'Regenerate All: every folder');
  reset();
  await finishJob('missing', { count: 3 }); // a worker that sends no list
  assert.deepStrictEqual([thumb(a), thumb(b), thumb(c)], [withCover, withCover, withCover], 'no list: every folder');
  reset();
  await finishJob('missing', { count: 0, filePaths: [] });
  assert.deepStrictEqual([thumb(a), thumb(b), thumb(c)], [RENDER, RENDER, RENDER], 'a job that drew nothing touches no folder');

  // The page's own mode is not trusted: a job the server started as Regenerate All does every folder
  // even if the report claims Generate Missing with a short list.
  await call('start-server-thumbnail-job', { mode: 'all' });
  reset();
  await call('report-server-thumbnail-complete', { mode: 'missing', count: 1, filePaths: [a.file] });
  assert.deepStrictEqual([thumb(a), thumb(b), thumb(c)], [withCover, withCover, withCover], "the server's own mode decides");

  // A picture saved outside a job (a file added while one ran, drawn by the page afterwards) is not
  // in any job's list: its folder's cover still goes first, and the other folders are not touched.
  reset();
  const added = path.join(c.folder, 'Added.stl');
  fs.writeFileSync(added, 'x');
  database.db.prepare('INSERT INTO models (filePath, fileName, thumbnail) VALUES (?, ?, ?)').run(added, 'Added.stl', null);
  await call('save-thumbnail', added, 'data:image/png;base64,NEWRENDER');
  assert.strictEqual(
    database.db.prepare('SELECT thumbnail FROM models WHERE filePath = ?').get(added).thumbnail,
    `${COVER}::data:image/png;base64,NEWRENDER`,
    'cover first on a file saved outside a job'
  );
  assert.strictEqual(thumb(a), RENDER, 'other folders are not touched');

  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('thumbnail-job-covers: ok');
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
