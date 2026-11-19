'use strict';

/**
 * Model pictures kept as files next to the database instead of inside it (opt-in: setting
 * thumbnailFiles, or JUSTTPRINT_THUMBNAIL_FILES=true). The thumbnail column then holds a short
 * reference, `thumbfile:<sha256 of the bytes>.<ext>`, in place of each `data:image/...;base64,`
 * picture; a list is still separated by `::` and may mix references, data URLs and `3d.png`.
 * Files live in `photos/model/<first 2 hex>/` next to the database (like the spool and print photos
 * of src/server/photos.js) and are named by their content, so a picture used by several models is
 * one file and a file never changes. Reading a reference gives back the stored text byte for byte,
 * so the screens and the API still get data URLs. References are read whether the setting is on or
 * not; the setting only decides where new pictures go.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getSettingValueOr } = require('./settings');

const PREFIX = 'thumbfile:';
/** Extension → the type in the data URL it came from. */
const TYPES = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const EXT_OF_TYPE = Object.fromEntries(Object.entries(TYPES).map(([ext, type]) => [type, ext]));
/** Only names we make: anything else after the prefix is plain text, never a path. */
const NAME = /^[0-9a-f]{64}\.(png|jpg|webp|gif)$/;
/**
 * A list kept in files is not read through SQLite, so the 8M crash guard of src/core/thumbnails.js
 * does not apply to it; this one stops a runaway value (the same as HARD_MAX_CHARS).
 */
const FILE_LIST_MAX_CHARS = 64_000_000;
/**
 * A list of references is small (80 characters a picture): stored values up to this length are
 * read where references matter (saving over a list, covers, the grid), larger ones never.
 */
const REF_LIST_MAX_CHARS = 64_000;
/** Where the web app loads a picture file (src/server/picture-urls.js): this, then the file's name. */
const URL_PREFIX = '/api/model-photo/';

/** Missing files already reported (one warning each, up to a limit). */
const warned = new Set();
const WARN_LIMIT = 1000;
let overflowed = false;

/** Whether new pictures are kept as files. Read on every call: a restore replaces the database. */
function enabled() {
  return getSettingValueOr('thumbnailFiles', '0') === '1';
}

/**
 * db-path is loaded here, not at the top: it loads the app's runtime, which takes over SIGINT and
 * SIGTERM, and the command line tool (src/server/thumbnail-files-cli.js) loads this module without it.
 * @param {string} [dbPath]
 */
function filesDir(dbPath = require('./db-path').getDatabasePath()) {
  return path.join(path.dirname(dbPath), 'photos', 'model');
}

/**
 * @param {string} name `<sha256>.<ext>`
 * @param {string} [dir]
 */
function fileOf(name, dir = filesDir()) {
  if (!NAME.test(name)) throw new Error('not a picture file name');
  return path.join(dir, name.slice(0, 2), name);
}

/** @param {unknown} part */
function isRef(part) {
  return typeof part === 'string' && part.startsWith(PREFIX) && NAME.test(part.slice(PREFIX.length));
}

/** The reference a picture address stands for, or null (only names we make). */
function refOfUrl(part) {
  return typeof part === 'string' && part.startsWith(URL_PREFIX) && NAME.test(part.slice(URL_PREFIX.length)) ? PREFIX + part.slice(URL_PREFIX.length) : null;
}

/** The bytes and file name of a data URL that comes back the same from a file, or null. */
function parse(part) {
  if (typeof part !== 'string' || !part.startsWith('data:')) return null;
  const comma = part.indexOf(',');
  const header = comma < 0 ? '' : part.slice(5, comma);
  if (!header.endsWith(';base64')) return null;
  const ext = EXT_OF_TYPE[header.slice(0, -';base64'.length)];
  if (!ext) return null;
  const base64 = part.slice(comma + 1);
  const buffer = Buffer.from(base64, 'base64');
  if (!buffer.length || buffer.toString('base64') !== base64) return null;
  return { buffer, name: `${crypto.createHash('sha256').update(buffer).digest('hex')}.${ext}` };
}

/** The reference a data URL would get (nothing is written), or null when it stays in the database. */
function refOf(dataUrlPart) {
  const parsed = parse(dataUrlPart);
  return parsed ? PREFIX + parsed.name : null;
}

