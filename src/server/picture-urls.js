'use strict';

/**
 * Model pictures kept as files (src/core/thumbnail-files.js, setting thumbnailFiles) go to the web
 * app as addresses. Read as data URLs, a large gallery is every file read and turned into base64,
 * then one JSON answer of tens of megabytes, which holds the whole server (one process) for seconds
 * on a Raspberry Pi. A call that sends `X-JusttPrint-Pictures: url` (src/web/api.ts) gets
 * `/api/model-photo/<file name>` in place of each picture kept in a file, and the browser loads each
 * one apart (GET below: after sign-in, streamed from the disk, kept for good by the browser, as the
 * name is the content's hash). Pictures still in the database, `3d.png`, the setting off, and every
 * other caller (API tokens, MCP, share pages, the server itself) get data URLs as before. An address
 * sent back is stored as the reference it stands for (thumbnail-files.js toStored).
 */

const fs = require('fs');
const database = require('../core/database');
const thumbnailFiles = require('../core/thumbnail-files');
const { THUMBNAIL_ABSOLUTE_MAX_LOAD_CHARS, applyThumbnailFlags, loadThumbnailForModel, parseThumbnails } = require('../core/thumbnails');

const HEADER = 'X-JusttPrint-Pictures';
const NAME = /^[0-9a-f]{64}\.(png|jpg|webp|gif)$/;

/** Whether the request asks for addresses (src/server/api.js puts the answer on the call's event). */
const asked = (req) => req.get(HEADER) === 'url';

/**
 * Whether this call's answer carries addresses: the web app asked, the setting is on, and the call
 * did not ask for data URLs (`{ dataUrls: true }`, where the screen compares pictures with its own).
 * @param {{ pictureUrls?: boolean } | null | undefined} event
 * @param {{ dataUrls?: boolean } | null | undefined} [options]
 */
function wanted(event, options) {
  return !!(event && event.pictureUrls) && !(options && options.dataUrls) && thumbnailFiles.enabled();
}

/** Whether a picture file is there (stat only). */
function present(name) {
  try {
    fs.statSync(thumbnailFiles.fileOf(name));
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return false;
    throw error;
  }
}

/** A stored value with each reference as its address; a missing file is left out, as expand() does. */
function asUrls(value) {
  return value
    .split('::')
    .filter((part) => !thumbnailFiles.isRef(part) || present(part.slice(thumbnailFiles.PREFIX.length)))
    .map((part) => (thumbnailFiles.isRef(part) ? thumbnailFiles.URL_PREFIX + part.slice(thumbnailFiles.PREFIX.length) : part))
    .join('::');
}

/**
 * A model's thumbnail column as loadThumbnailForModel answers it (the same limits, the same pictures
 * in the same places), with each picture kept in a file as its address. No picture file is read.
 * @param {string} filePath
 * @returns {string | null}
 */
function read(filePath) {
  if (!database.db || !filePath) return null;
  const row = database.db
    .prepare('SELECT LENGTH(thumbnail) AS len, CASE WHEN instr(thumbnail, ?) > 0 THEN thumbnail END AS refs FROM models WHERE filePath = ?')
    .get(thumbnailFiles.PREFIX, filePath);
  if (!row || !row.refs) return loadThumbnailForModel(filePath);
  try {
    if (row.len > THUMBNAIL_ABSOLUTE_MAX_LOAD_CHARS) return null;
    if (thumbnailFiles.expandedLength(row.refs) > thumbnailFiles.FILE_LIST_MAX_CHARS) return null;
    return asUrls(row.refs) || null;
  } catch (error) {
    console.error(`Failed to read thumbnail for ${filePath}:`, error);
    return null;
  }
}

/** A model record read without its pictures gets them as read() gives them (and the flags they set). */
function fill(model) {
  model.thumbnail = read(model.filePath);
  applyThumbnailFlags(model);
  return model;
}

/**
 * model-folders.js ownPictures for a list with addresses: the file's pictures without its model
 * folder's cover, compared as the pictures they stand for (no file is read).
 * @param {string} filePath
 * @param {string | null} thumbnail as read() answers it
 */
function ownPictures(filePath, thumbnail) {
  const modelFolders = require('./model-folders');
  if (!String(thumbnail || '').includes(thumbnailFiles.URL_PREFIX)) return modelFolders.ownPictures(filePath, thumbnail);
  const list = parseThumbnails(String(thumbnail || ''));
  const folder = modelFolders.folderOfFile(filePath);
  const row = folder ? database.db.prepare('SELECT cover_thumbnail FROM model_folders WHERE path = ?').get(folder) : null;
  const cover = row && row.cover_thumbnail;
  // A cover whose file is missing reads as nothing there: nothing is taken out.
  if (!cover || (thumbnailFiles.isRef(cover) && !present(cover.slice(thumbnailFiles.PREFIX.length)))) return list;
  const isCover = thumbnailFiles.samePictureAs(cover);
  return list.filter((image) => !isCover(thumbnailFiles.refOfUrl(image) || image));
}

/** A model folder file's own pictures, as addresses when this call takes them. */
function ownPicturesOf(event, filePath) {
  if (!wanted(event)) return require('./model-folders').ownPictures(filePath, loadThumbnailForModel(filePath));
  return ownPictures(filePath, read(filePath));
}

/** GET /api/model-photo/<name>, for anyone signed in (http.js registers it after requireAuth). */
function registerRoutes(app) {
  app.get(`${thumbnailFiles.URL_PREFIX}:name`, (req, res) => {
    const { name } = req.params;
    if (!NAME.test(name)) return res.status(404).end();
    // Names are never reused (the content's hash), so a browser may keep the picture.
    res.sendFile(
      thumbnailFiles.fileOf(name),
      { headers: { 'Content-Type': thumbnailFiles.TYPES[name.slice(65)], 'Cache-Control': 'private, max-age=31536000, immutable' } },
      (error) => {
        if (error && !res.headersSent) res.status(404).end();
      }
    );
  });
}

module.exports = { HEADER, asked, fill, ownPictures, ownPicturesOf, read, registerRoutes, wanted };
