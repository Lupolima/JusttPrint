'use strict';

// The server's thumbnail job never stays "running" for ever (src/server/thumbnail-job-watch.js):
// given up after a long time without progress or when Chromium goes away, with an error notice;
// a late report of a job given up does not end the next one; and a Generate Missing asked for
// after a scan while a job ran (or while the worker was away) runs once it can.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { mock } = require('node:test');
const Database = require('better-sqlite3');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-job-stuck-')));
process.env.JUSTTPRINT_DB_PATH = path.join(tmp, 'justtprint.db');
const database = require('../src/core/database');
const runtime = require('../src/server/runtime');
const notifications = require('../src/server/notifications');
const thumbnailWorker = require('../src/server/thumbnail-worker');
const { EventEmitter } = require('events');

// The worker, stubbed: what the server sends it, and whether it was restarted.
let connected = true;
const sent = [];
let restarts = 0;
thumbnailWorker.ready = () => connected;
thumbnailWorker.send = (channel, payload) => sent.push({ channel, payload });
thumbnailWorker.restart = () => {
  restarts++;
  connected = false;
};
if (!thumbnailWorker.workerEvents) thumbnailWorker.workerEvents = new EventEmitter();
const notices = [];
notifications.notify = (notice) => {
  notices.push(notice);
  return 1;
};

mock.timers.enable({ apis: ['setTimeout'] });
const thumbnails = require('../src/server/ipc/thumbnails');
const jobWatch = require('../src/server/thumbnail-job-watch');

