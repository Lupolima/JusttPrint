'use strict';

/**
 * Creality Cloud (crealitycloud.com) model pages, read without network access: its model page is a
 * Nuxt page whose data comes in a `__NUXT_DATA__` script (the "devalue" format: one flat array where
 * objects and arrays name their values by index). src/server/creality.js does the fetching.
 */

const { licenseName } = require('./link-import');
const { htmlToText, youtubeIds } = require('./makerworld');
const { blank, filesOf } = require('./site-model-details');

const SITE = 'https://www.crealitycloud.com';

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

/** Devalue's wrappers around one value (Vue's reactive state). */
const WRAPPERS = new Set(['Reactive', 'ShallowReactive', 'Ref', 'ShallowRef', 'EmptyRef', 'EmptyShallowRef']);
/** Devalue's stand-ins for values JSON does not have. */
const SPECIAL = { '-1': undefined, '-2': null, '-3': NaN, '-4': Infinity, '-5': -Infinity, '-6': -0 };

/**
 * The page's Nuxt data (`useAsyncData` answers by key), or null when the page has none.
 * @param {string} html
 * @returns {Record<string, any> | null}
 */
function nuxtData(html) {
  const found = /<script\b[^>]*\bid\s*=\s*["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ''));
  if (!found) return null;
  /** @type {any[]} */
  let values;
  try {
    values = JSON.parse(found[1]);
  } catch (_) {
    return null;
  }
  if (!Array.isArray(values) || !values.length) return null;
  const done = new Map();
  /** @param {number} index @returns {any} */
  const at = (index) => {
    if (index < 0) return SPECIAL[String(index)];
    if (done.has(index)) return done.get(index);
    const value = values[index];
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
      if (typeof value[0] === 'string') {
        if (WRAPPERS.has(value[0])) return at(value[1]);
        if (value[0] === 'Date') return value[1];
        if (value[0] === 'Set') return value.slice(1).map(at);
        if (value[0] === 'Map' || value[0] === 'null') {
          const object = {};
          done.set(index, object);
          for (let i = 1; i + 1 < value.length; i += 2) object[value[0] === 'Map' ? at(value[i]) : value[i]] = at(value[i + 1]);
          return object;
        }
      }
      const array = [];
      done.set(index, array);
      for (const item of value) array.push(at(item));
      return array;
    }
    const object = {};
    done.set(index, object);
    for (const [key, item] of Object.entries(value)) object[key] = at(item);
    return object;
  };
  // The root itself may come wrapped (["ShallowReactive", 1]); only its `data` is read.
  let root = values[0];
  for (let hops = 0; Array.isArray(root) && WRAPPERS.has(root[0]) && hops < 5; hops++) root = values[root[1]];
  if (!root || typeof root !== 'object' || Array.isArray(root) || typeof root.data !== 'number') return null;
  const data = at(root.data);
  return data && typeof data === 'object' ? data : null;
}

/**
 * A model page → { group, profiles }: the model ("groupItem") and its print profiles (3MF files
 * sliced on Creality Cloud), or null when the page has no model.
 * @param {string} html
 * @param {string} slug the end of the link (the page names its data after it)
 */
function crealityModel(html, slug) {
  const data = nuxtData(html);
  if (!data) return null;
  const infoKey = `model-info_${slug}` in data ? `model-info_${slug}` : Object.keys(data).find((key) => key.startsWith('model-info_'));
  const info = infoKey ? data[infoKey] : null;
  const group = info && info.result && info.result.groupItem;
  if (!group || !group.id || !group.groupName) return null;
  const profiles = list((data[`3mf-list_${group.id}`] || {}).list);
  return { group, profiles: profiles.length ? profiles : list(group.model3mfList) };
}

/** A paid model: Creality Cloud sells its files, JusttPrint does not download them. */
const isPaid = (group) => Boolean(group && (group.isPay || Number(group.totalPrice) > 0));

/** A picture on Creality's image server, made 640 px wide (the server resizes it). */
const resized = (url) => `${String(url).split('?')[0]}?x-oss-process=image/resize,w_640`;

