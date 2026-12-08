'use strict';

/**
 * MakerOnline (makeronline.com, Anycubic's model site) model details, read without network access:
 * its API answers a model's details without an account (src/server/makeronline.js fetches them).
 * Its downloads ask for a captcha, so JusttPrint adds its models online and their files are added
 * by hand (Add Downloaded Files…), as with Cults.
 */

const { htmlToText, youtubeIds } = require('./makerworld');
const { blank, filesOf } = require('./site-model-details');

const clean = (value, max = 500) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : null;
};
const number = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const list = (value) => (Array.isArray(value) ? value : []);
const https = (value) => (typeof value === 'string' && /^https:\/\//i.test(value) ? value : null);

/** MakerOnline's licenses by number, as its model page names them. */
const LICENSES = {
  1: 'CC BY',
  2: 'CC BY-SA',
  3: 'CC BY-NC',
  4: 'CC BY-NC-SA',
  5: 'CC BY-ND',
  6: 'CC BY-NC-ND',
  7: 'CC0',
  8: 'Standard Digital File License'
};

/** A license number → its name; a number MakerOnline added later is shown as it comes. */
const licenseText = (value) => (number(value) ? LICENSES[/** @type {number} */ (number(value))] || `MakerOnline license ${value}` : clean(value, 200));

/** A picture on MakerOnline's image server, made 640 px wide (the server resizes it). */
const resized = (url) => `${String(url).split('?')[0]}?x-oss-process=image/resize,w_640`;

/** The model's pictures, the main one first (full size). */
function makerOnlinePictures(mold) {
  const images = list(mold && mold.images).filter((image) => image && https(image.url));
  return [...images.filter((image) => image.is_main), ...images.filter((image) => !image.is_main)].map((image) => image.url);
}

/** MakerOnline's model (its API's `data`) → { name, designer, license, image, gallery } for Add Links, or null. */
function fromMakerOnline(mold) {
  if (!mold || !mold.title) return null;
  const [first, ...others] = makerOnlinePictures(mold);
  return {
    name: clean(mold.title),
    designer: clean(mold.user_display_name || mold.user_name),
    license: licenseText(mold.license),
    image: first ? resized(first) : null,
    imageFallback: first || null,
    gallery: others.map(resized)
  };
}

const MODEL_FILE = /\.(?:stl|3mf|obj|step|stp|amf|ply|zip)$/i;

/** "2026-12-06 11:19:29" or a number of seconds → a date the panel shows. */
function when(value) {
  const n = number(value);
  if (n) return new Date(n < 1e12 ? n * 1000 : n).toISOString();
  return clean(value, 40);
}

/**
 * The files MakerOnline lists: the model's own, then its print profiles' (3MF files sliced for
 * Anycubic printers). [{ id, name, size, kind, model }], by name only: they cannot be downloaded.
 */
function makerOnlineFiles(mold) {
  const files = [...list(mold.files), ...list(mold.print_profiles).flatMap((profile) => list(profile && profile.files))];
  const seen = new Set();
  return files
    .filter((file) => file && clean(file.file_name))
    .map((file) => ({
      id: String(file.file_id || file.key || file.file_name),
      name: file.file_name,
      size: number(file.file_size),
      kind: (/\.([a-z0-9]+)$/i.exec(String(file.file_name)) || [])[1] || 'file',
      model: MODEL_FILE.test(String(file.file_name))
    }))
    .filter((file) => !seen.has(file.id) && seen.add(file.id));
}

/**
 * MakerOnline's model (its API's `data`) → the details panel's details, or null when there is none.
 * @param {any} mold
 * @param {string} url
 */
function makerOnlineDetails(mold, url) {
  if (!mold || !mold.title) return null;
  const details = blank('makeronline', url, String(mold.id || ''));
  details.title = clean(mold.title);
  details.designer = { name: clean(mold.user_display_name || mold.user_name, 200), handle: clean(mold.user_name, 100), url: null };
  details.license = licenseText(mold.license);
  const categories = list(mold.categories).map((c) => clean(c && c.name, 100));
  details.categories = (categories.length ? categories : String(mold.category_nav || '').split('/')).map((c) => clean(c, 100)).filter((c) => c !== null);
  details.tags = list(mold.tags)
    .map((t) => clean(t, 80))
    .filter((t) => t !== null)
    .map((t) => ({ name: /** @type {string} */ (t), english: null }));
  details.created = when(mold.publish_time);
  details.updated = when(mold.mold_update_time);
  details.description = htmlToText(mold.desc) || null;
  details.videos = youtubeIds(mold.desc);
  details.files = filesOf(makerOnlineFiles(mold));
  details.pictures = makerOnlinePictures(mold);
  details.cover = details.pictures[0] || null;
  details.stats = { likes: number(mold.like_num), downloads: number(mold.download_num), views: number(mold.view_num), collections: number(mold.collect_num) };
  return details;
}

module.exports = { fromMakerOnline, makerOnlineDetails, makerOnlineFiles };
