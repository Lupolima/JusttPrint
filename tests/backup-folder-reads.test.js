#!/usr/bin/env node
'use strict';

// The folder /api/download may serve backups from (auto-backup.js downloadFolder) is worked out for
// every call from the browser (path-context.js). It is the automatic backups' folder as the backup
// settings give it, read without listing that folder or reading the other backup settings.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jp-backup-folder-')));
process.env.JUSTTPRINT_USER_DATA = path.join(tmp, 'data');
for (const name of ['JUSTTPRINT_AUTO_BACKUP', 'JUSTTPRINT_BACKUP_INTERVAL_HOURS', 'JUSTTPRINT_BACKUP_KEEP', 'JUSTTPRINT_BACKUP_DIR']) delete process.env[name];

const Database = require('better-sqlite3');
const database = require('../src/core/database');
const autoBackup = require('../src/server/auto-backup');

function test(name, fn) {
  try {
    fn();
    console.log(`ok ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}:`, err.stack || err.message);
    process.exitCode = 1;
  }
}

database.db = new Database(path.join(tmp, 'live.db'));
database.db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
const set = (key, value) => database.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
const backups = path.join(tmp, 'data', 'backups');
fs.mkdirSync(backups, { recursive: true });
for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(backups, `justtprint-auto-202610${String(10 + i)}-000000.db`), 'x');

test('the same folder as the backup settings give, whatever the folder setting is', () => {
  for (const value of [null, '', '   ', path.join(tmp, 'elsewhere'), `  ${path.join(tmp, 'spaced')}  `, '/no/such/folder']) {
    if (value === null) database.db.prepare("DELETE FROM settings WHERE key = 'autoBackupDirectory'").run();
    else set('autoBackupDirectory', value);
    assert.strictEqual(autoBackup.downloadFolder(), autoBackup.status().directory, JSON.stringify(value));
  }
});

test('the backups in the folder are not listed for it', () => {
  database.db.prepare("DELETE FROM settings WHERE key = 'autoBackupDirectory'").run();
  const readdir = fs.readdirSync;
  const stat = fs.statSync;
  let listed = 0;
  fs.readdirSync = (...args) => {
    listed++;
    return readdir(...args);
  };
  fs.statSync = (...args) => {
    listed++;
    return stat(...args);
  };
  try {
    for (let i = 0; i < 10; i++) autoBackup.downloadFolder();
  } finally {
    fs.readdirSync = readdir;
    fs.statSync = stat;
  }
  assert.strictEqual(listed, 0, `${listed} folder reads for 10 calls`);
});

test('no database: no folder, as before', () => {
  const db = database.db;
  database.db = null;
  try {
    assert.strictEqual(typeof autoBackup.downloadFolder(), 'string');
  } finally {
    database.db = db;
  }
});

database.db.close();
fs.rmSync(tmp, { recursive: true, force: true });
