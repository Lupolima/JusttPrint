'use strict';

/**
 * One round of the backup queue: downloads, slowly, the files of the MakerWorld models in the queued
 * collections (in list order), completes the ones left half-downloaded, then the library's link-only
 * MakerWorld models. Same behaviour as the external script it replaces (the cited `script:N` lines);
 * the only deviations are marked "Deviation".
 *
 * Everything outside is injected: the database, the actions that read and download, the clock,
 * the log, the estado.json writer and the stop question, so tests run with fakes and no network.
 * Times in the state, the panel and the account use are seconds since 1970 (as estado.json).
 */

const tables = require('./tables');
const { logStamp } = require('./schedule');
const { parseListLink } = require('../../core/link-import');

const BETWEEN_MODELS_MS = 90_000;
const IMPORT_TIMEOUT_MS = 900_000;
const COMPLETE_TIMEOUT_MS = 1_800_000;
/** Answers that end the round (or switch account first, for the limit). */
const STOP = ['daily download limit', 'not a robot'];
const LIMIT = 'daily download limit';
const ROBOT = 'not a robot';
const SIGNIN_EXPIRED = 'sign-in has expired';
/** What importLink says when the MakerWorld sign-in is missing or was refused. */
const SIGN_IN = 'sign in to MakerWorld';
const NO_PROFILE = 'no print profile';
/** What importLink says when Creality Cloud's sign-in is missing or expired, or it asks to wait (creality.js). */
const CREALITY_STOP = ['Sign in to Creality Cloud', 'Creality Cloud sign-in expired', 'it limits downloads'];
/** What importLink says for a paid Creality Cloud model (creality.js checkDownload). */
const CREALITY_PAID = 'Creality Cloud model is paid';

/**
 * @typedef {{
 *   accounts(): any, activate(account: string): any,
 *   libraryCollections(): any, collectionModels(id: any): any,
 *   listLinks(url: string): Promise<{ title?: string, links?: string[] } | null>,
 *   checkLinks(text: string): any,
 *   importLink(url: string): Promise<{ status?: string, warning?: string | null, saved?: string[], name?: string | null, filePath?: string | null } | null>,
 *   siteDetails(url: string): Promise<{ details?: { profiles?: unknown[] }, downloads?: unknown[] } | null>,
 *   downloadProfiles(url: string): Promise<{ result: { saved?: string[], warning?: string | null, signIn?: boolean, error?: string } | null, error?: string } | null>,
 *   modelReferences(): any,
 *   placeInCollection(name: string, filePaths: string[]): any,
 *   crealitySignedIn?(): any
 * }} QueueActions  accounts → [{ account, name, active }]; libraryCollections → [{ id, name, smart }];
 *   collectionModels → [{ filePath, source }]; checkLinks → { links: [{ url, existing: { filePath } | null }] };
 *   modelReferences → [{ id, filePath }]; placeInCollection → { name, created, added, smart } (organize.js);
 *   crealitySignedIn → whether Creality Cloud downloads can be tried (without it, they are not).
 *   Any of them may answer directly or with a promise.
 * @typedef {{ now(): number, sleep(ms: number, signal?: AbortSignal): Promise<void> }} QueueClock
 *   `sleep` with a signal: once aborted, the timer is dropped (the promise may never settle).
 * @typedef {'fim' | 'limite' | 'verificacao' | 'parada' | 'erro'} RoundEndName
 */

/** How the round ends early (the script's sys.exit): not an error. */
class RoundEnd {
  /** @param {RoundEndName} fim */
  constructor(fim) {
    this.fim = fim;
  }
}

/**
 * The model number in a MakerWorld link (with or without a language), or null (script:192-196).
 * @param {string | null | undefined} text
 * @returns {string | null}
 */
function modelNumber(text) {
  const found = /makerworld\.com\/(?:[a-z-]+\/)?models\/(\d+)/.exec(text || '');
  return found ? found[1] : null;
}

/** "Same model" is compared by number; a link without one by its text. @param {string} link */
const keyOf = (link) => modelNumber(link) ?? link;

/**
 * The name of a MakerWorld collection, for the `organizar` setting: from a MakerWorld collection link
 * (its type, not the title's text) whose title (link-lists.js) is 'Collection "<name>"', with or
 * without ' by <creator>'. Otherwise why not: a designer's list or another site ("Models by …"), or a
 * collection MakerWorld gave no title for (the stand-in "MakerWorld collection" would join them all).
 * @param {string} link @param {string} title
 * @returns {{ name: string } | { why: 'tipo' | 'sem nome' }}
 */