/** Write a file under a temporary name, flush it (durable) and rename it into place. */
function writeFile(file, buffer, durable) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temporary = path.join(dir, `.${path.basename(file)}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    const fd = fs.openSync(temporary, 'w');
    try {
      // A write may take only part of the buffer (a disk nearly full): go on until all of it is written.
      for (let done = 0; done < buffer.length;) {
        const written = fs.writeSync(fd, buffer, done, buffer.length - done);
        if (written <= 0) throw Object.assign(new Error(`could not write ${path.basename(file)}`), { code: 'EIO' });
        done += written;
      }
      if (durable) fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  if (durable) {
    // The new name, too (not possible on every system).
    try {
      const fd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * Keep one picture as a file (unless it is there already) and answer its reference; a part that
 * stays in the database is answered as it is. The file is on disk before anything points at it.
 * @param {string} dataUrlPart
 * @param {{ dir?: string, durable?: boolean }} [options] durable: false when the caller flushes later.
 */
function toFile(dataUrlPart, { dir = filesDir(), durable = true } = {}) {
  const parsed = parse(dataUrlPart);
  if (!parsed) return dataUrlPart;
  const file = fileOf(parsed.name, dir);
  let size = -1;
  try {
    size = fs.statSync(file).size;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  // Same name, same bytes: a file cut short (a power cut) is written again. The app (durable) also
  // compares the bytes; a bulk move (durable: false) relies on the size and verifies the hashes after.
  if (size !== parsed.buffer.length || (durable && !fs.readFileSync(file).equals(parsed.buffer))) writeFile(file, parsed.buffer, durable);
  return PREFIX + parsed.name;
}

/**
 * The references of the previous value that `stored` leaves out and whose file is missing (the
 * screen never saw them). Each one left out is read as expand() reads it: any other error
 * (permissions, a failing disk, a folder in its place) means the list the edit was made from could
 * not be read, so the save is refused. References that stay are not read.
 */
function missingRefs(previous, stored, dir) {
  if (typeof previous !== 'string' || !previous.includes(PREFIX)) return [];
  const parts = stored.split('::');
  const present = new Set(parts);
  let left = [...new Set(previous.split('::'))].filter((part) => isRef(part) && !present.has(part));
  // The same picture sent again as a data URL (setting off) is not left out either.
  if (left.length && stored.includes('data:')) {
    const asRefs = new Set(parts.map(refOf));
    left = left.filter((ref) => !asRefs.has(ref));
  }
  const at = dir || filesDir();
  return left.filter((ref) => {
    const name = ref.slice(PREFIX.length);
    try {
      fs.readFileSync(fileOf(name, at));
      return false;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if (code === 'ENOENT') return true;
      // The code and the file name only: the message reaches the browser, a path does not belong there.
      throw new Error(`The model's pictures cannot be read (${code || 'read error'}, ${name}); not saved, so none is lost`, { cause: error });
    }
  });
}

/**
 * The value to store for a thumbnail list: its pictures become references when the setting is on
 * (or force). With `previous` (the value being replaced), references whose file is missing are
 * kept at the end: reading leaves them out, so an edit of what the screen showed must not lose them;
 * one left out whose file is there but cannot be read refuses the save. null (clearing the pictures)
 * stays null.
 * @param {string | null | undefined} value
 * @param {{ force?: boolean, dir?: string, durable?: boolean, previous?: string | null }} [options]
 * @returns {string | null | undefined}
 */
function toStored(value, { force = false, dir, durable, previous } = {}) {
  if (typeof value !== 'string') return value;
  /** @type {string} */
  let stored = value;
  // An address the web app was given is stored as the reference it stands for, never as an address.
  if (stored.includes(URL_PREFIX))
    stored = stored
      .split('::')
      .map((part) => refOfUrl(part) || part)
      .join('::');
  if (stored.includes('data:') && (force || enabled())) {
    const at = dir || filesDir();
    stored = stored
      .split('::')
      .map((part) => toFile(part, { dir: at, durable }))
      .join('::');
  }
  const kept = missingRefs(previous, stored, dir);
  if (!kept.length) return stored;
  return [stored, ...kept].filter(Boolean).join('::');
}

/**
 * The data URL of one reference, or null when its file is missing (warned once). Any other error
 * (permissions, a failing disk) is thrown, as a failed database read would be.
 */
function readRef(part, dir) {
  const name = part.slice(PREFIX.length);
  const file = fileOf(name, dir);
  try {
    return `data:${TYPES[name.slice(65)]};base64,${fs.readFileSync(file).toString('base64')}`;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    if (warned.has(file)) return null;
    if (warned.size < WARN_LIMIT) {
      warned.add(file);
      console.warn(`[Thumbnail files] missing ${name}`);
    } else if (!overflowed) {
      overflowed = true;
      console.warn(`[Thumbnail files] more than ${WARN_LIMIT} files are missing; the others are not listed`);
    }
    return null;
  }
}

