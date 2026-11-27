'use strict';

/**
 * The site's cover for model folders downloaded before it was always saved (site-media.js saves it
 * first and makes it the folder's cover since then). Models whose gallery on the site did not have
 * the cover, or was empty, got no picture of it: some only show the thumbnail drawn from the 3D model.
 *
 * For each model folder of a site model (its download records in site_files, or a library file
 * whose source is the model's link), with the details kept in site_details (the site is not asked
 * again): when the cover is not among the folder's pictures, it is downloaded the same way a
 * download saves it (model-folders.js saveFromSite, the site's hosts, the same size limit), one at
 * a time with a short pause. It becomes the folder's cover only when the folder has no cover, or
 * has the one JusttPrint picked (the first picture, saved from the site); a cover chosen by hand
 * (another picture, or one of one's own) stays, and the picture is only added. Nothing is stored
 * about which covers were chosen by hand, so that is the rule. A cover picture taken out by hand
 * (in the Trash) is not downloaded again.
 *
 * `soSemFotos` leaves out the folders that have any picture (counted, not touched).
 *
 * A dry run by default: it only counts, per case, with a few samples (the site model and the
 * folder's name). Runs in the server (ipc/capas-site.js), reading in small pieces, so the app keeps
 * answering; a second run after applying finds nothing more to do.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const database = require('../core/database');
const { linkKey, parseModelLink } = require('../core/link-import');
const modelFolders = require('./model-folders');
const siteMedia = require('./site-media');

const PAGE = 200;
const GAP_MS = 1500;
const SAMPLES = 10;

/** What each count means (pt-BR: read by whoever runs it). */
const LEGENDA = {
  jaTem: 'a capa do site já está entre as fotos e é a capa da pasta',
  jaTemMasNaoECapa: 'a capa do site já está entre as fotos, mas a capa da pasta é outra (fica)',
  viraCapa: 'ganha a capa do site, que vira a capa da pasta (sem capa, ou com a que o JusttPrint escolheu)',
  viraCapaSemFotos: 'dos que viram capa: a pasta não tinha nenhuma foto (só a miniatura desenhada do 3D)',
  ganhaFotoCapaEscolhidaFica: 'ganha a capa do site no fim das fotos; a capa escolhida à mão fica',
  semDetalhes: 'sem os dados do site guardados',
  semCapaNoSite: 'os dados do site não têm capa',
  enderecoRecusado: 'a capa está num servidor de onde o JusttPrint não baixa',
  pastaSumida: 'a pasta do modelo não existe mais',
  removidaPeloUsuario: 'a capa do site foi para a Lixeira à mão: não volta',
  registradaMasSumiu: 'a capa foi baixada antes, mas o arquivo saiu da pasta: não volta',
  falhouDownload: 'o site não entregou a capa (404, expirou, outro erro): fica para a próxima',
  falhouCapa: 'a foto foi salva, mas não deu para torná-la a capa',
  puladoTemFotos: 'pulado: a pasta já tem fotos (pedido só as pastas sem nenhuma foto)'
};
const TO_DO = ['viraCapa', 'ganhaFotoCapaEscolhidaFica'];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const breathe = () => new Promise((resolve) => setImmediate(resolve));

/** The model folder a downloaded file is in: directly, or in one of its media subfolders. */
function folderOf(filePath) {
  const direct = modelFolders.folderOfFile(filePath);
  if (direct) return direct;
  const dir = path.dirname(String(filePath || ''));
  const isMedia = Object.values(modelFolders.KINDS).some((kind) => kind.dir === path.basename(dir));
  return isMedia ? modelFolders.folderOfFile(dir) : null;
}

/**
 * Model folder -> site model key, in pieces of PAGE rows. Download records first; then files whose
 * source is a site model's link (files added by hand have no download record).
 * @returns {Promise<Map<string, string>>}
 */
async function siteFolders(shouldStop) {
  const db = database.db;
  require('./site-details').siteFilesTable();
  /** @type {Map<string, string>} */
  const found = new Map();
  const add = (filePath, key) => {
    if (!key || String(filePath).startsWith('url::')) return;
    const folder = folderOf(filePath);
    if (folder && !found.has(folder)) found.set(folder, key);
  };
  const files = db.prepare('SELECT rowid AS r, file_path, key FROM site_files WHERE rowid > ? ORDER BY rowid LIMIT ?');
  for (let last = 0; !shouldStop();) {
    const rows = files.all(last, PAGE);
    if (!rows.length) break;
    for (const row of rows) add(row.file_path, row.key);
    last = rows[rows.length - 1].r;
    await breathe();
  }
  const models = db.prepare("SELECT id, filePath, source FROM models WHERE id > ? AND source IS NOT NULL AND source <> '' ORDER BY id LIMIT ?");
  for (let last = 0; !shouldStop();) {
    const rows = models.all(last, PAGE);
    if (!rows.length) break;
    for (const row of rows) add(row.filePath, linkKey(parseModelLink(row.source)));
    last = rows[rows.length - 1].id;
    await breathe();
  }
  return found;
}