function makerWorldCollectionName(link, title) {
  const list = parseListLink(link);
  if (!list || list.site !== 'makerworld' || list.kind !== 'collection') return { why: 'tipo' };
  const start = 'Collection "'.length;
  const text = String(title || '');
  const end = !text.startsWith('Collection "') ? -1 : text.includes('" by ') ? text.lastIndexOf('" by ') : text.endsWith('"') ? text.length - 1 : -1;
  const name = end >= start ? text.slice(start, end).trim() : '';
  return name ? { name } : { why: 'sem nome' };
}

/** @param {string} text */
const isLoginText = (text) => text.includes(SIGNIN_EXPIRED) || text.includes(SIGN_IN);

/**
 * @param {{ db: import('better-sqlite3').Database, actions: QueueActions, clock: QueueClock,
 *           log: (line: string) => void, writeStateFile: (state: object) => void,
 *           shouldStop: () => null | 'janela' | 'pedido' | 'servidor' }} deps
 *   `log` gets whole lines, already stamped with the saved zone's time. `shouldStop` must be a pure
 *   question (asking does not clear the request): it is asked before each model and before each wait.
 *   `writeStateFile` may fail: the round goes on (the database row is the reference).
 * @returns {Promise<{ fim: RoundEndName, baixados: number, hung: Promise<unknown> | null }>}
 *   `hung`: a download abandoned by its time limit, still running; settles (never rejects) when it ends.
 */