/**
 * The value with every reference read back from its file (missing files are left out).
 * @param {string | null | undefined} value
 * @param {{ dir?: string }} [options]
 * @returns {string | null | undefined}
 */
function expand(value, { dir } = {}) {
  if (typeof value !== 'string' || !value.includes(PREFIX)) return value;
  const at = dir || filesDir();
  const parts = [];
  for (const part of value.split('::')) {
    if (!isRef(part)) parts.push(part);
    else {
      const read = readRef(part, at);
      if (read !== null) parts.push(read);
    }
  }
  return parts.join('::');
}

/**
 * The first picture of the list as expand() would give it, reading only that file; null when none.
 * @param {string | null | undefined} value
 * @param {{ dir?: string }} [options]
 */
function expandFirst(value, { dir } = {}) {
  if (typeof value !== 'string' || !value) return null;
  if (!value.includes(PREFIX)) {
    const end = value.indexOf('::');
    return end < 0 ? value : value.slice(0, end);
  }
  const at = dir || filesDir();
  for (const part of value.split('::')) {
    if (!isRef(part)) return part;
    const read = readRef(part, at);
    if (read !== null) return read;
  }
  return null;
}

/**
 * The length expand() would answer, from the sizes of the files (none is read).
 * @param {string | null | undefined} value
 * @param {{ dir?: string }} [options]
 */
function expandedLength(value, { dir } = {}) {
  if (typeof value !== 'string') return 0;
  if (!value.includes(PREFIX)) return value.length;
  const at = dir || filesDir();
  let total = 0;
  let count = 0;
  for (const part of value.split('::')) {
    let length = part.length;
    if (isRef(part)) {
      const name = part.slice(PREFIX.length);
      try {
        const size = fs.statSync(fileOf(name, at)).size;
        length = `data:${TYPES[name.slice(65)]};base64,`.length + 4 * Math.ceil(size / 3);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
        continue;
      }
    }
    total += length;
    count++;
  }
  return total + Math.max(0, count - 1) * 2;
}

/** The file names referenced by a value. */
function namesIn(value) {
  if (typeof value !== 'string' || !value.includes(PREFIX)) return [];
  return value
    .split('::')
    .filter(isRef)
    .map((part) => part.slice(PREFIX.length));
}

/** The same picture, whether each side is a reference or a data URL (no file is read). */
function samePicture(a, b) {
  if (a === b) return true;
  if (typeof a !== 'string' || typeof b !== 'string' || !(isRef(a) || isRef(b))) return false;
  const nameOf = (part) => (isRef(part) ? part : refOf(part));
  const left = nameOf(a);
  return left !== null && left === nameOf(b);
}

/**
 * samePicture(target, part) for many parts, with what depends only on `target` done once: a folder's
 * cover is compared with every picture of every file in the folder, and comparing a reference with a
 * data URL decodes and hashes the data URL (minutes for a large library on a Raspberry Pi, with the
 * server waiting, when each comparison did it again).
 * @param {unknown} target
 * @param {{ dir?: string }} [options]
 * @returns {(part: unknown) => boolean}
 */
function samePictureAs(target, { dir } = {}) {
  if (typeof target !== 'string') return (part) => part === target;
  if (!isRef(target)) {
    /** @type {string | null | undefined} */
    let ref; // Hashed when the first reference comes.
    return (part) => part === target || (isRef(part) && (ref === undefined ? (ref = refOf(target)) : ref) === part);
  }
  // A data URL of this picture is as long as its file tells (stat, nothing read): others are not hashed.
  const name = target.slice(PREFIX.length);
  let length = -1;
  try {
    length = `data:${TYPES[name.slice(65)]};base64,`.length + 4 * Math.ceil(fs.statSync(fileOf(name, dir || filesDir())).size / 3);
  } catch (_) {
    /* not known: every data URL is hashed */
  }
  return (part) =>
    part === target || (typeof part === 'string' && part.startsWith('data:') && (length < 0 || part.length === length) && refOf(part) === target);
}

module.exports = {
  FILE_LIST_MAX_CHARS,
  PREFIX,
  REF_LIST_MAX_CHARS,
  TYPES,
  URL_PREFIX,
  enabled,
  expand,
  expandFirst,
  expandedLength,
  fileOf,
  filesDir,
  isRef,
  namesIn,
  refOf,
  refOfUrl,
  samePicture,
  samePictureAs,
  toFile,
  toStored
};
