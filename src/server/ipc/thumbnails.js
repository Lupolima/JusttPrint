'use strict';

const events = require('../events');
const thumbnailWorker = require('../thumbnail-worker');
const database = require('../../core/database');
const { ipcMain } = require('../runtime');
const { deriveBundleFromFilePath } = require('../../core/bundle-keys');
const { loadFirstThumbnailForModel, loadThumbnailForModel, parseThumbnails, readThumbnailColumn } = require('../../core/thumbnails');
const { getModelByFilePath } = require('../../core/models');
const { addMultipleThumbnails, addThumbnailToModel, saveThumbnail, setDefaultThumbnailIndex } = require('../../core/thumbnail-store');
const gridThumbnails = require('../grid-thumbnails');
const jobWatch = require('../thumbnail-job-watch');
const chromiumRecycle = require('../chromium-recycle');

/** The models without a thumbnail when the running job began. @type {{ filePath: string }[]} */
let missingBefore = [];

/** What chromium-recycle.js needs to start Chromium again when it holds too much memory. */
const recycleWorker = {
  memoryMb: () => thumbnailWorker.memoryMb(),
  drewSome: () => drewSomeOf(missingBefore),
  stopJob: () => thumbnailWorker.send('cancel-server-thumbnail-job'),
  restart: () => thumbnailWorker.restart(),
  resume: () => jobWatch.refused('[Thumbnail worker]')
};

ipcMain.handle('save-thumbnail', async (event, filePath, thumbnail) => {
  try {
    await saveThumbnail(filePath, thumbnail);
    // A picture drawn outside a job (a file added while one ran) must not push its folder's cover
    // off the front: only this file's folder, and nothing when it has no cover.
    try {
      require('../model-folders').reapplyCoversOf([filePath]);
    } catch (error) {
      console.warn(`[Thumbnails] Could not put the cover back: ${error.message}`);
    }
    return true;
  } catch (error) {
    console.error('Error saving thumbnail:', error);
    throw error;
  }
});

ipcMain.handle('purge-thumbnails', async () => {
  try {
    database.db.prepare('UPDATE models SET thumbnail = NULL').run();
    return true;
  } catch (error) {
    console.error('Error purging thumbnails:', error);
    throw error;
  }
});

// ---------------------------------------------------------------------------
// Server/Docker: bulk thumbnail jobs run in the hidden Electron window (WebGL),
// so browser-tab focus throttling cannot stall Generate Missing / Regenerate.
// ---------------------------------------------------------------------------
/** @type {{ status: string, mode: string | null, cancelRequested: boolean }} */
let serverThumbnailJob = {
  status: 'idle', // idle | running
  mode: null,
  cancelRequested: false
};

function thumbnailJobRunning() {
  return serverThumbnailJob.status === 'running';
}

/** Ask a running job to stop after the current model (server shutdown). */
function requestThumbnailJobCancel() {
  if (thumbnailJobRunning()) serverThumbnailJob.cancelRequested = true;
}

function broadcastThumbnailJobEvent(channel, payload) {
  events.broadcast(channel, payload);
}

async function startServerThumbnailJobInternal(mode) {
  if (serverThumbnailJob.status === 'running') {
    return { success: false, error: 'A thumbnail job is already running' };
  }
  if (!thumbnailWorker.ready()) {
    return { success: false, error: "The JusttPrint backend's thumbnail worker is not ready" };
  }

  const jobMode = mode === 'all' ? 'all' : 'missing';
  serverThumbnailJob = { status: 'running', mode: jobMode, cancelRequested: false };
  const jobId = jobWatch.begin(() => releaseStuckJob(`No thumbnail progress for ${jobWatch.STALL_MS / 60000} minutes`, { restartWorker: true }));

  try {
    if (jobMode === 'all') {
      database.db.prepare('UPDATE models SET thumbnail = NULL').run();
    }
    missingBefore = modelsWithoutThumbnails();
    thumbnailWorker.send('run-server-thumbnail-job', { mode: jobMode, jobId });
    broadcastThumbnailJobEvent('thumbnail-job-progress', {
      phase: jobMode === 'all' ? 'Starting regeneration on the JusttPrint backend...' : 'Starting generation on the JusttPrint backend...',
      processed: 0,
      total: 0,
      mode: jobMode
    });
    return { success: true, mode: jobMode };
  } catch (error) {
    jobWatch.end();
    serverThumbnailJob = { status: 'idle', mode: null, cancelRequested: false };
    console.error('[Server thumbnails] Failed to start job:', error);
    return { success: false, error: error.message || String(error) };
  }
}

ipcMain.handle('start-server-thumbnail-job', async (_event, options) => {
  const mode = options && options.mode === 'all' ? 'all' : 'missing';
  const result = await startServerThumbnailJobInternal(mode);
  // A job someone started (it can run for a long time) ends with a notification; automatic ones after a scan do not.
  if (result && result.success) startedByPerson = true;
  return result;
});