async function runRound({ db, actions, clock, log, writeStateFile, shouldStop }) {
  const seconds = () => Math.floor(clock.now() / 1000);
  // Settings, lists and account use are read once, at the start of body(): changes saved during the
  // round count from the next one. Until then (and if reading fails) these are the empty defaults.
  /** @type {string | null} */
  let fuso = null;
  let organizar = false;
  /** @type {{ colecoes: string[] }} */
  let lists = { colecoes: [] };
  /** @type {Record<string, number>} */
  let use = {};
  let soStl = new Set();
  let ignored = new Set();
  /** @param {string} text */
  const say = (text) => log(`${logStamp(clock.now(), fuso)} ${text}`);

  // What estado.json holds; until the round has news it keeps the last round's (as the script did).
  /** @type {{ situacao: string, link: string, quando: number, conta: string, motivo?: string, mensagem?: string }} */
  let fileState = { situacao: 'conferindo', link: '', quando: seconds(), conta: '' };
  /** The panel the page draws (script:53). @type {any} */
  const painel = { situacao: 'conferindo', inicio: seconds(), colecoes: [], links: null, baixados: 0, ultimo: null, link: '' };
  let baixados = 0;
  /** @type {{ account: string, name: string } | null} */
  let current = null;
  /** Accounts that hit the limit (or had no sign-in) in this round. */
  const exhausted = new Set();
  let sawLimit = false;
  /** @type {Promise<unknown> | null} */
  let hung = null;
  /** The queued collections the site could not list in this round, in list order. @type {{ link: string, erro: string, error: unknown }[]} */
  const unreadable = [];

  /** The file is a copy for scripts outside; failing to write it never stops the round. @param {boolean} ocupado */
  const writeFile = (ocupado) => {
    const { motivo, mensagem, ...rest } = fileState;
    try {
      writeStateFile({ ...rest, ocupado, ...(motivo ? { motivo } : {}), ...(mensagem ? { mensagem } : {}) });
    } catch (error) {
      console.error('[Fila] não consegui gravar o estado.json:', error);
    }
  };

  /** publicar() (script:57-67): the panel only, whole. @param {object} [changes] */
  const publish = (changes = {}) => {
    Object.assign(painel, changes);
    painel.quando = seconds();
    tables.writeState(db, { painel, quando: fileState.quando });
  };

  /** estado() (script:70-79): estado.json, the state row and the panel. @param {string} situacao @param {string} [link] @param {{ motivo?: string, mensagem?: string }} [extra] */
  const setState = (situacao, link = '', extra = {}) => {
    fileState = { situacao, link, quando: seconds(), conta: (current && current.name) || '', ...extra };
    painel.situacao = situacao;
    painel.link = link;
    painel.quando = seconds();
    const { quando, conta } = fileState;
    try {
      tables.writeState(db, { situacao, link, quando, conta, motivo: extra.motivo ?? null, mensagem: extra.mensagem ?? null, painel });
    } finally {
      writeFile(false); // even when the database fails, the file says what happened
    }
  };

  /** @param {string} account */
  const noteUse = (account) => {
    use[account] = seconds();
    tables.noteAccountUse(db, account, use[account]);
  };

  /** A stop seen by wait(), kept for the next checkStop(). @type {null | 'janela' | 'pedido' | 'servidor'} */
  let stopAsked = null;

  /** Before each model (pending, half-downloaded, link-only) and each queued collection, never in the middle of one. */
  const checkStop = () => {
    const why = stopAsked || shouldStop();
    if (!why) return;
    say(`parei: ${why} (${baixados} baixados nesta rodada)`);
    setState('parada', '', { motivo: why });
    throw new RoundEnd('parada');
  };

  /** 90 s after each attempt that did not end the round (script:284, :341); skipped when a stop is already asked. */
  const wait = async () => {
    stopAsked = stopAsked || shouldStop();
    if (!stopAsked) await clock.sleep(BETWEEN_MODELS_MS);
  };

  /**
   * Runs one download with em_andamento/ocupado around it and a time limit. Deviation (V6): past the
   * limit the round ends in "erro" and the download, which cannot be cancelled, is handed back as `hung`.
   * @template T
   * @param {string} link
   * @param {number} limitMs
   * @param {() => T | Promise<T>} call
   * @returns {Promise<T>}
   */
  const download = async (link, limitMs, call) => {
    tables.writeState(db, { emAndamento: { link, desde: seconds() }, quando: fileState.quando });
    writeFile(true);
    const work = Promise.resolve().then(call);
    const cancel = new AbortController();
    const timedOut = Symbol('timed out');
    const timer = clock.sleep(limitMs, cancel.signal).then(() => timedOut);
    /** @type {any} */
    let answer;
    try {
      answer = await Promise.race([work, timer]);
    } catch (error) {
      tables.writeState(db, { emAndamento: null, quando: fileState.quando });
      throw error;
    } finally {
      cancel.abort();
    }
    if (answer === timedOut) {
      // The state row exists by now; the database object may have been replaced, so a failure here is ignored.
      const finished = () => {
        try {
          tables.writeState(db, { emAndamento: null });
        } catch {
          /* the next start clears it */
        }
      };
      hung = work.then(finished, finished);
      throw new Error(`o download de ${link} passou de ${limitMs / 60000} min e foi abandonado; a fila só volta quando ele terminar ou o servidor reiniciar`);
    }
    tables.writeState(db, { emAndamento: null, quando: fileState.quando });
    writeFile(false);
    return answer;
  };

  /**
   * The active account hit the limit: activate the saved one the queue used longest ago (never used
   * first; ties keep the list order) among those not exhausted in this round (script:160-176).
   * @returns {Promise<boolean>} whether it switched
   */
  const switchAccount = async () => {
    if (current) exhausted.add(current.account);
    const free = ((await actions.accounts()) || [])
      .filter((/** @type {any} */ c) => c.account && !exhausted.has(c.account))
      .sort((/** @type {any} */ a, /** @type {any} */ b) => (use[a.account] || 0) - (use[b.account] || 0));
    if (!free.length) return false;
    const before = (current && current.name) || '?';
    await actions.activate(free[0].account);
    current = free[0];
    noteUse(free[0].account);
    say(`limite diário na conta ${before}: troquei para ${free[0].name}`);
    return true;
  };

  /**
   * An answer that stops downloads (script:179-189): limit or missing sign-in → switch account and
   * return (to try the same model again); robot check, or no account left → end the round.
   * Deviation (V5): the sign-in answers really switch, and the stop says motivo "login" when no
   * account in this round hit the real limit.
   * @param {string} aviso
   * @param {string} link
   * @param {boolean} login
   */
  const stopOrSwitch = async (aviso, link, login) => {
    const limit = aviso.includes(LIMIT);
    if (limit) sawLimit = true;
    if ((limit || login) && (await switchAccount())) return;
    say(`PAREI (${baixados} baixados nesta rodada): ${aviso.slice(0, 120)}`);
    // the Portuguese model page: its Download button shows the robot check
    const page = link.replace('makerworld.com/en/', 'makerworld.com/pt/');
    if (aviso.includes(ROBOT)) {
      setState('verificacao', page);
      throw new RoundEnd('verificacao');
    }
    setState('limite', page, { motivo: login && !sawLimit ? 'login' : 'limite' });
    throw new RoundEnd('limite');
  };

  // The library's own collections (script:202-230): per model number, how many are still link-only.
  /** @type {any[]} */
  const minhas = [];
  /** @type {Map<any, Set<string>>} */
  const idsOfLine = new Map();
  /** @type {Map<string, any[]>} */
  const linesOfModel = new Map();
  /** (collection, model) pairs that already lost their "missing" in this round. */
  const counted = new Set();

  /** A model arrived (or is STL-only): one less missing in each library collection that has it (script:233-245). @param {string} link @param {boolean} stl */
  const mark = (link, stl) => {
    const number = modelNumber(link);
    const lines = (number && linesOfModel.get(number)) || [];
    for (const linha of lines) {
      const key = `${linha.id}\n${number}`;
      if (counted.has(key)) continue;
      counted.add(key);
      linha.faltam = Math.max(0, linha.faltam - 1);
      if (stl) linha.so_stl.push(link);
    }
    if (lines.length) publish({ minhas });
  };

  /**
   * What was downloaded in the queued collection being worked on (`organizar`): the link and the main
   * file the download answered (null when it gave none). Null outside that loop.
   * @type {{ link: string, filePath: string | null }[] | null}
   */
  let justDownloaded = null;

  /**
   * One model through the Add Links action (script:248-284). `conta`: the panel line that loses a
   * "missing" when it arrives. Answers what importLink answered.
   * @param {string} link
   * @param {any} conta
   */
  const downloadLink = async (link, conta) => {
    checkStop();
    /** @type {any} */
    let r;
    for (;;) {
      r = (await download(link, IMPORT_TIMEOUT_MS, () => actions.importLink(link))) || {};
      const aviso = r.warning || '';
      if (r.status === 'downloaded') {
        // even with a warning (profiles missing): it counts, and the next model switches account if needed
        baixados += 1;
        if (justDownloaded) justDownloaded.push({ link, filePath: typeof r.filePath === 'string' && r.filePath ? r.filePath : null });
        // a Creality Cloud model (no MakerWorld number) is not a use of the MakerWorld account
        if (current && modelNumber(link)) noteUse(current.account);
        conta.faltam = Math.max(0, conta.faltam - 1);
        if ('sem_colecao' in conta && !linesOfModel.has(/** @type {string} */ (modelNumber(link)))) conta.sem_colecao = Math.max(0, conta.sem_colecao - 1);
        mark(link, false);
        const saved = r.saved && r.saved.length ? r.saved : [r.name || '?'];
        painel.baixados = baixados;
        painel.ultimo = { link, nome: saved[0], quando: seconds() };
        setState('baixando');
        say(`baixado ${link} → ${saved.join(', ')}`);
      } else if (modelNumber(link) && (STOP.some((text) => aviso.includes(text)) || isLoginText(aviso))) {
        await stopOrSwitch(aviso, link, isLoginText(aviso));
        continue; // the same model, on the new account, right away
      } else if (modelNumber(link) && aviso.includes(NO_PROFILE)) {
        // (MakerWorld's answers only: a Creality Cloud model never switches its accounts nor is STL-only)
        // Deviation (V7): the list lives in the database now, not in a file
        say(`só STL (baixar à mão no navegador; anotado na lista Só STL): ${link}`);
        tables.addSoStl(db, link, clock.now());
        soStl.add(keyOf(link));
        conta.faltam = Math.max(0, conta.faltam - 1);
        conta.so_stl.push(link);
        mark(link, true);
        publish();
      } else {
        say(`outro resultado ${link} ${r.status} ${aviso.slice(0, 150)}`);
      }
      break;
    }
    await wait();
    return r;
  };

  /**
   * A model with files but missing profiles (the limit or the robot check came in the middle of it):
   * only the missing profiles, through the "Download to library" action (script:315-341).
   * @param {string} link
   */
  const completeModel = async (link) => {
    checkStop();
    const d = (await actions.siteDetails(link)) || {};
    const profiles = ((d.details || {}).profiles || []).length;
    const have = (d.downloads || []).length;
    if (have >= profiles) return; // complete: no wait
    say(`completando ${link}: ${have} de ${profiles} perfis`);
    let aviso = '';
    for (;;) {
      const answer = (await download(link, COMPLETE_TIMEOUT_MS, () => actions.downloadProfiles(link))) || { result: null };
      const r = answer.result || {};
      const login = r.signIn === true || isLoginText(answer.error || '');
      aviso = answer.error || r.warning || (r.signIn ? r.error || 'login do MakerWorld vencido' : '') || '';
      if (r.saved && r.saved.length) {
        baixados += 1;
        if (current) noteUse(current.account);
        setState('baixando');
        say(`  + ${r.saved.length} perfis`);
      }
      if (!(STOP.some((text) => aviso.includes(text)) || login)) break;
      await stopOrSwitch(aviso, link, login);
    }
    if (aviso) say(`  aviso: ${aviso.slice(0, 150)}`);
    await wait();
  };

  /**
   * The `organizar` setting: the models this round downloaded for a queued collection go into the
   * library collection with its name, if they are in no collection (organize.js). Models that were
   * already in the library, or only got missing profiles, are left as they are. The path is the main
   * file the download answered: looking the link up again could find an older file with that link
   * as its source. Never throws: a failure is logged and the round goes on. No stop is
   * checked inside it, so a collection is never written half.
   * Only a MakerWorld collection with its real name (makerWorldCollectionName); others are logged.
   * A list line with a destination ("link -> Name") goes into that collection, whatever the list is.
   * @param {any} conta the panel line
   * @param {string} title the list's title, as link-lists.js gives it
   * @param {string | null} destino the collection named in the list line
   * @param {{ link: string, filePath: string | null }[]} downloaded what was downloaded for it in this round
   */
  const organize = async (conta, title, destino, downloaded) => {
    conta.organizados = 0;
    if (!downloaded.length) return; // nothing new: nothing to read, write or say
    try {
      const found = destino ? { name: destino } : makerWorldCollectionName(conta.link, title);
      if (!('name' in found)) {
        const why = found.why === 'tipo' ? 'não é uma coleção do MakerWorld' : 'o MakerWorld não deu o nome da coleção';
        say(`${conta.titulo}: ${why}; os modelos não foram colocados em coleção`);
        return;
      }
      for (const { link } of downloaded.filter((d) => !d.filePath))
        say(`${conta.titulo}: ${link} foi baixado sem o caminho do arquivo; não foi colocado em coleção`);
      const paths = [...new Set(downloaded.map((d) => d.filePath).filter((p) => p !== null))];
      if (!paths.length) return;
      const r = (await actions.placeInCollection(found.name, paths)) || {};
      conta.organizados = Number(r.added) || 0;
      publish();
      if (r.smart) say(`${conta.titulo}: o nome é de uma coleção inteligente; os modelos não foram colocados nela`);
      else if (conta.organizados) say(`${r.name || found.name}: ${conta.organizados} modelos colocados na coleção${r.created ? ' (coleção criada)' : ''}`);
    } catch (error) {
      const mensagem = String((error && /** @type {any} */ (error).message) || error);
      console.error(`[Fila] não consegui colocar os modelos de ${conta.titulo} na coleção:`, mensagem);
      try {
        say(`${conta.titulo}: não consegui colocar os modelos na coleção: ${mensagem}`);
      } catch {
        /* the server log above has it */
      }
    }
  };

  /** The whole round; ends early by throwing RoundEnd. */
  const body = async () => {
    ({ fuso, organizar } = tables.readConfig(db));
    const read = tables.readLists(db);
    lists = read;
    use = tables.readAccountUse(db);
    soStl = new Set(read.soStl.map(keyOf));
    ignored = new Set(read.ignorar.map((item) => keyOf(item.link))); // Deviation (V3): also skips pending ones
    const previous = tables.readState(db);
    if (previous) {
      const { situacao, link, quando, conta, motivo, mensagem } = previous;
      fileState = { situacao, link, quando, conta, motivo, mensagem };
    }

    current = ((await actions.accounts()) || []).find((/** @type {any} */ c) => c.active) || null;

    for (const col of (await actions.libraryCollections()) || []) {
      if (col.smart) continue;
      /** @type {Set<string>} */
      const all = new Set();
      /** @type {Map<string, string>} */
      const linkOnly = new Map();
      for (const m of (await actions.collectionModels(col.id)) || []) {
        const filePath = String(m.filePath || '');
        const number = modelNumber(filePath) || modelNumber(String(m.source || ''));
        if (!number) continue;
        all.add(number);
        if (filePath.startsWith('url::')) linkOnly.set(number, filePath.slice('url::'.length));
      }
      if (!all.size) continue;
      const linha = {
        titulo: col.name || '?',
        id: col.id,
        total: all.size,
        faltam: [...linkOnly.keys()].filter((n) => !soStl.has(n) && !ignored.has(n)).length,
        so_stl: [...linkOnly].filter(([n]) => soStl.has(n)).map(([, link]) => link)
      };
      minhas.push(linha);
      idsOfLine.set(col.id, all);
      for (const n of all) linesOfModel.set(n, [...(linesOfModel.get(n) || []), linha]);
    }
    minhas.sort((a, b) => {
      const x = a.titulo.toLowerCase();
      const y = b.titulo.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
    publish({ minhas });

    // The queued collections, in list order (script:287-341).
    for (const linhaDaLista of lists.colecoes) {
      checkStop();
      const { link: colecao, destino } = tables.parseCollectionLine(linhaDaLista);
      /** @type {{ title?: string, links?: string[] }} */
      let lista;
      try {
        lista = (await actions.listLinks(colecao)) || {};
      } catch (error) {
        // Only reading the list from the site is caught: a collection it cannot list (private, all its
        // models hidden, gone, a network hiccup) is said once and skipped. Anything after this (the
        // database, a download, the limit, the robot check, a stop) still ends the round as before.
        const erro = String((error && /** @type {any} */ (error).message) || error);
        unreadable.push({ link: colecao, erro, error });
        say(`${colecao}: não consegui ler a coleção, pulei: ${erro}`);
        painel.colecoes.push({ titulo: colecao, link: colecao, total: 0, faltam: 0, so_stl: [], erro });
        publish();
        continue;
      }
      const links = lista.links || [];
      const seen = ((await actions.checkLinks(links.join('\n'))) || {}).links || [];
      const hasFile = (/** @type {any} */ v) => !!(v.existing && !String(v.existing.filePath).startsWith('url::'));
      const pending = seen
        .filter((/** @type {any} */ v) => !hasFile(v) && !soStl.has(keyOf(v.url)) && !ignored.has(keyOf(v.url)))
        .map((/** @type {any} */ v) => v.url);
      const rawTitle = lista.title || colecao;
      // 'Collection "Exemplo" by Fulano' → 'Exemplo'
      const titulo =
        rawTitle.startsWith('Collection "') && rawTitle.includes('" by ') ? rawTitle.slice('Collection "'.length, rawTitle.lastIndexOf('" by ')) : rawTitle;
      /** @type {any} */
      const conta = {
        titulo,
        link: colecao,
        total: links.length,
        faltam: pending.length,
        so_stl: seen.filter((/** @type {any} */ v) => !hasFile(v) && soStl.has(keyOf(v.url))).map((/** @type {any} */ v) => v.url)
      };
      const numbers = new Set(links.map(modelNumber).filter(Boolean));
      for (const linha of minhas) {
        const ids = /** @type {Set<string>} */ (idsOfLine.get(linha.id));
        if (numbers.size && [...numbers].every((n) => ids.has(/** @type {string} */ (n)))) {
          conta.coberta_por = linha.titulo;
          break;
        }
      }
      painel.colecoes.push(conta);
      publish({ situacao: pending.length ? 'baixando' : 'conferindo' });
      if (pending.length) say(`${rawTitle}: ${pending.length} de ${links.length} sem arquivo`);
      justDownloaded = [];
      try {
        for (const link of pending) await downloadLink(link, conta);
        for (const v of seen) {
          if (!hasFile(v) || ignored.has(keyOf(v.url)) || soStl.has(keyOf(v.url))) continue;
          await completeModel(v.url);
        }
      } finally {
        // also when the round ends in this collection (limit, robot check, stop): what it downloaded goes in
        const downloaded = justDownloaded;
        justDownloaded = null;
        if (organizar) await organize(conta, rawTitle, destino, downloaded);
      }
    }

    // None could be listed (no internet, the site down): the round ends in "erro", as when the first one failed.
    if (unreadable.length && unreadable.length === lists.colecoes.length) throw unreadable[0].error;

    // The library's link-only MakerWorld models, from any collection or none (script:345-369).
    /** @type {string[]} */
    const online = [];
    /** @type {string[]} */
    const onlineStl = [];
    // And, with a Creality Cloud sign-in, its link-only models (after MakerWorld's; Add Links downloads them).
    /** @type {string[]} */
    const creality = [];
    const withCreality = actions.crealitySignedIn ? Boolean(await actions.crealitySignedIn()) : false;
    for (const m of (await actions.modelReferences()) || []) {
      const filePath = String(m.filePath || '');
      if (!filePath.startsWith('url::')) continue;
      const link = filePath.slice('url::'.length);
      if (withCreality && /^https:\/\/www\.crealitycloud\.com\//.test(link)) {
        if (!ignored.has(keyOf(link))) creality.push(link);
        continue;
      }
      if (!filePath.includes('makerworld.com')) continue;
      if (soStl.has(keyOf(link))) onlineStl.push(link);
      else if (!ignored.has(keyOf(link))) online.push(link);
    }
    if (online.length) say(`biblioteca: ${online.length} modelos do MakerWorld só como link`);
    if (creality.length) say(`biblioteca: ${creality.length} modelos do Creality Cloud só como link`);
    const linksLine = {
      total: online.length + onlineStl.length + creality.length,
      faltam: online.length + creality.length,
      so_stl: onlineStl,
      sem_colecao: online.filter((link) => !linesOfModel.has(/** @type {string} */ (modelNumber(link)))).length + creality.length
    };
    publish({ links: linksLine });
    for (const link of online) await downloadLink(link, linksLine);
    for (const link of creality) {
      const aviso = String((await downloadLink(link, linksLine)).warning || '');
      // A paid model is bought on the site: into the ignored list, so the next rounds do not try it again.
      if (aviso.includes(CREALITY_PAID)) {
        tables.addIgnored(db, link, 'pago no Creality Cloud');
        say(`Creality Cloud: ${link} é pago; anotado na lista de links ignorados`);
      }
      // Without a valid sign-in, or when Creality asks to wait, the next ones would get the same answer.
      if (CREALITY_STOP.some((text) => aviso.includes(text))) {
        say(`Creality Cloud: parei os modelos do Creality nesta rodada: ${aviso.slice(0, 150)}`);
        break;
      }
    }
  };

  try {
    await body();
    if (unreadable.length) {
      const n = unreadable.length;
      say(
        `${n === 1 ? '1 coleção da lista não pôde ser lida' : `${n} coleções da lista não puderam ser lidas`}; as outras e os links da biblioteca estão com arquivo (${baixados} baixados nesta rodada)`
      );
      // Kept short: it goes to estado.json and the state row; the page shows each error from the panel.
      setState('fim', '', {
        motivo: 'colecoes',
        mensagem: unreadable
          .map((u) => `${u.link}: ${u.erro}`)
          .join('; ')
          .slice(0, 2000)
      });
    } else {
      say(`todas as coleções da lista e os links da biblioteca estão com arquivo (${baixados} baixados nesta rodada)`);
      setState('fim');
    }
    return { fim: 'fim', baixados, hung };
  } catch (error) {
    if (error instanceof RoundEnd) return { fim: error.fim, baixados, hung };
    // Deviation (V4): the script died here; the round ends in a visible "erro" instead.
    const mensagem = String((error && error.message) || error);
    console.error('[Fila] erro na rodada:', error);
    // the state first (database, then the file even if the database fails), then the log, each on its own
    try {
      setState('erro', '', { mensagem });
    } catch (again) {
      console.error('[Fila] não consegui gravar o erro no banco:', again);
    }
    try {
      say(`ERRO: ${mensagem}`);
    } catch (again) {
      console.error('[Fila] não consegui gravar o erro no log:', again);
    }
    return { fim: 'erro', baixados, hung };
  }
}

module.exports = { runRound, modelNumber, BETWEEN_MODELS_MS, IMPORT_TIMEOUT_MS, COMPLETE_TIMEOUT_MS };
