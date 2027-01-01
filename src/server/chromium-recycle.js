'use strict';

/**
 * A new Chromium for the thumbnail worker when the one running holds too much memory.
 *
 * Measured with software WebGL (SwiftShader), drawing thumbnails one model after another: the GPU
 * process and the worker page's renderer keep growing (about 0.4 MB a model in all, steady over
 * thousands of models, no levelling off), and nothing gives it back but a new Chromium. Drawing a
 * few models after each download, for days, adds up the same way.
 *
 * So (ipc/thumbnails.js):
 * - when a job ends, Chromium is started again if it holds more than LIMIT_MB;
 * - during a job, past the limit, the job is asked to stop after the model it is drawing; when it
 *   reports its end, Chromium is started again and a Generate Missing goes on with the models not
 *   drawn yet (thumbnail-job-watch.js refused/takeWanted: it starts when the worker is back).
 *   A Regenerate All empties every thumbnail when it starts, so the rest of it is that same
 *   Generate Missing.
 *   Only after this job drew something (`drewSome`): a model that fails stays without a thumbnail and
 *   comes first again the next time, so one that fails and takes all the memory would restart it for ever.
 * Only on Linux (it reads /proc); elsewhere nothing is restarted.
 */

const fs = require('fs');

const LIMIT_MB = 1500;
/** During a job, memory is looked at no more often than this (reading /proc for every model is waste). */
const CHECK_MS = 15 * 1000;

/** The id of the job asked to stop for memory (thumbnail-job-watch.js begin), or null. */
const state = { stoppingJob: /** @type {number | null} */ (null), checkedAt: 0 };

/** Memory (proportional set size, MB) of process `rootPid` and all its descendants, or null when unknown. */
function processTreeMb(rootPid, procDir = '/proc') {
  if (!rootPid) return null;
  let names;
  try {
    names = fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name));
  } catch (_) {
    return null;
  }
  /** @type {Map<number, number[]>} */
  const children = new Map();
  for (const name of names) {
    try {
      // The parent is the 2nd field after the command name, which is in parentheses and may hold spaces.
      const stat = fs.readFileSync(`${procDir}/${name}/stat`, 'utf8');
      const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (!children.has(parent)) children.set(parent, []);
      /** @type {number[]} */ (children.get(parent)).push(Number(name));
    } catch (_) {
      /* gone meanwhile */
    }
  }
  let kb = 0;
  let found = false;
  const todo = [Number(rootPid)];
  while (todo.length) {
    const pid = /** @type {number} */ (todo.pop());
    try {
      const rollup = fs.readFileSync(`${procDir}/${pid}/smaps_rollup`, 'utf8');
      kb += Number((rollup.match(/^Pss:\s+(\d+)/m) || [])[1] || 0);
      found = true;
    } catch (_) {
      /* gone meanwhile */
    }
    todo.push(...(children.get(pid) || []));
  }
  return found ? Math.round(kb / 1024) : null;
}

/** True when the thumbnail worker's Chromium holds more than the limit. */
function overLimit(memoryMb, limitMb = LIMIT_MB) {
  const mb = memoryMb();
  return typeof mb === 'number' && mb > limitMb;
}

/**
 * Job `jobId` reported progress. Past the limit (once a job): asks the job to stop after this model.
 * @param {{ memoryMb: () => number | null, drewSome: () => boolean, stopJob: () => void, limitMb?: number }} worker
 * @param {number} jobId
 */
function onProgress(worker, jobId) {
  if (state.stoppingJob === jobId) return;
  const now = Date.now();
  if (now - state.checkedAt < CHECK_MS) return;
  state.checkedAt = now;
  if (!overLimit(worker.memoryMb, worker.limitMb) || !worker.drewSome()) return;
  state.stoppingJob = jobId;
  console.warn(
    `[Thumbnail worker] Chromium holds more than ${worker.limitMb || LIMIT_MB} MB: the thumbnail job stops after this model and goes on in a new Chromium`
  );
  try {
    worker.stopJob();
  } catch (error) {
    console.warn(`[Thumbnail worker] Could not ask the job to stop: ${error instanceof Error ? error.message : error}`);
  }
}

/**
 * Job `jobId` ended (finished, cancelled or failed). Starts Chromium again when the job was
 * stopped for memory or Chromium holds more than the limit; `resume` marks the rest of a stopped
 * job to run when the worker is back, unless the person cancelled it meanwhile. Answers true when
 * Chromium is being restarted.
 * @param {{ memoryMb: () => number | null, restart: () => void, resume: () => void, limitMb?: number }} worker
 * @param {number} jobId
 * @param {boolean} [cancelled] the person asked to cancel the job: it is not run again
 */
function onJobEnd(worker, jobId, cancelled = false) {
  const stopped = state.stoppingJob !== null && state.stoppingJob === jobId;
  state.stoppingJob = null;
  if (!stopped && !overLimit(worker.memoryMb, worker.limitMb)) return false;
  const goesOn = stopped && !cancelled;
  if (goesOn) worker.resume();
  console.warn(`[Thumbnail worker] Starting Chromium again to give its memory back${goesOn ? '; the thumbnail job goes on when it is back' : ''}`);
  worker.restart();
  return true;
}

module.exports = { LIMIT_MB, CHECK_MS, processTreeMb, onProgress, onJobEnd, state };
