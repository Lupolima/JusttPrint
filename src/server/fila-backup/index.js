'use strict';

/**
 * The backup queue inside the server: its clock (a tick every 30 s), the lock that keeps it to one
 * round at a time, Run now and Stop round, the settings and lists the Fila page saves, and the two
 * files kept for scripts outside the server: `<data>/fila/estado.json` and `<data>/fila/fila-backup.log`.
 * The round itself is round.js; what it calls in the rest of the server is actions.js.
 *
 * The database object is read at each use (`database.db`), never kept: restoring a backup replaces it.
 */

const fs = require('fs');
const path = require('path');
const database = require('../../core/database');
const { app } = require('../runtime');
const tables = require('./tables');
const schedule = require('./schedule');
const { runRound } = require('./round');
const { importFiles } = require('./import-files');

const TICK_MS = 30_000;
/** No automatic round in the first minutes after the server starts: the startup scans come first. */
const STARTUP_QUIET_MS = 5 * 60_000;
/** Situations that only exist while a round runs. */
const LIVE = ['conferindo', 'baixando'];

/** @typedef {import('./round').QueueClock} QueueClock */

/** @type {QueueClock} */
const realClock = {
  now: () => Date.now(),
  /** The timer never keeps the process alive; aborting the signal drops it (the promise then never settles). */
  sleep(ms, signal) {
    return new Promise((resolve) => {
      if (signal && signal.aborted) return;
      const onAbort = () => clearTimeout(timer);
      const timer = setTimeout(() => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      timer.unref();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
  }
};

const folder = () => path.join(app.getPath('userData'), 'fila');

/** Appends a line to the queue's log. Never throws: a log that cannot be written must not stop a round. @param {string} line */
function log(line) {
  try {
    fs.mkdirSync(folder(), { recursive: true });
    fs.appendFileSync(path.join(folder(), 'fila-backup.log'), `${line}\n`);
  } catch (error) {
    console.error('[Fila] não consegui gravar o log:', error && error.message);
  }
}

/** Replaces estado.json in one step (a reader never sees half of it). Never throws. @param {object} state */
function writeStateFile(state) {
  try {
    fs.mkdirSync(folder(), { recursive: true });
    const file = path.join(folder(), 'estado.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
    fs.renameSync(`${file}.tmp`, file);
  } catch (error) {
    console.error('[Fila] não consegui gravar o estado.json:', error && error.message);
  }
}

/**
 * @typedef {{ manual: boolean, janela: { inicio: string, fim: string } | null, fuso: string | null,
 *             pedido: boolean, stopped: Promise<void>, wake: () => void }} Round
 *   `janela`/`fuso`: the window as it was when the round started (saving the settings never stops a
 *   round). `pedido`: Stop round was asked; it lives and dies with the round. `wake` settles `stopped`.
 */

/**
 * One queue: its clock, lock and answers to the page. The server has a single one (start() below);
 * tests make their own.
 * @param {{ clock?: QueueClock, actions?: any, bootMs?: number }} [options]
 *   `actions`: the QueueActions of round.js plus resetCaptchaPause().
 */
function createQueue({ clock = realClock, actions = require('./actions'), bootMs = clock.now() } = {}) {
  /** The round in progress: the lock. @type {Round | null} */
  let running = null;
  /** A download abandoned by its time limit and still going: no round starts until it ends. @type {Promise<unknown> | null} */
  let hung = null;
  let quitting = false;
  const ticking = new AbortController();

  /** @param {string} text @param {string | null} fuso */
  const say = (text, fuso) => log(`${schedule.logStamp(clock.now(), fuso)} ${text}`);

  /**
   * Starts a round. Everything up to `running = round` is synchronous, so two calls in the same
   * instant cannot both pass the caller's `if (running)`.
   * @param {boolean} manual Run now: ignores the window
   */
  const begin = (manual) => {
    const db = database.db;
    const now = clock.now();
    const { intervaloMin, janela, fuso } = tables.readConfig(db);
    tables.setRunTimes(db, {
      ultimaInicio: now,
      // the clock's own rounds are one interval apart; Run now leaves the next one where it was
      ...(manual ? {} : { proxima: schedule.nextRun({ agora: now, ultimaInicio: now, intervaloMin, janela, fuso }) })
    });
    let wake = () => {};
    /** @type {Promise<void>} */
    const stopped = new Promise((resolve) => (wake = resolve));
    /** @type {Round} */
    const round = { manual, janela, fuso, pedido: false, stopped, wake };
    running = round;
    execute(db, round);
  };

  /** Runs the round and always frees the lock. Never rejects. @param {any} db @param {Round} round */
  const execute = async (db, round) => {
    /** A pure question: asking never clears the request. */
    const shouldStop = () =>
      quitting ? 'servidor' : round.pedido ? 'pedido' : !round.manual && !schedule.insideWindow(clock.now(), round.janela, round.fuso) ? 'janela' : null;
    /** @type {QueueClock} */
    const roundClock = {
      now: clock.now,
      // The round's own timers (a download's time limit) pass a signal and are left alone; its wait
      // between models passes none, and a stop request ends that wait at once.
      sleep(ms, signal) {
        if (signal) return clock.sleep(ms, signal);
        const cancel = new AbortController();
        return Promise.race([clock.sleep(ms, cancel.signal), round.stopped]).finally(() => cancel.abort());
      }
    };
    try {
      const result = await runRound({ db, actions, clock: roundClock, log, writeStateFile, shouldStop });
      if (result.hung) {
        const pending = result.hung.then(() => {
          if (hung === pending) hung = null;
        });
        hung = pending;
      }
    } catch (error) {
      console.error('[Fila] a rodada falhou fora do previsto:', error);
    } finally {
      running = null;
      try {
        // A round that ran past the next one's time does not start another right away.
        const now = clock.now();
        const { proxima, intervaloMin, janela, fuso } = tables.readConfig(database.db);
        if (proxima === null || proxima <= now) {
          tables.setRunTimes(database.db, { proxima: schedule.nextRun({ agora: now, ultimaInicio: now, intervaloMin, janela, fuso }) });
        }
      } catch (error) {
        console.error('[Fila] não consegui marcar a próxima rodada:', error);
      }
    }
  };

  /** Every 30 s: starts an automatic round when one is due. Never throws. */
  const tick = () => {
    try {
      if (running || hung || quitting) return;
      const config = tables.readConfig(database.db);
      if (!config.ligada) return;
      const now = clock.now();
      if (now < bootMs + STARTUP_QUIET_MS) return;
      if (config.proxima !== null && now < config.proxima) return;
      if (!schedule.insideWindow(now, config.janela, config.fuso)) return;
      begin(false);
    } catch (error) {
      console.error('[Fila] erro no relógio:', error);
    }
  };

  /** Run now: also with the queue off or outside the window. `running` is set before the first await. */
  const runNow = async () => {
    if (quitting) return { desligando: true };
    if (running) return { jaRodando: true };
    if (hung) return { pendurado: true };
    actions.resetCaptchaPause(); // a person clicking means the robot check was solved
    begin(true);
    return { iniciada: true };
  };

  /** Stop round: the model in progress finishes, no other starts. */
  const stopRound = () => {
    if (!running) return { semRodada: true };
    running.pedido = true;
    running.wake();
    return { parando: true };
  };

  /**
   * What the Fila page shows. `rodando` is this process's own word: a restored copy of the database
   * may still say a download is in progress, so `emAndamento` is only told while something runs here.
   * @param {{ role?: string } | null | undefined} user the lists and `podeMudar` are for admins
   */
  const status = async (user) => {
    const db = database.db;
    const config = tables.readConfig(db);
    const state = tables.readState(db);
    const now = clock.now();
    const isAdmin = !!user && user.role === 'admin';
    const emAndamento = state && (running || hung) ? state.emAndamento : null;
    return {
      painel: state ? state.painel : null,
      situacao: state ? state.situacao : null,
      motivo: (state && state.motivo) || null,
      mensagem: (state && state.mensagem) || null,
      link: state ? state.link : '',
      quando: state ? state.quando : null,
      conta: state ? state.conta : '',
      ocupado: !!running && !!emAndamento,
      emAndamento,
      rodando: !!running,
      manual: !!running && running.manual,
      pendurado: !!hung,
      config: { ligada: config.ligada, intervaloMin: config.intervaloMin, janela: config.janela, fuso: config.fuso, organizar: config.organizar },
      // when the clock will really start the next round (null: off, or no minute inside the window)
      proxima: config.ligada ? schedule.nextInsideWindow(Math.max(config.proxima ?? now, bootMs + STARTUP_QUIET_MS), config.janela, config.fuso) : null,
      contas: ((await actions.accounts()) || []).length,
      podeMudar: isAdmin,
      ...(isAdmin ? { listas: tables.readLists(db) } : {})
    };
  };

  /**
   * Saves the page's settings (refused as a whole when one is invalid) and sets the next round.
   * Never stops a round in progress.
   * @param {{ ligada?: boolean, intervaloMin?: number, janela?: { inicio: string, fim: string } | null, fuso?: string | null, organizar?: boolean }} changes
   */
  const saveSettings = ({ ligada, intervaloMin, janela, fuso, organizar }) => {
    const db = database.db;
    const config = tables.saveConfig(db, { ligada, intervaloMin, janela, fuso, organizar });
    tables.setRunTimes(db, { proxima: schedule.nextRun({ agora: clock.now(), ...config, subida: bootMs, aoSalvar: true }) });
  };

  /** @param {{ colecoes: string[], ignorar: { link: string, comentario?: string }[] }} lists count from the next round */
  const saveLists = ({ colecoes, ignorar }) => {
    tables.saveLists(database.db, { colecoes, ignorar });
  };

  /**
   * What the last server left behind: a download cut in the middle becomes "interrompida", a round
   * cut between two models "parada/servidor". Then estado.json is rewritten with `ocupado: false`,
   * so a file left by a server that died never keeps an installer script waiting.
   * @param {any} db
   */
  const recover = (db) => {
    const quando = Math.floor(clock.now() / 1000);
    const left = tables.readState(db);
    if (left && (left.emAndamento || LIVE.includes(left.situacao))) {
      const { fuso } = tables.readConfig(db);
      const cut = left.emAndamento;
      const situacao = cut ? 'interrompida' : 'parada';
      const link = cut ? cut.link : '';
      const painel = left.painel ? { ...left.painel, situacao, link, quando } : null;
      if (cut) say(`rodada interrompida pelo reinício do servidor no modelo ${cut.link}`, fuso);
      else say(`parei: servidor (${(left.painel && left.painel.baixados) || 0} baixados nesta rodada)`, fuso);
      tables.writeState(db, { situacao, link, quando, motivo: cut ? null : 'servidor', emAndamento: null, ...(painel ? { painel } : {}) });
    }
    const state = tables.readState(db);
    writeStateFile({
      situacao: state ? state.situacao : '',
      link: state ? state.link : '',
      quando: state ? state.quando : quando,
      conta: state ? state.conta : '',
      ocupado: false,
      ...(state && state.motivo ? { motivo: state.motivo } : {}),
      ...(state && state.mensagem ? { mensagem: state.mensagem } : {})
    });
  };

  /** The 30 s clock. Ends when stop() aborts its sleep. */
  const loop = async () => {
    for (;;) {
      await clock.sleep(TICK_MS, ticking.signal);
      if (ticking.signal.aborted) return;
      tick();
    }
  };

  /** Import of the old script's files (once), what the last server left, then the clock. Never throws. */
  const start = () => {
    try {
      const db = database.db;
      importFiles(db, app.getPath('userData'), clock.now());
      recover(db);
      console.log(`[Fila] relógio ligado (${tables.readConfig(db).ligada ? 'ligada' : 'desligada'})`);
    } catch (error) {
      console.error('[Fila] a fila não subiu direito:', error);
    }
    loop();
  };

  /** The server is quitting: the clock stops and the round in progress starts no other model. */
  const stop = () => {
    quitting = true;
    ticking.abort();
    // Wakes a round waiting the 90 s between models. In production runtime.quit() exits right after
    // 'before-quit' without waiting, so the parada/servidor state is written by recover() at the next start.
    if (running) running.wake();
  };

  return { start, stop, runNow, stopRound, status, saveSettings, saveLists };
}

/** The server's queue. @type {ReturnType<typeof createQueue> | null} */
let queue = null;

/**
 * Called once when the server starts (app.js). A second call does nothing.
 * @param {{ clock?: QueueClock, actions?: any, bootMs?: number }} [options]
 */
function start(options) {
  if (queue) return;
  // The queue must never keep the site from starting: any failure here is only logged.
  try {
    queue = createQueue(options);
    app.on('before-quit', stop);
    queue.start();
  } catch (error) {
    console.error('[Fila] a fila não subiu:', error);
  }
}

function stop() {
  if (queue) queue.stop();
}

function started() {
  if (!queue) throw new Error('A fila ainda não foi iniciada.');
  return queue;
}

module.exports = {
  start,
  stop,
  runNow: () => started().runNow(),
  stopRound: () => started().stopRound(),
  /** @param {{ role?: string } | null | undefined} user */
  status: (user) => started().status(user),
  /** @param {any} changes */
  saveSettings: (changes) => started().saveSettings(changes),
  /** @param {any} lists */
  saveLists: (lists) => started().saveLists(lists),
  createQueue,
  realClock
};
