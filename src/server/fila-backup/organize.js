'use strict';

/**
 * The queue's "put the models in the collection with the MakerWorld name" setting (`organizar`):
 * models the round has just downloaded go into the library collection with the same name as their
 * MakerWorld collection (ignoring case and extra spaces), made when there is none, but only those in
 * no collection at all: a model the user already put somewhere (a link-only one keeps its
 * collections when its files arrive) is left where it is. Nothing is ever removed.
 * Writes go through the core collection functions; reads are small direct queries, so a round with
 * nothing to add writes nothing and does not count every collection's models.
 */

const collections = require('../../core/collections');
const { hasPartOf } = require('../../core/model-parts');

/** How names are compared: the library's own clean-up (collapsed spaces), any case. @param {unknown} name */
const nameKey = (name) =>
  String(name || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

/**
 * The library models behind these file paths, as the models the library shows: a part (partOf)
 * counts as its model, which is the one "no collection" looks at. Map of id → filePath.
 * @param {import('better-sqlite3').Database} db
 * @param {string[]} filePaths
 */
function shownModels(db, filePaths) {
  const parts = hasPartOf(db);
  const byPath = db.prepare(`SELECT id, filePath${parts ? ', partOf' : ''} FROM models WHERE filePath = ?`);
  const byId = db.prepare('SELECT id, filePath FROM models WHERE id = ?');
  /** @type {Map<number, string>} */
  const found = new Map();
  for (const filePath of filePaths) {
    /** @type {any} */
    let row = byPath.get(filePath);
    if (row && row.partOf) row = byId.get(row.partOf) || row;
    if (row) found.set(row.id, row.filePath);
  }
  return found;
}

/**
 * One transaction: finds (or makes) the collection and adds the models that are in no collection.
 * @param {import('better-sqlite3').Database} db
 * @param {string} name the MakerWorld collection's title
 * @param {string[]} filePaths library file paths (`url::` link-only models too)
 * @param {Date} [now]
 * @returns {{ id: number | null, name: string, created: boolean, added: number, smart: boolean }}
 *   `smart`: the name belongs to a smart collection, so nothing was done. Throws when the library
 *   refuses the name (empty, too long); then nothing is written.
 */
function placeInCollection(db, name, filePaths, now = new Date()) {
  collections.ensureCollectionsSchema(db);
  return db.transaction(() => {
    const wanted = nameKey(name);
    /** @type {{ id: number, name: string, smart_filters: string | null }[]} */
    const rows = /** @type {any} */ (db.prepare('SELECT id, name, smart_filters FROM collections').all());
    const same = rows.filter((row) => nameKey(row.name) === wanted);
    const found = same.find((row) => row.name === String(name).trim()) || same[0] || null;
    if (found && found.smart_filters) return { id: found.id, name: found.name, created: false, added: 0, smart: true };
    const models = shownModels(db, [...new Set(filePaths)]);
    // in this collection or any other: "no collection" is the model's own rows (model-filters.js)
    const inAny = db.prepare('SELECT 1 FROM collection_models WHERE model_id = ? LIMIT 1');
    const missing = [...models].filter(([id]) => !inAny.get(id)).map(([, filePath]) => filePath);
    if (!missing.length) return { id: found ? found.id : null, name: found ? found.name : String(name).trim(), created: false, added: 0, smart: false };
    const target = found || collections.createCollection(db, { name }, now);
    const { added } = collections.addToCollection(db, target.id, missing, now);
    return { id: target.id, name: target.name, created: !found, added, smart: false };
  })();
}

module.exports = { placeInCollection };
