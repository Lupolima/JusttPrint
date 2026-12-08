'use strict';

/**
 * The Creality Cloud sign-in JusttPrint downloads with: one Creality account for the whole server,
 * kept in the crealityAccount setting (never readable through the settings API). Browsers only
 * learn whether it is signed in and as whom; the token stays on the server.
 *
 * Sign-in goes through Creality's account API with the account's email and password, as its website
 * does. Creality does not say how long the sign-in lasts: when its API turns the token down, the
 * account is marked expired (markExpired) until it is signed in again.
 */

const crypto = require('crypto');
const database = require('../core/database');
const { httpsFetch, readLimited, USER_AGENT } = require('./link-import');

const KEY = 'crealityAccount';
const LOGIN = 'https://id.creality.com/api/cxy/account/v2/loginV2';
const TIMEOUT_MS = 20000;

function read() {
  try {
    const row = database.db.prepare('SELECT value FROM settings WHERE key = ?').get(KEY);
    const saved = row && row.value ? JSON.parse(row.value) : null;
    return saved && saved.token ? saved : null;
  } catch (_) {
    return null;
  }
}

function write(saved) {
  if (!saved) database.db.prepare('DELETE FROM settings WHERE key = ?').run(KEY);
  else database.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(saved));
}

/** What a browser may know: signed in or not, and as whom. Never the token. */
function status() {
  const saved = read();
  if (!saved) return { signedIn: false, account: null, name: null, expired: false };
  return { signedIn: true, account: saved.account || null, name: saved.name || null, expired: Boolean(saved.expired) };
}

/** The local time zone in seconds east of UTC, as Creality's website sends it. */
const timezone = () => String(new Date().getTimezoneOffset() * -60);

/** The headers Creality's account API wants (without them it answers "Invalid Parameter"). */
function accountHeaders(deviceId) {
  return {
    'user-agent': USER_AGENT,
    accept: 'application/json',
    'content-type': 'application/json',
    __CXY_APP_ID_: 'creality_account',
    __CXY_PLATFORM_: '2',
    __CXY_APP_VER_: '0.0.1',
    __CXY_OS_VER_: 'not set',
    __CXY_APP_CH_: 'not set',
    __CXY_TIMEZONE_: timezone(),
    __CXY_DUID_: deviceId,
    __CXY_REQUESTID_: crypto.randomUUID(),
    __CXY_OS_LANG_: '0'
  };
}

/**
 * Sign in with `{ account, password }` (the email and password of a Creality account). Answers the
 * status. Creality's own message when it refuses (wrong password, unknown account…).
 */
async function signIn(input, fetchImpl = httpsFetch) {
  const account = String((input && input.account) || '').trim();
  const password = String((input && input.password) || '');
  if (!account) throw new Error('Enter the email of your Creality Cloud account');
  if (!password) throw new Error('Enter your password');
  // One device id per installation, kept with the sign-in (Creality's website keeps one per browser).
  const before = read();
  const deviceId = (before && before.deviceId) || crypto.randomUUID();
  const response = await fetchImpl(LOGIN, {
    method: 'POST',
    headers: accountHeaders(deviceId),
    body: JSON.stringify({ type: 2, account, password }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  const text = (await readLimited(response, 256 * 1024)).toString('utf8');
  let json;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (/Just a moment/i.test(text)) throw new Error('Creality Cloud asked for a browser check and did not answer. Try again later', { cause: error });
    throw new Error(`Creality Cloud answered ${response.status}`, { cause: error });
  }
  const result = (json && json.result) || {};
  const user = result.user_info || result.userInfo || {};
  if (!json || Number(json.code) !== 0 || !result.token || !user.userId) {
    throw new Error(`Creality Cloud did not sign you in${json && json.msg ? `: ${json.msg}` : ''}`);
  }
  write({ account, name: user.nickName || null, userId: String(user.userId), token: String(result.token), deviceId, signedInAt: new Date().toISOString() });
  return status();
}

function signOut() {
  write(null);
  return status();
}

/** Creality turned the sign-in down: show it as expired until it is signed in again. */
function markExpired() {
  const saved = read();
  if (saved && !saved.expired) write({ ...saved, expired: true });
}

/** The headers Creality Cloud wants for a signed-in request, or null when not signed in (or expired). */
function authHeaders() {
  const saved = read();
  if (!saved || saved.expired) return null;
  return { __CXY_TOKEN_: saved.token, __CXY_UID_: saved.userId, __CXY_DUID_: saved.deviceId || 'not set' };
}

module.exports = { authHeaders, markExpired, signIn, signOut, status };
