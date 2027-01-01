'use strict';

// A new Chromium for the thumbnail worker when it holds too much memory (src/server/chromium-recycle.js,
// ipc/thumbnails.js): its memory read from /proc for the whole process tree; past the limit a running
// job stops after its model, Chromium starts again and a Generate Missing goes on when it is back;
// a job that ends with Chromium past the limit restarts it too. Under the limit nothing changes.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const recycle = require('../src/server/chromium-recycle');

let finished = false;
const keepAlive = setTimeout(() => {
  console.error('FAIL the test did not finish in 30 s');
  process.exit(1);
}, 30000);
process.on('exit', (code) => {
  if (!finished && code === 0) {
    console.error('FAIL the test ended before it finished');
    process.exitCode = 1;
  }
});

/** A /proc with these processes: [pid, parent, command, Pss kB]. */
function fakeProc(processes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jp-proc-'));
  for (const [pid, parent, command, pss] of processes) {
    fs.mkdirSync(path.join(dir, String(pid)));
    fs.writeFileSync(path.join(dir, String(pid), 'stat'), `${pid} (${command}) S ${parent} ${pid} ${pid} 0 -1 4194560`);
    fs.writeFileSync(path.join(dir, String(pid), 'smaps_rollup'), `00400000-ffff [rollup]\nRss:  ${pss * 2} kB\nPss:  ${pss} kB\n`);
  }
  fs.mkdirSync(path.join(dir, 'self'));
  return dir;
}