/** Paths in the Trash (freedesktop .trashinfo files) of the drive of `folder` and of the home trash, cached per trash. */
function trashedPaths(folder, cache) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dirs = [path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Trash', 'info')];
  try {
    dirs.push(path.join(require('./runtime')._internal.mountTop(folder), `.Trash-${uid}`, 'info'));
  } catch (_) {
    /* no drive top: the home trash only */
  }
  const all = new Set();
  for (const dir of dirs) {
    if (!cache.has(dir)) {
      const paths = new Set();
      let names = [];
      try {
        names = fs.readdirSync(dir).filter((name) => name.endsWith('.trashinfo'));
      } catch (_) {
        /* no trash there */
      }
      for (const name of names) {
        try {
          const line = fs
            .readFileSync(path.join(dir, name), 'utf8')
            .split('\n')
            .find((l) => l.startsWith('Path='));
          if (line) paths.add(decodeURI(line.slice(5).trim()));
        } catch (_) {
          /* unreadable: skipped */
        }
      }
      cache.set(dir, paths);
    }
    for (const p of cache.get(dir)) all.add(p);
  }
  return all;
}

/**
 * The site's cover as a download saves it ({ url, name }): the gallery's copy when the gallery has
 * it (site-media.js mediaOf), else the cover itself.
 */
function coverItem(details) {
  const { cover } = details;
  const same = (item) => siteMedia.sameImage(item.url, cover);
  return siteMedia.mediaOf(details).find(same) || siteMedia.mediaOf({ cover, pictures: [] }).find(same) || { url: cover, name: null };
}

/**
 * What to do for one folder: { kind, item?, site?, empty? } (kind is a LEGENDA key).
 * @param {string} folder
 * @param {string} key
 * @param {Map<string, Set<string>>} trashCache
 */
function decide(folder, key, trashCache) {
  const db = database.db;
  if (!fs.existsSync(folder)) return { kind: 'pastaSumida' };
  const row = db.prepare('SELECT data FROM site_details WHERE key = ?').get(key);
  if (!row) return { kind: 'semDetalhes' };
  let data;
  try {
    data = JSON.parse(row.data);
  } catch (_) {
    return { kind: 'semDetalhes' };
  }
  if (!data || typeof data.cover !== 'string' || !data.cover) return { kind: 'semCapaNoSite' };
  const details = { cover: data.cover, pictures: data.pictures, pictureFiles: data.pictureFiles };
  const item = coverItem(details);
  const media = modelFolders.getMedia(folder);
  const names = new Set(media.image.map((file) => file.name));
  const isCover = (name) => (media.cover === name ? 'jaTem' : 'jaTemMasNaoECapa');

  // Already saved (another size or query string counts as the same picture), or a picture of that name.
  const sources = db.prepare("SELECT url, file_name FROM model_folder_sources WHERE folder = ? AND file_name LIKE 'image/%'").all(folder);
  const saved = sources.find((s) => siteMedia.sameImage(s.url, data.cover) || siteMedia.sameImage(s.url, item.url));
  if (saved) {
    const name = saved.file_name.slice('image/'.length);
    return { kind: names.has(name) ? isCover(name) : 'registradaMasSumiu' };
  }
  if (item.name && names.has(item.name)) return { kind: isCover(item.name) };
  if (item.name && trashedPaths(folder, trashCache).has(path.join(folder, 'image', item.name))) return { kind: 'removidaPeloUsuario' };

  const site = key.split(':')[0];
  if (!siteMedia.allowedHost(site)(item.url)) return { kind: 'enderecoRecusado' };

  // The cover JusttPrint picks (model-folders.js coverIfNone): the first picture, by name. Only
  // such a cover saved from the site counts as not chosen by hand.
  const fromSite = new Set(sources.map((s) => s.file_name.slice('image/'.length)));
  const first = media.image.find((file) => modelFolders.COVER_TYPES.has(path.extname(file.name).toLowerCase()));
  const picked = !media.cover || (fromSite.has(media.cover) && first && first.name === media.cover);
  return { kind: picked ? 'viraCapa' : 'ganhaFotoCapaEscolhidaFica', item, site, empty: media.image.length === 0 };
}

/** The library id of a model file in the folder (for the samples), or null. */
function modelIdOf(folder) {
  const [from, to] = modelFolders.folderRange(folder);
  const row = database.db.prepare("SELECT id FROM models WHERE filePath >= ? AND filePath < ? AND filePath NOT LIKE '%::%' ORDER BY id LIMIT 1").get(from, to);
  return row ? row.id : null;
}

/**
 * Count (dry run) or put the missing site covers. Answers { aplicar, soSemFotos, pastas, aFazer,
 * contagens, amostras, legenda, parado }.
 * @param {{ aplicar?: boolean, soSemFotos?: boolean, fetchImpl?: Function | null, resize?: Function | null, gapMs?: number, shouldStop?: () => boolean, onProgress?: (progress: { pastas: number, vistas: number, contagens: Record<string, number> }) => void }} [options]
 */
