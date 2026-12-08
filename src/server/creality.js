'use strict';

/**
 * Creality Cloud (crealitycloud.com): a model's details from its page (no account needed), its files
 * from the site's API, and download links with the Creality sign-in (creality-account.js). The
 * downloads themselves go through site-files.js, as Printables' and Thingiverse's do. Its pages are
 * read with plain requests: a headless browser gets Cloudflare's "Verify you are human" check.
 */

const { crealityDetails, crealityFiles, crealityModel, fromCreality, isPaid } = require('../core/creality');

const SITE = 'https://www.crealitycloud.com';
const TIMEOUT_MS = 20000;
const MAX_PAGE_BYTES = 6 * 1024 * 1024;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;
const PAGE_SIZE = 50;
const MAX_PAGES = 10;
// One download reads the page a few times (files, details, name): kept for a short while.
const PAGE_KEEP_MS = 60_000;
/** Creality Cloud's answer when the sign-in is no longer valid, and when a file was just given ("try later"). */
const INVALID_TOKEN = 4;
const TRY_LATER = 1000045;

/** @type {Map<string, { at: number, model: any }>} */
const pages = new Map();

const linkImport = () => require('./link-import');

function signInError(message = 'Sign in to Creality Cloud (Settings → Integrations → Creality Cloud) to download its files') {
  return Object.assign(new Error(message), { code: 'CREALITY_SIGN_IN' });
}

/**
 * The model on a Creality Cloud page (the end of its link): { group, profiles }, or null when there
 * is none. The page without a language: the designer's own words (other languages are translated).
 * @param {string} slug
 * @param {Function} fetchImpl
 */
async function model(slug, fetchImpl) {
  const kept = pages.get(slug);
  if (kept && Date.now() - kept.at < PAGE_KEEP_MS) return kept.model;
  const { readLimited, isBlocked, USER_AGENT } = linkImport();
  const response = await fetchImpl(`${SITE}/model-detail/${encodeURIComponent(slug)}`, {
    headers: { accept: 'text/html', 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const html = (await readLimited(response, MAX_PAGE_BYTES)).toString('utf8');
  if (isBlocked(response, html)) throw new Error('Creality Cloud asked for a browser check and did not answer. Try again later');
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Creality Cloud answered ${response.status}`);
  const found = crealityModel(html, slug);
  pages.set(slug, { at: Date.now(), model: found });
  return found;
}

/**
 * A POST to Creality Cloud's API: its `result`, or throws with its message. Signed-in requests
 * (`auth`) mark the sign-in expired when Creality turns the token down.
 * @param {string} apiPath
 * @param {object} body
 * @param {Function} fetchImpl
 * @param {Record<string, string> | null} [auth]
 */
async function api(apiPath, body, fetchImpl, auth = null) {
  const { readLimited, USER_AGENT } = linkImport();
  const response = await fetchImpl(`${SITE}${apiPath}`, {
    method: 'POST',
    headers: { 'user-agent': USER_AGENT, accept: 'application/json', 'content-type': 'application/json', __CXY_PLATFORM_: '6', ...(auth || {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const text = (await readLimited(response, MAX_ANSWER_BYTES)).toString('utf8');
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (/Just a moment/i.test(text)) throw new Error('Creality Cloud asked for a browser check and did not answer. Try again later', { cause: error });
    throw new Error(`Creality Cloud answered ${response.status}`, { cause: error });
  }
  const code = Number(json && json.code);
  if (code === 0) return json.result || {};
  if (auth && (code === INVALID_TOKEN || response.status === 401)) {
    require('./creality-account').markExpired();
    throw signInError('Your Creality Cloud sign-in expired: sign in to Creality Cloud again (Settings → Integrations → Creality Cloud)');
  }
  if (code === TRY_LATER)
    throw Object.assign(new Error('Creality Cloud did not give this file now (it limits downloads); try again later'), { code: 'CREALITY_TRY_LATER' });
  throw new Error(`Creality Cloud: ${(json && json.msg) || `answered ${code || response.status}`}`);
}

/** The model's own files (not its print profiles), every page of them. */
async function modelFiles(modelId, fetchImpl) {
  const files = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const result = await api('/api/cxy/v3/model/fileListPage', { modelId, page, pageSize: PAGE_SIZE }, fetchImpl);
    const list = Array.isArray(result.list) ? result.list : [];
    files.push(...list);
    if (list.length < PAGE_SIZE || files.length >= Number(result.count || 0)) break;
  }
  return files;
}

/** A model link → its files to tick: the print profiles (3MF), then the model's files. */
async function listFiles(link, fetchImpl) {
  const found = await model(link.id, fetchImpl);
  if (!found) throw new Error('Creality Cloud has no model with this name');
  return crealityFiles(found.profiles, await modelFiles(found.group.id, fetchImpl));
}

/** Before downloading: a sign-in, and a model Creality gives away (paid ones are bought on the site). */
async function checkDownload(link, fetchImpl) {
  if (!require('./creality-account').authHeaders()) throw signInError();
  const found = await model(link.id, fetchImpl);
  if (!found) throw new Error('Creality Cloud has no model with this name');
  if (isPaid(found.group)) throw new Error('This Creality Cloud model is paid: buy it and download it on Creality Cloud');
}

/** Where one file (crealityFiles) downloads from: a signed link that runs out soon. */
async function fileUrl(link, file, fetchImpl) {
  const auth = require('./creality-account').authHeaders();
  if (!auth) throw signInError();
  const profile = /^3mf:(.+)$/.exec(String(file.id));
  if (profile) {
    const result = await api('/api/cxy/v3/model/3mfDownload', { id: profile[1] }, fetchImpl, auth);
    if (!result.downloadUrl) throw new Error(`Creality Cloud gave no download link for ${file.name}`);
    return String(result.downloadUrl);
  }
  const found = await model(link.id, fetchImpl);
  if (!found) throw new Error('Creality Cloud has no model with this name');
  const result = await api('/api/cxy/v3/model/memberDownload', { modelId: found.group.id, trailType: 1, fileIds: [String(file.id)] }, fetchImpl, auth);
  const urls = Array.isArray(result.downloadUrls) ? result.downloadUrls : [];
  // Only the link for this file (one file is asked; a lone link that names no file is that one):
  // another file's content would be saved under this file's name.
  const one = urls.find((u) => u && String(u.fileId) === String(file.id)) || (urls.length === 1 && urls[0] && urls[0].fileId == null ? urls[0] : null);
  if (!one || !one.url) throw new Error(`Creality Cloud gave no download link for ${file.name}`);
  return String(one.url);
}

/** Add Links: { name, designer, license, image, gallery }, or null when there is no such model. */
async function modelInfo(link, fetchImpl) {
  return fromCreality(await model(link.id, fetchImpl));
}

/** The details panel's details, or null when there is no such model. The files list is left empty when it cannot be read. */
async function modelDetails(link, fetchImpl) {
  const found = await model(link.id, fetchImpl);
  if (!found) return null;
  const files = await modelFiles(found.group.id, fetchImpl).catch(() => []);
  return crealityDetails(found, crealityFiles(found.profiles, files), link.url, link.id);
}

/** For tests: forget the pages read. */
const forgetPages = () => pages.clear();

module.exports = { checkDownload, fileUrl, forgetPages, listFiles, modelDetails, modelInfo, signInError };
