'use strict';

/**
 * What a round of the backup queue calls in the rest of the server: the only file of the queue that
 * knows those functions. Reading goes straight to the function behind the page's action; downloading
 * goes through the registered handler of the action itself, so the queue downloads exactly as the
 * Add Links window and the "Download to library" button do (Upload folder, activity bar, grid refresh).
 * No login, no password, no HTTP.
 */

const database = require('../../core/database');
const collections = require('../../core/collections');
const { ipcMain } = require('../runtime');
const account = require('../makerworld-account');
const siteDetails = require('../site-details');
const { checkLinks } = require('../link-import');
const events = require('../events');
const { placeInCollection } = require('./organize');

/** The caller a handler sees: nobody's browser (progress goes to every browser), no interface language. */
const caller = () => ({ sender: { send() {} }, wsClient: null, user: null, language: null, fromNetwork: false });

/**
 * @param {string} name
 * @param {...any} args
 */
const callHandler = (name, ...args) => {
  const handler = ipcMain._handlers.get(name);
  if (!handler) throw new Error(`a ação ${name} não existe neste servidor`);
  return handler(caller(), ...args);
};

/** @type {import('./round').QueueActions & { resetCaptchaPause(): void }} */
module.exports = {
  accounts: () => account.accounts(),
  activate: (email) => account.activate(email),
  libraryCollections: () => collections.listCollections(database.db),
  collectionModels: (id) => collections.getCollection(database.db, id).models,
  listLinks: (url) => require('../link-lists').listModelLinks(url, { uid: null }),
  checkLinks: (text) => checkLinks(database.db, text),
  // any folder name asks for the download; the files always go to the Upload folder
  importLink: (url) => callHandler('import-model-link', url, { downloadFolder: 'queue' }),
  siteDetails: (url) => siteDetails.getDetails(url, { updateLibrary: false }),
  /** A failure comes back as text, for the round to read the robot check or the daily limit in it. */
  downloadProfiles: async (url) => {
    try {
      return { result: await callHandler('makerworld-download', { url, profileId: 'all' }), error: '' };
    } catch (error) {
      return { result: null, error: String((error && error.message) || error) };
    }
  },
  modelReferences: () => database.db.prepare('SELECT id, filePath FROM models').all(),
  /** The `organizar` setting; open pages redraw their collections when one changed (as ipc/collections.js). */
  placeInCollection: (name, filePaths) => {
    const result = placeInCollection(database.db, name, filePaths);
    if (result.created || result.added) events.broadcast('collections-changed');
    return result;
  },
  /** Creality Cloud's link-only models are downloaded only with its sign-in (creality-account.js). */
  crealitySignedIn: () => Boolean(require('../creality-account').authHeaders()),
  /** Forgets the 30-minute pause that follows a robot check (Run now: a person says it is solved). */
  resetCaptchaPause: () => siteDetails.resetCaptchaPause()
};