async function main() {
  // --- Memory of a process tree ---
  const proc = fakeProc([
    [1, 0, 'node', 900000],
    [10, 1, 'chromium', 100 * 1024],
    [11, 10, 'chromium (renderer) x', 300 * 1024],
    [12, 10, 'chromium', 50 * 1024],
    [13, 11, 'odd ) name', 10 * 1024],
    [20, 1, 'other', 999 * 1024]
  ]);
  assert.strictEqual(recycle.processTreeMb(10, proc), 460, 'Chromium and its descendants only');
  assert.strictEqual(recycle.processTreeMb(12, proc), 50);
  assert.strictEqual(recycle.processTreeMb(99, proc), null, 'not running');
  assert.strictEqual(recycle.processTreeMb(null, proc), null);
  assert.strictEqual(recycle.processTreeMb(10, path.join(proc, 'missing')), null, 'no /proc');
  fs.rmSync(proc, { recursive: true, force: true });

  // --- The rules, alone ---
  const silence = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  let mb = 800;
  const calls = [];
  let drew = true;
  const worker = {
    memoryMb: () => mb,
    drewSome: () => drew,
    stopJob: () => calls.push('stop'),
    restart: () => calls.push('restart'),
    resume: () => calls.push('resume'),
    limitMb: 1000
  };
  recycle.onProgress(worker, 1);
  assert.deepStrictEqual(calls, [], 'under the limit');
  mb = 1200;
  recycle.onProgress(worker, 1);
  assert.deepStrictEqual(calls, [], 'not looked at again within CHECK_MS');
  recycle.state.checkedAt = 0;
  drew = false;
  recycle.onProgress(worker, 1);
  assert.deepStrictEqual(calls, [], 'nothing drawn yet (a model that fails): on to the next model');
  drew = true;
  recycle.state.checkedAt = 0;
  recycle.onProgress(worker, 1);
  assert.deepStrictEqual(calls, ['stop']);
  recycle.state.checkedAt = 0;
  recycle.onProgress(worker, 1);
  assert.deepStrictEqual(calls, ['stop'], 'asked once a job');
  assert.strictEqual(recycle.onJobEnd(worker, 1), true);
  assert.deepStrictEqual(calls, ['stop', 'resume', 'restart'], 'the rest of the job goes on in a new Chromium');
  calls.length = 0;
  mb = 800;
  assert.strictEqual(recycle.onJobEnd(worker, 2), false, 'a job that ends under the limit');
  mb = 1200;
  assert.strictEqual(recycle.onJobEnd(worker, 3), true);
  assert.deepStrictEqual(calls, ['restart'], 'a job that ended by itself is not run again');
  calls.length = 0;
  // A job given up after it was asked to stop (Chromium died): the next job is not taken for it.
  recycle.state.checkedAt = 0;
  recycle.onProgress(worker, 4);
  mb = 800;
  assert.strictEqual(recycle.onJobEnd(worker, 5), false);
  assert.deepStrictEqual(calls, ['stop']);
  mb = null;
  recycle.state.checkedAt = 0;
  recycle.onProgress(worker, 6);
  assert.strictEqual(recycle.onJobEnd(worker, 6), false, 'unknown memory (not Linux): nothing');
  // Stopped for memory, but the person cancelled it too: Chromium restarts, the job does not go on.
  calls.length = 0;
  mb = 1200;
  recycle.state.checkedAt = 0;
  recycle.onProgress(worker, 7);
  assert.strictEqual(recycle.onJobEnd(worker, 7, true), true);
  assert.deepStrictEqual(calls, ['stop', 'restart'], 'a cancelled job is not run again');
  console.warn = silence;

  // --- In the server's thumbnail job (ipc/thumbnails.js) ---
  const thumbnailWorker = require('../src/server/thumbnail-worker');
  const sent = [];
  let ready = true;
  let restarts = 0;
  let memory = 400;
  const models = (from, to) => Array.from({ length: to - from }, (_, i) => ({ filePath: `/m${from + i}.stl` }));
  let missing = models(0, 9); // models without a thumbnail
  require('../src/core/database').db = /** @type {any} */ ({ prepare: () => ({ all: () => missing, get: () => undefined, run: () => ({}) }) });
  require('../src/server/model-folders').onlyCoverSql = () => '';
  thumbnailWorker.ready = () => ready;
  thumbnailWorker.send = (channel, payload) => sent.push([channel, payload && payload.mode]);
  thumbnailWorker.restart = () => {
    restarts++;
    ready = false;
  };
  thumbnailWorker.memoryMb = () => memory;
  const { ipcMain } = require('../src/server/runtime');
  require('../src/server/ipc/thumbnails');
  const handler = (name) => /** @type {Function} */ (ipcMain._handlers.get(name));
  const logged = [];
  const quiet = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...args) => logged.push(args.join(' '));
  try {
    assert.strictEqual((await handler('start-server-thumbnail-job')({}, { mode: 'missing' })).success, true);
    const jobId = 1;
    assert.deepStrictEqual(sent, [['run-server-thumbnail-job', 'missing']]);
    recycle.state.checkedAt = 0;
    await handler('report-server-thumbnail-progress')({}, { jobId, processed: 1, total: 9 });
    assert.deepStrictEqual(sent.length, 1, 'under the limit: the job goes on');
    memory = recycle.LIMIT_MB + 1;
    recycle.state.checkedAt = 0;
    await handler('report-server-thumbnail-progress')({}, { jobId, processed: 1, total: 9 });
    assert.deepStrictEqual(sent.length, 1, 'nothing drawn yet: the job goes on');
    missing = models(1, 30); // one drawn, and many added meanwhile
    recycle.state.checkedAt = 0;
    await handler('report-server-thumbnail-progress')({}, { jobId, processed: 2, total: 9 });
    assert.deepStrictEqual(sent[1], ['cancel-server-thumbnail-job', undefined], 'past the limit: the job stops after this model');
    assert.strictEqual(restarts, 0, 'not in the middle of a model');
    await handler('report-server-thumbnail-complete')({}, { jobId, cancelled: true, mode: 'missing', count: 9, filePaths: [] });
    assert.strictEqual(restarts, 1, 'Chromium starts again once the job has stopped');
    assert.strictEqual((await handler('get-server-thumbnail-job-status')({})).status, 'idle');
    assert.strictEqual(sent.length, 2, 'nothing sent to the Chromium that is going away');
    // The worker is back: the rest of the job runs.
    memory = 400;
    ready = true;
    thumbnailWorker.workerEvents.emit('connected');
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(sent[2], ['run-server-thumbnail-job', 'missing'], 'a Generate Missing goes on with the rest');
    assert.strictEqual((await handler('get-server-thumbnail-job-status')({})).status, 'running');
    // That one ends normally under the limit: nothing restarts.
    await handler('report-server-thumbnail-complete')({}, { jobId: 2, cancelled: false, mode: 'missing', count: 7, filePaths: [] });
    assert.strictEqual(restarts, 1);
    // A job that ends past the limit: a new Chromium, and no job run again.
    assert.strictEqual((await handler('start-server-thumbnail-job')({}, { mode: 'missing' })).success, true);
    memory = recycle.LIMIT_MB + 1;
    await handler('report-server-thumbnail-complete')({}, { jobId: 3, cancelled: false, mode: 'missing', count: 1, filePaths: [] });
    assert.strictEqual(restarts, 2);
    ready = true;
    const before = sent.length;
    thumbnailWorker.workerEvents.emit('connected');
    await new Promise((resolve) => setImmediate(resolve));
    assert.strictEqual(sent.length, before, 'nothing to go on with');
  } finally {
    [console.log, console.warn, console.error] = quiet;
  }
  assert.ok(
    logged.some((line) => /stops after this model/.test(line)),
    logged.join('\n')
  );

  finished = true;
  clearTimeout(keepAlive);
  console.log('chromium-recycle tests passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