/** The model's pictures, the cover first: covers, else the pictures made for the website. */
function pictures(group) {
  const urls = [...list(group.covers), ...list(group.pcCovers)]
    .map((cover) => cover && cover.url)
    .filter((url) => typeof url === 'string' && /^https:\/\//i.test(url));
  return [...new Set(urls)];
}

/** A model page's model (crealityModel) → { name, designer, license, image, gallery } for Add Links. */
function fromCreality(model) {
  if (!model || !model.group) return null;
  const { group } = model;
  const [first, ...others] = pictures(group);
  const user = group.userInfo || {};
  return {
    name: clean(group.groupName),
    designer: clean(user.nickName || user.userAlias),
    license: licenseName(group.license),
    image: first ? resized(first) : null,
    imageFallback: first || null,
    gallery: others.map(resized)
  };
}

/** The site's "Boost Me" box its editor puts at the end of descriptions: not the designer's text. */
const BOOST = /<div\b[^>]*\beditor-boost\b[\s\S]*?<div\b[^>]*\bedit-boost-btn\b[\s\S]*?<\/div>\s*<\/div>/gi;

/** File formats that are models (ticked to start); the rest (pictures, archives of other things) are not. */
const MODEL_FORMAT = /^\.?(?:stl|3mf|obj|step|stp|amf|ply|zip)$/i;

/**
 * Creality Cloud's file list (fileListPage) and a model's print profiles → the files to tick:
 * [{ id, name, size, kind, model }]. A print profile's id is "3mf:<its id>" (it downloads another way).
 * A file name without its extension gets it from the file's format.
 */
function crealityFiles(profiles, files) {
  const out = [];
  for (const profile of list(profiles)) {
    if (!profile || !profile.id) continue;
    const name = [clean(profile.name, 200), clean(profile.secondName, 200)].filter(Boolean).join(' - ') || `Print profile ${profile.id}`;
    out.push({ id: `3mf:${profile.id}`, name: /\.3mf$/i.test(name) ? name : `${name}.3mf`, size: number(profile.size), kind: '3mf', model: true });
  }
  for (const file of list(files)) {
    if (!file || !file.id) continue;
    const format = String(file.fileFormat || '')
      .trim()
      .toLowerCase()
      .replace(/^\.?/, '.');
    const base = clean(file.fileName, 250) || `file ${file.id}`;
    const name = format.length > 1 && !base.toLowerCase().endsWith(format) ? `${base}${format}` : base;
    out.push({ id: String(file.id), name, size: number(file.fileSize), kind: format.slice(1) || 'file', model: MODEL_FORMAT.test(format) && !file.isPay });
  }
  return out;
}

/**
 * A model page's model and its files (crealityFiles) → the details panel's details.
 * @param {{ group: any, profiles: any[] } | null} model
 * @param {any[]} files
 * @param {string} url
 * @param {string} id the end of the link
 */
function crealityDetails(model, files, url, id) {
  if (!model || !model.group) return null;
  const { group } = model;
  const details = blank('creality', url, id);
  const user = group.userInfo || {};
  const alias = clean(user.userAlias, 100);
  details.title = clean(group.groupName);
  details.designer = { name: clean(user.nickName || user.userAlias, 200), handle: alias, url: alias ? `${SITE}/user/@${encodeURIComponent(alias)}` : null };
  details.license = licenseName(group.license);
  details.categories = [...new Set(list(group.categories).map((c) => clean(c && (c.enName || c.name), 100)))].filter((c) => c !== null);
  if (!details.categories.length && group.categoryName) details.categories = [/** @type {string} */ (clean(group.categoryName, 100))];
  details.tags = list(group.tags)
    .map((t) => clean(t && (t.name || t.alias), 80))
    .filter((name) => name !== null)
    .map((name) => ({ name: /** @type {string} */ (name), english: null }));
  const seconds = (value) => (number(value) ? new Date(/** @type {number} */ (number(value)) * 1000).toISOString() : null);
  details.created = seconds(group.createTime);
  details.updated = seconds(group.lastSharedTime);
  details.description = htmlToText(String(group.groupDesc || '').replace(BOOST, '')) || null;
  details.videos = youtubeIds(group.groupDesc);
  details.files = filesOf(files);
  details.pictures = pictures(group);
  details.cover = details.pictures[0] || null;
  details.stats = {
    likes: number(group.likeCount),
    downloads: number(group.downloadCount),
    views: number(group.pv),
    collections: number(group.collectionCount),
    comments: number(group.commentCount)
  };
  return details;
}

module.exports = { nuxtData, crealityModel, crealityFiles, crealityDetails, fromCreality, isPaid };
