'use strict';

/**
 * What keeps the server's thumbnail job (ipc/thumbnails.js) from staying "running" for ever.
 *
 * The job runs in the worker page (src/web/thumbnails/worker.ts), which reports progress after
 * each model and says when it is done. When that last report never comes (the page waits for an
 * answer that never arrives, or a message is lost), the server would refuse every later job
 * until it restarts. So each job gets an id that its reports carry back, and a timer that each
 * progress report sets again: STALL_MS without one and the job is given up.
 *
 * Also remembered: that a Generate Missing was asked for (after a scan found new models) while it
 * could not start, so it runs once the running job ends or the worker is back.
 */

/**
 * Time without any progress before a job is given up. One model is at most a few minutes in the
 * worker (a 3MF may load for 2 minutes, then render with software WebGL on a small CPU), so
 * 15 minutes is far more than any model takes and still frees the job the same hour.
 * The time counts from the start of the job: the page lists the models to draw before its first
 * report, so a list that took longer than this would also end the job.
 */
const STALL_MS = 15 * 60 * 1000;

/** The running job's id, 0 when none. */
let currentId = 0;
let lastId = 0;
/** @type {NodeJS.Timeout | null} */
let timer = null;
/** @type {(() => void) | null} */
let onStall = null;
let wanted = false;
let refusalLogged = false;

function arm() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    const stalled = onStall;
    if (stalled) stalled();
  }, STALL_MS);
  if (timer.unref) timer.unref();
}

/** A job starts: its id, which the worker sends back with each report. */
function begin(stalled) {
  lastId++;
  currentId = lastId;
  onStall = stalled;
  arm();
  return currentId;
}

/**
 * A report belongs to the running job. Reports without an id (older pages) are taken as before.
 * The worker page always sends the id, so only an old page could send a late report without one
 * after a job was given up; that report would then be taken for the current job.
 */
function isCurrent(report) {
  const id = report && report.jobId;
  return id === undefined || id === null || id === currentId;
}

/** The running job made progress: its timer starts again. */
function progressed() {
  if (currentId) arm();
}

/** The job ended (done, failed, or given up). */
function end() {
  if (timer) clearTimeout(timer);
  timer = null;
  currentId = 0;
  onStall = null;
}

/** A Generate Missing could not start now: run it later. Logged once until it runs. */
function refused(source) {
  wanted = true;
  if (refusalLogged) return;
  refusalLogged = true;
  console.log(`${source} New models get thumbnails when the running thumbnail job ends (or the thumbnail worker is back)`);
}

/** True once after a refusal: the caller runs Generate Missing now. */
function takeWanted() {
  const was = wanted;
  wanted = false;
  refusalLogged = false;
  return was;
}

module.exports = { STALL_MS, begin, isCurrent, progressed, end, refused, takeWanted };