database.db = new Database(process.env.JUSTTPRINT_DB_PATH);
database.db.exec(`CREATE TABLE models (id INTEGER PRIMARY KEY, filePath TEXT UNIQUE, fileName TEXT, thumbnail TEXT, has_thumb INTEGER DEFAULT 0);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);

const call = (channel, ...args) => runtime.ipcMain._handlers.get(channel)({}, ...args);
const status = async () => (await call('get-server-thumbnail-job-status')).status;
const runs = () => sent.filter((m) => m.channel === 'run-server-thumbnail-job');
const lastJobId = () => runs()[runs().length - 1].payload.jobId;
const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const MINUTE = 60 * 1000;

(async () => {
  assert.ok(jobWatch.STALL_MS >= 10 * MINUTE, 'a generous limit: a model can take minutes with software WebGL');

  // --- No complete ever comes: given up after the limit without progress ---
  await thumbnails.startServerThumbnailJobInternal('missing');
  assert.strictEqual(await status(), 'running');
  const first = lastJobId();
  assert.ok(first, 'the job id goes to the worker');
  mock.timers.tick(jobWatch.STALL_MS - MINUTE);
  await call('report-server-thumbnail-progress', { jobId: first, processed: 1, total: 9 });
  mock.timers.tick(jobWatch.STALL_MS - MINUTE);
  assert.strictEqual(await status(), 'running', 'progress keeps the job alive');
  mock.timers.tick(2 * MINUTE);
  assert.strictEqual(await status(), 'idle', 'no progress for the limit: given up');
  assert.strictEqual(notices.length, 1);
  assert.strictEqual(notices[0].level, 'error');
  assert.strictEqual(notices[0].minRole, 'editor');
  assert.strictEqual(notices[0].title, 'Thumbnails stopped with an error');
  assert.ok(
    sent.some((m) => m.channel === 'cancel-server-thumbnail-job'),
    'the worker is told to stop'
  );
  assert.strictEqual(restarts, 1, 'and Chromium is restarted (a stuck page ignores the next job)');

  // --- A late complete of the job given up does not end the next one ---
  connected = true;
  await thumbnails.startServerThumbnailJobInternal('missing');
  const second = lastJobId();
  assert.notStrictEqual(second, first);
  await call('report-server-thumbnail-complete', { jobId: first, mode: 'missing', count: 3, filePaths: [] });
  assert.strictEqual(await status(), 'running', "an earlier job's complete is ignored");
  await call('report-server-thumbnail-progress', { jobId: first, processed: 1, total: 3 });
  await call('report-server-thumbnail-error', { jobId: first, message: 'late' });
  assert.strictEqual(await status(), 'running', "an earlier job's error is ignored");
  assert.strictEqual(notices.length, 1);
  // Its own complete ends it.
  await call('report-server-thumbnail-complete', { jobId: second, mode: 'missing', count: 0, filePaths: [] });
  assert.strictEqual(await status(), 'idle');

  // --- Chromium goes away in the middle: idle at once, with the notice ---
  await thumbnails.startServerThumbnailJobInternal('missing');
  thumbnailWorker.workerEvents.emit('stopped');
  assert.strictEqual(await status(), 'idle', 'Chromium stopped: the job is given up');
  assert.strictEqual(notices.length, 2);
  assert.strictEqual(notices[1].level, 'error');
  // And no timer is left behind to give up a later job early.
  await thumbnails.startServerThumbnailJobInternal('missing');
  mock.timers.tick(jobWatch.STALL_MS - MINUTE);
  assert.strictEqual(await status(), 'running');
  await call('report-server-thumbnail-complete', { jobId: lastJobId(), mode: 'missing', count: 0, filePaths: [] });

  // --- A scan finds new models while a job runs: Generate Missing again when it ends ---
  const logged = [];
  const log = console.log;
  console.log = (...args) => logged.push(args.join(' '));
  try {
    await thumbnails.startServerThumbnailJobInternal('missing');
    const running = lastJobId();
    const before = runs().length;
    thumbnails.requestMissingThumbnails('[STL Home]');
    thumbnails.requestMissingThumbnails('[Watch]');
    assert.strictEqual(runs().length, before, 'not started while one runs');
    assert.strictEqual(logged.filter((line) => /when the running thumbnail job ends/.test(line)).length, 1, 'the refusal is logged once');
    await call('report-server-thumbnail-complete', { jobId: running, mode: 'missing', count: 0, filePaths: [] });
    assert.strictEqual(runs().length, before + 1, 'a new Generate Missing when the job ends');
    assert.strictEqual(runs()[runs().length - 1].payload.mode, 'missing');
    assert.strictEqual(await status(), 'running');
    // That one ends: nothing more was asked, nothing more runs.
    await call('report-server-thumbnail-complete', { jobId: lastJobId(), mode: 'missing', count: 0, filePaths: [] });
    assert.strictEqual(runs().length, before + 1);

    // A job that fails also runs the one asked for meanwhile.
    await thumbnails.startServerThumbnailJobInternal('missing');
    thumbnails.requestMissingThumbnails('[Upload]');
    await call('report-server-thumbnail-error', { jobId: lastJobId(), message: 'broken' });
    assert.strictEqual(runs().length, before + 3);
    await call('report-server-thumbnail-complete', { jobId: lastJobId(), mode: 'missing', count: 0, filePaths: [] });

    // The worker away (Chromium restarting): it runs when the worker connects again.
    connected = false;
    thumbnails.requestMissingThumbnails('[STL Home]');
    assert.strictEqual(runs().length, before + 3);
    connected = true;
    thumbnailWorker.workerEvents.emit('connected');
    await nextTick();
    assert.strictEqual(runs().length, before + 4, 'started once the worker is back');
    await call('report-server-thumbnail-complete', { jobId: lastJobId(), mode: 'missing', count: 0, filePaths: [] });

    // Idle and connected: started at once.
    thumbnails.requestMissingThumbnails('[STL Home]');
    assert.strictEqual(runs().length, before + 5);
    await call('report-server-thumbnail-complete', { jobId: lastJobId(), mode: 'missing', count: 0, filePaths: [] });
  } finally {
    console.log = log;
  }

  mock.timers.reset();
  database.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('thumbnail-job-stuck: ok');
  process.exit(0);
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
