'use strict';

const database = require('./database');
const { parseThumbnails } = require('./thumbnails');
const thumbnailFiles = require('./thumbnail-files');

function addThumbnailToModel(thumbnailString, newThumbnail) {
  if (!newThumbnail) return thumbnailString;
  const thumbnails = parseThumbnails(thumbnailString);
  thumbnails.push(newThumbnail);
  return thumbnails.join('::');
}

function setDefaultThumbnailIndex(thumbnailString, index) {
  const thumbnails = parseThumbnails(thumbnailString);
  if (thumbnails.length === 0 || index < 0 || index >= thumbnails.length) {
    return thumbnailString;
  }
  // Move the selected thumbnail to the front (making it the default)
  const selected = thumbnails[index];
  thumbnails.splice(index, 1);
  thumbnails.unshift(selected);
  return thumbnails.join('::');
}

async function saveThumbnail(filePath, thumbnail) {
  try {
    // As files when that is on; the value being replaced is passed so no reference in it is lost
    // (src/core/thumbnail-files.js). A short one always; with the setting on, a long one that holds
    // a reference too (pictures that stay in the database mixed with files). With it off a long
    // value is never read here: the save costs what it did.
    const orLong = thumbnailFiles.enabled() ? ` OR instr(thumbnail, '${thumbnailFiles.PREFIX}') > 0` : '';
    const previous = database.db
      .prepare(
        `SELECT CASE WHEN octet_length(thumbnail) <= ${thumbnailFiles.REF_LIST_MAX_CHARS}${orLong} THEN thumbnail END AS thumbnail FROM models WHERE filePath = ?`
      )
      .get(filePath);
    database.db
      .prepare('UPDATE models SET thumbnail = ? WHERE filePath = ?')
      .run(thumbnailFiles.toStored(thumbnail, { previous: previous?.thumbnail }), filePath);
    return true;
  } catch (error) {
    console.error('Error saving thumbnail:', error);
    throw error;
  }
}

// Helper function to add multiple thumbnails at once
function addMultipleThumbnails(thumbnailString, newThumbnails) {
  if (!newThumbnails || newThumbnails.length === 0) return thumbnailString;
  const thumbnails = parseThumbnails(thumbnailString);

  // Add all new thumbnails, avoiding duplicates by checking the full string
  for (const newThumbnail of newThumbnails) {
    if (newThumbnail && typeof newThumbnail === 'string' && newThumbnail.length > 0) {
      // Check if this exact thumbnail already exists
      const exists = thumbnails.some((t) => t === newThumbnail);
      if (!exists) {
        thumbnails.push(newThumbnail);
      }
    }
  }
  return thumbnails.join('::');
}

module.exports = { addMultipleThumbnails, addThumbnailToModel, saveThumbnail, setDefaultThumbnailIndex };