ipcMain.handle('cancel-server-thumbnail-job', async () => {
  if (serverThumbnailJob.status !== 'running') {
    return { success: false, error: 'No thumbnail job running' };
  }
  serverThumbnailJob.cancelRequested = true;
  try {
    thumbnailWorker.send('cancel-server-thumbnail-job');
  } catch (error) {
    console.warn('[Server thumbnails] Cancel notify failed:', error.message);
  }
  return { success: true };
});

ipcMain.handle('report-server-thumbnail-progress', async (_event, progress) => {
  if (!jobWatch.isCurrent(progress)) return true;
  jobWatch.progressed();
  chromiumRecycle.onProgress(recycleWorker, progress && progress.jobId);
  broadcastThumbnailJobEvent('thumbnail-job-progress', progress || {});
  return true;
});

/** The running job was started by a person (Generate Missing, Regenerate All), not after a scan. */
let startedByPerson = false;

ipcMain.handle('report-server-thumbnail-complete', async (_event, result) => {
  const info = result || {};
  if (!jobWatch.isCurrent(info)) {
    console.warn('[Server thumbnails] Ignoring the end of a job that was already given up');
    return true;
  }
  jobWatch.end();
  console.log(`[Server thumbnails] Job ${info.cancelled ? 'cancelled' : 'finished'}: ${Number(info.count) || 0} rendered`);
  if (startedByPerson && !info.cancelled) {
    const notifications = require('../notifications');
    notifications.notify({
      level: 'success',
      title: 'Thumbnails finished',
      body: `${notifications.plural(Number(info.count) || 0, 'thumbnail')} rendered.`,
      minRole: 'editor'
    });
  }
  startedByPerson = false;
  // The mode the server started the job with, not what the page says.
  const jobMode = serverThumbnailJob.mode;
  // A job the person cancelled is not run again after a restart for memory.
  const cancelled = serverThumbnailJob.cancelRequested;
  serverThumbnailJob = { status: 'idle', mode: null, cancelRequested: false };
  // A model folder's chosen cover stays the picture the library shows: for the folders of the
  // files this job drew when it says which they were, else for every folder (Regenerate All).
  try {
    const modelFolders = require('../model-folders');
    if (jobMode === 'missing' && Array.isArray(info.filePaths)) modelFolders.reapplyCoversOf(info.filePaths);
    else modelFolders.reapplyAllCovers();
  } catch (error) {
    console.warn(`[Server thumbnails] Could not put the covers back: ${error.message}`);
  }
  broadcastThumbnailJobEvent('thumbnail-job-complete', result || {});
  events.broadcast('refresh-grid');
  chromiumRecycle.onJobEnd(recycleWorker, info.jobId, cancelled);
  startWantedJob();
  return true;
});

ipcMain.handle('report-server-thumbnail-error', async (_event, errorInfo) => {
  if (!jobWatch.isCurrent(errorInfo)) return true;
  jobWatch.end();
  console.error('[Server thumbnails] Job failed:', (errorInfo && errorInfo.message) || 'unknown error');
  const cancelled = serverThumbnailJob.cancelRequested;
  serverThumbnailJob = { status: 'idle', mode: null, cancelRequested: false };
  startedByPerson = false;
  const message = (errorInfo && (errorInfo.message || errorInfo.error)) || String(errorInfo || 'Thumbnail job failed');
  require('../notifications').notify({ level: 'error', title: 'Thumbnails stopped with an error', body: message, minRole: 'editor' });
  broadcastThumbnailJobEvent('thumbnail-job-error', { error: message });
  chromiumRecycle.onJobEnd(recycleWorker, errorInfo && errorInfo.jobId, cancelled);
  startWantedJob();
  return true;
});

/**
 * Give up the running job when the worker cannot finish it (thumbnail-job-watch.js): the job
 * goes back to idle, with the same notice as a job that failed. When it stalled, the worker page
 * is told to stop and Chromium is restarted, since a page stuck on one model would also ignore
 * the next job.
 */
function releaseStuckJob(reason, { restartWorker = false } = {}) {
  if (!thumbnailJobRunning()) return;
  console.warn(`[Server thumbnails] ${reason}: the job is marked stopped`);
  if (restartWorker) {
    try {
      if (thumbnailWorker.ready()) thumbnailWorker.send('cancel-server-thumbnail-job');
    } catch (_) {
      /* restarted below */
    }
    thumbnailWorker.restart();
  }
  jobWatch.end();
  serverThumbnailJob = { status: 'idle', mode: null, cancelRequested: false };
  startedByPerson = false;
  const body = `${reason}. Files not drawn yet get their thumbnails with Generate Missing Thumbnails.`;
  require('../notifications').notify({ level: 'error', title: 'Thumbnails stopped with an error', body, minRole: 'editor' });
  broadcastThumbnailJobEvent('thumbnail-job-error', { error: body });
  startWantedJob();
}

