'use strict';

// The backup queue (src/server/fila-backup): what the Fila page reads and asks for.
const { ipcMain } = require('../runtime');

const fila = () => require('../fila-backup');
/** @param {any} event */
const who = (event) => (event && event.user) || null;

/** The queue's state, panel, settings and next round; the lists too for admins. */
ipcMain.handle('fila-estado', async (event) => fila().status(who(event)));

/** Run now (also with the queue off or outside its hours): { iniciada } | { jaRodando } | { pendurado }. */
ipcMain.handle('fila-rodar-agora', async () => fila().runNow());

/** Stop round: the model in progress finishes and no other starts: { parando } | { semRodada }. */
ipcMain.handle('fila-parar', async () => fila().stopRound());

/** Settings { ligada, intervaloMin, janela: { inicio, fim } | null, fuso }; answers as fila-estado. */
ipcMain.handle('fila-salvar-config', async (event, changes) => {
  fila().saveSettings(changes);
  return fila().status(who(event));
});

/** Lists { colecoes: [link], ignorar: [{ link, comentario }] }, each replaced whole; answers as fila-estado. */
ipcMain.handle('fila-salvar-listas', async (event, lists) => {
  fila().saveLists(lists);
  return fila().status(who(event));
});