async function run({
  aplicar = false,
  soSemFotos = false,
  fetchImpl = null,
  resize = null,
  gapMs = GAP_MS,
  shouldStop = () => false,
  onProgress = () => {}
} = {}) {
  /** @type {Record<string, number>} */
  const contagens = {};
  /** @type {Record<string, any[]>} */
  const amostras = {};
  const count = (kind, folder, key, extra = {}) => {
    contagens[kind] = (contagens[kind] || 0) + 1;
    const list = (amostras[kind] = amostras[kind] || []);
    if (list.length < SAMPLES) list.push({ modelo: key, id: modelIdOf(folder), pasta: path.basename(folder), ...extra });
  };
  const folders = await siteFolders(shouldStop);
  onProgress({ pastas: folders.size, vistas: 0, contagens: {} });
  const trashCache = new Map();
  const events = require('./events');
  let changed = false;
  let downloaded = false;
  let seen = 0;
  for (const [folder, key] of folders) {
    if (shouldStop()) break;
    if (++seen % 20 === 0) {
      onProgress({ pastas: folders.size, vistas: seen, contagens: { ...contagens } });
      await breathe();
    }
    const plan = decide(folder, key, trashCache);
    if (soSemFotos && TO_DO.includes(plan.kind) && !plan.empty) plan.kind = 'puladoTemFotos';
    if (!aplicar || !TO_DO.includes(plan.kind)) {
      count(plan.kind, folder, key);
      if (plan.kind === 'viraCapa' && plan.empty) count('viraCapaSemFotos', folder, key);
      continue;
    }
    // One download at a time, spaced out (the site's picture servers).
    if (downloaded) await pause(gapMs);
    downloaded = true;
    let name;
    try {
      name = await modelFolders.saveFromSite(folder, plan.item.url, plan.item.name, {
        fetchImpl,
        allowedHost: siteMedia.allowedHost(plan.site),
        maxBytes: siteMedia.MAX_FILE_BYTES,
        kind: 'image'
      });
    } catch (error) {
      count('falhouDownload', folder, key, { erro: String(error.message || error).slice(0, 200) });
      continue;
    }
    if (!name) {
      // Saved meanwhile (a download of the same model): nothing to do.
      count('jaTemMasNaoECapa', folder, key);
      continue;
    }
    changed = true;
    if (plan.kind === 'viraCapa') {
      try {
        await modelFolders.setCover(folder, name, { resize });
      } catch (error) {
        count('falhouCapa', folder, key, { erro: String(error.message || error).slice(0, 200) });
        continue;
      }
      if (plan.empty) count('viraCapaSemFotos', folder, key);
    } else {
      events.broadcast('folder-changed', { path: folder });
    }
    count(plan.kind, folder, key);
  }
  if (changed) events.broadcast('refresh-grid');
  onProgress({ pastas: folders.size, vistas: seen, contagens: { ...contagens } });
  const aFazer = TO_DO.reduce((sum, kind) => sum + (contagens[kind] || 0), 0);
  return { aplicar, soSemFotos, pastas: folders.size, aFazer, contagens, amostras, legenda: LEGENDA, parado: shouldStop() };
}

/** @typedef {{ estado: string, aplicar: boolean, soSemFotos: boolean, inicio: string, fim: string | null, resultado: any, erro: string | null, parar: boolean, progresso: any }} Job */
/** @type {Job | null} */
let job = null;

/** The background run's state: { estado: 'nunca' | 'rodando' | 'pronto' | 'erro', aplicar, soSemFotos, inicio, fim, progresso, resultado, erro }. */
function status() {
  if (!job) return { estado: 'nunca' };
  const { parar: _parar, ...shown } = job;
  return shown;
}

/**
 * Start a run in the background (the API answers at once; status() reads it). One at a time.
 * @param {{ aplicar?: boolean, soSemFotos?: boolean }} [request]
 * @param {{ fetchImpl?: Function | null, resize?: Function | null, gapMs?: number }} [deps]
 */
function start(request = {}, deps = {}) {
  if (job && job.estado === 'rodando') return { jaRodando: true, ...status() };
  const aplicar = !!(request && request.aplicar === true);
  const soSemFotos = !!(request && request.soSemFotos === true);
  /** @type {Job} */
  const current = {
    estado: 'rodando',
    aplicar,
    soSemFotos,
    inicio: new Date().toISOString(),
    fim: null,
    resultado: null,
    erro: null,
    parar: false,
    progresso: null
  };
  job = current;
  run({ ...deps, aplicar, soSemFotos, shouldStop: () => current.parar, onProgress: (progress) => (current.progresso = progress) })
    .then((resultado) => {
      current.resultado = resultado;
      current.estado = 'pronto';
    })
    .catch((error) => {
      current.erro = String((error && error.message) || error);
      current.estado = 'erro';
    })
    .finally(() => {
      current.fim = new Date().toISOString();
      console.log(`[Capas do site] ${current.aplicar ? 'aplicar' : 'simulação'}: ${current.estado}`);
    });
  return status();
}

/** Stop a run: the folder in progress finishes. */
function stop() {
  if (!job || job.estado !== 'rodando') return { semRodada: true };
  job.parar = true;
  return { parando: true };
}

module.exports = { LEGENDA, run, start, status, stop };