/** Generate Missing after a scan with new models: now, or when the running job ends (or the worker is back). */
function requestMissingThumbnails(source) {
  if (thumbnailWorker.ready() && !thumbnailJobRunning()) {
    startServerThumbnailJobInternal('missing').catch((error) => console.error(`${source} thumbnail job:`, error.message));
  } else {
    jobWatch.refused(source);
  }
}

/** The Generate Missing a scan asked for while it could not start. */
function startWantedJob() {
  if (thumbnailJobRunning() || !thumbnailWorker.ready() || !jobWatch.takeWanted()) return;
  startServerThumbnailJobInternal('missing').catch((error) => console.error('[Server thumbnails] thumbnail job:', error.message));
}

thumbnailWorker.workerEvents.on('connected', () => setImmediate(startWantedJob));
thumbnailWorker.workerEvents.on('stopped', () => releaseStuckJob('The thumbnail renderer stopped during the job'));

ipcMain.handle('get-server-thumbnail-job-status', async () => {
  return {
    status: serverThumbnailJob.status,
    mode: serverThumbnailJob.mode,
    cancelRequested: !!serverThumbnailJob.cancelRequested
  };
});

// Add this IPC handler for thumbnails
// The grid's image: a small copy of a large first image when there is one (src/server/grid-thumbnails.js).
ipcMain.handle('getThumbnail', async (event, filePath) => {
  try {
    return gridThumbnails.gridImage(filePath, () => loadFirstThumbnailForModel(filePath));
  } catch (error) {
    console.error('Error getting thumbnail:', error);
    return null;
  }
});

// IPC handler to get all thumbnails for a model
ipcMain.handle('get-all-thumbnails', async (event, filePath, options) => {
  try {
    // The web app gets pictures kept as files as addresses (src/server/picture-urls.js).
    const pictureUrls = require('../picture-urls');
    const stored = pictureUrls.wanted(event, options) ? pictureUrls.read(filePath) : loadThumbnailForModel(filePath);
    if (!stored) return [];
    return parseThumbnails(stored);
  } catch (error) {
    console.error('Error getting all thumbnails:', error);
    return [];
  }
});

// IPC handler to add a thumbnail to a model
ipcMain.handle('add-thumbnail', async (event, filePath, imageDataUrl) => {
  try {
    const currentThumbnail = readThumbnailColumn(filePath);
    const thumbnailsWithNew = addThumbnailToModel(currentThumbnail, imageDataUrl);

    // Parse thumbnails to get count and new index
    const thumbnails = parseThumbnails(thumbnailsWithNew);
    const newImageIndex = thumbnails.length - 1; // The new image is at the end

    // Make the new image the default (move it to the front)
    const updatedThumbnail = setDefaultThumbnailIndex(thumbnailsWithNew, newImageIndex);
    await saveThumbnail(filePath, updatedThumbnail);

    // Verify the save was successful
    const finalThumbnails = parseThumbnails(readThumbnailColumn(filePath) || '');

    events.broadcast('thumbnail-added', {
      filePath: filePath,
      thumbnailCount: finalThumbnails.length,
      hasMultiple: finalThumbnails.length > 1,
      newImageIsDefault: true
    });

    return true;
  } catch (error) {
    console.error('Error adding thumbnail:', error);
    throw error;
  }
});

// IPC handler to add multiple thumbnails at once (for 3MF files)
ipcMain.handle('add-multiple-thumbnails', async (event, filePath, imageDataUrls) => {
  try {
    if (!imageDataUrls || !Array.isArray(imageDataUrls) || imageDataUrls.length === 0) {
      return false;
    }

    // Check if model exists in database
    let model = getModelByFilePath(filePath);
    if (!model) {
      // Model doesn't exist yet - create it with just the thumbnails
      // Extract fileName from filePath
      const path = require('path');
      const fileName = path.basename(filePath);
      // Create model entry
      const dateAdded = new Date().toISOString();
      const bundle = deriveBundleFromFilePath(filePath);
      database.db
        .prepare(
          `
        INSERT INTO models (filePath, fileName, thumbnail, dateAdded, isNew, bundleKey, bundleLabel, bundleKind)
        VALUES (?, ?, ?, ?, 1, ?, ?, ?)
      `
        )
        .run(filePath, fileName, '', dateAdded, bundle.bundleKey || null, bundle.bundleLabel || null, bundle.bundleKind || null);
      // Re-fetch the model
      model = getModelByFilePath(filePath);
      if (!model) {
        return false;
      }
    }

    const currentThumbnail = readThumbnailColumn(filePath);

    // Filter out any null/undefined/empty images
    const validImages = imageDataUrls.filter((img) => img && typeof img === 'string' && img.length > 0);

    if (validImages.length === 0) {
      return false;
    }

    const updatedThumbnail = addMultipleThumbnails(currentThumbnail, validImages);
    const finalCount = parseThumbnails(updatedThumbnail).length;

    // Save the thumbnail
    await saveThumbnail(filePath, updatedThumbnail);

    // Verify it was saved
    const verifyThumbnail = readThumbnailColumn(filePath);
    const verifyCount = verifyThumbnail ? parseThumbnails(verifyThumbnail).length : 0;

    if (verifyCount !== finalCount) {
      // Try to save again
      await saveThumbnail(filePath, updatedThumbnail);
    }

    // Return the updated thumbnail string so renderer can use it
    return {
      success: true,
      thumbnailCount: verifyCount,
      thumbnailString: (require('../picture-urls').wanted(event) && require('../picture-urls').read(filePath)) || verifyThumbnail || updatedThumbnail
    };
  } catch (error) {
    console.error('Error adding multiple thumbnails:', error);
    console.error('Error stack:', error.stack);
    throw error;
  }
});

