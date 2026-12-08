'use strict';

// The Creality Cloud sign-in Add Links and the details panel download with (creality-account.js).
const { ipcMain } = require('../runtime');
const account = require('../creality-account');

/** Signed in or not, and as whom (never the token). */
ipcMain.handle('creality-account-status', async () => account.status());

/** Sign in with { account, password }: the email and password of a Creality Cloud account. */
ipcMain.handle('creality-sign-in', async (event, input) => account.signIn(input));

ipcMain.handle('creality-sign-out', async () => account.signOut());
