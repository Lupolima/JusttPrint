'use strict';

/**
 * MakerOnline (makeronline.com) model details, from the API its pages use; no account needed. Its
 * downloads ask for a captcha even in a signed-in browser, so JusttPrint never downloads from it:
 * MakerOnline models are added online, and their files by hand (Add Downloaded Files…).
 */

const TIMEOUT_MS = 20000;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/**
 * A MakerOnline model by its number (its API's `data`), or null when MakerOnline has none.
 * @param {string} id
 * @param {Function} fetchImpl
 */
async function mold(id, fetchImpl) {
  const { readLimited, isBlocked, USER_AGENT } = require('./link-import');
  const response = await fetchImpl(`https://www.makeronline.com/api/mold/detail?id=${encodeURIComponent(id)}`, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const text = (await readLimited(response, MAX_ANSWER_BYTES)).toString('utf8');
  if (isBlocked(response, text)) throw new Error('MakerOnline asked for a browser check and did not answer');
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`MakerOnline answered ${response.status}`);
  let body;
  try {
    body = JSON.parse(text);
  } catch (error) {
    throw new Error('MakerOnline did not answer with model details', { cause: error });
  }
  if (!body || Number(body.code) !== 0 || !body.data || typeof body.data !== 'object' || !body.data.title) return null;
  return body.data;
}

module.exports = { mold };
