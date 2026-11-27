'use strict';

// The site's cover for model folders downloaded before it was always saved (src/server/capas-site.js).
const { ipcMain } = require('../runtime');

const capas = () => require('../capas-site');

/** Start a run in the background: { aplicar: true } puts the covers, else a dry run that only counts; { soSemFotos: true } only in folders without any picture. Answers as capas-site-estado. */
ipcMain.handle('capas-site-iniciar', async (event, request) => capas().start(request || {}));

/** The run's state and, when done, its counts and samples. */
ipcMain.handle('capas-site-estado', async () => capas().status());

/** Stop the run: the folder in progress finishes. */
ipcMain.handle('capas-site-parar', async () => capas().stop());