// IPC handler to set the default thumbnail index
ipcMain.handle('set-default-thumbnail', async (event, filePath, index) => {
  try {
    const thumbnail = readThumbnailColumn(filePath);
    if (!thumbnail) return false;
    const updatedThumbnail = setDefaultThumbnailIndex(thumbnail, index);
    await saveThumbnail(filePath, updatedThumbnail);
    const thumbs = parseThumbnails(updatedThumbnail);
    const payload = {
      filePath,
      thumbnailCount: thumbs.length,
      defaultChanged: true
    };
    events.broadcast('thumbnail-default-changed', payload);
    return true;
  } catch (error) {
    console.error('Error setting default thumbnail:', error);
    throw error;
  }
});

// IPC handler to delete a thumbnail by index
ipcMain.handle('delete-thumbnail', async (event, filePath, index) => {
  try {
    const thumbnail = readThumbnailColumn(filePath);
    if (!thumbnail) return false;

    const thumbnails = parseThumbnails(thumbnail).filter((t) => t && t !== '3d.png' && t.length > 0 && t.startsWith('data:image'));

    // Ensure model has at least one thumbnail and index is valid
    if (thumbnails.length <= 1) {
      throw new Error('Cannot delete thumbnail: model must have at least one thumbnail');
    }

    if (index < 0 || index >= thumbnails.length) {
      throw new Error('Invalid thumbnail index');
    }

    // Cannot delete the active (first) thumbnail
    if (index === 0) {
      throw new Error('Cannot delete the active thumbnail');
    }

    // Remove the thumbnail at the specified index
    thumbnails.splice(index, 1);
    const updatedThumbnail = thumbnails.join('::');
    await saveThumbnail(filePath, updatedThumbnail);

    // Send refresh event
    if (event && event.sender) {
      events.broadcast('thumbnail-deleted', {
        filePath: filePath,
        thumbnailCount: thumbnails.length
      });
    } else
      events.broadcast('thumbnail-deleted', {
        filePath: filePath,
        thumbnailCount: thumbnails.length
      });

    return true;
  } catch (error) {
    console.error('Error deleting thumbnail:', error);
    throw error;
  }
});

/** Also files whose only picture is their model folder's cover: they get a 3D render of their own. */
function modelsWithoutThumbnails() {
  return database.db
    .prepare(
      `
      SELECT filePath FROM models WHERE has_thumb = 0 ${require('../model-folders').onlyCoverSql()}
    `
    )
    .all();
}

/** True when a model of `before` (modelsWithoutThumbnails at an earlier time) has its thumbnail now. Models added since do not count. */
function drewSomeOf(before) {
  const now = new Set(modelsWithoutThumbnails().map((m) => m.filePath));
  return before.some((m) => !now.has(m.filePath));
}

// Add or update this function to get models without thumbnails
ipcMain.handle('get-models-without-thumbnails', async () => {
  try {
    return modelsWithoutThumbnails();
  } catch (error) {
    console.error('Error fetching models without thumbnails:', error);
    return [];
  }
});

ipcMain.handle('get-models-with-default-thumbnails', async () => {
  try {
    const modelsWithDefaultThumbnails = database.db
      .prepare(
        `
      SELECT filePath FROM models WHERE has_thumb = 0
    `
      )
      .all();
    return modelsWithDefaultThumbnails;
  } catch (error) {
    console.error('Error fetching models with default thumbnails:', error);
    return [];
  }
});

module.exports = { requestMissingThumbnails, requestThumbnailJobCancel, startServerThumbnailJobInternal, thumbnailJobRunning };
