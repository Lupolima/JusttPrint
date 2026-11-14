#!/usr/bin/env node
'use strict';

// Tests for the backup queue's time window and next-run rules (schedule.js).
// The window logic must not depend on the process time zone: the whole file runs in a child
// process with TZ=UTC and again with TZ=Asia/Tokyo, and both runs must pass.

const assert = require('assert');
const { spawnSync } = require('child_process');

const ZONE = 'America/Argentina/Buenos_Aires'; // UTC-3 all year, no daylight saving time

if (process.argv[2] !== '--inner') {
  // Parent: run this same file under two different process time zones.
  let failed = false;
  for (const tz of ['UTC', 'Asia/Tokyo']) {
    const run = spawnSync(process.execPath, [__filename, '--inner'], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
    process.stdout.write(run.stdout.replace(/^ok /gm, `ok [TZ=${tz}] `));
    process.stderr.write(run.stderr);
    if (run.status !== 0) failed = true;
  }
  process.exitCode = failed ? 1 : 0;
} else {
  const s = require('./schedule');
  const t = (iso) => Date.parse(iso);

  const test = (name, fn) => {
    try {
      fn();
      console.log('ok ' + name);
    } catch (err) {
      console.error('FAIL ' + name + ': ' + err.message);
      process.exitCode = 1;
    }
  };

  const night = { inicio: '22:00', fim: '06:00' };
  const day = { inicio: '08:00', fim: '18:00' };

  test('parseHHMM accepts only valid HH:MM', () => {
    assert.strictEqual(s.parseHHMM('00:00'), 0);
    assert.strictEqual(s.parseHHMM('22:30'), 1350);
    assert.strictEqual(s.parseHHMM('23:59'), 1439);
    for (const bad of ['25:00', '24:00', '7:00', '07:60', '', 'ab:cd', null, undefined, 700]) assert.strictEqual(s.parseHHMM(bad), null, String(bad));
  });

  test('valid intervals are 30 min, 1 h, 2 h, 4 h and 6 h', () => {
    assert.deepStrictEqual(s.VALID_INTERVALS, [30, 60, 120, 240, 360]);
  });

  test('minuteOfDay uses the given zone, not the process zone', () => {
    assert.strictEqual(s.minuteOfDay(t('2026-11-14T00:30:00Z'), ZONE), 21 * 60 + 30);
    assert.strictEqual(s.minuteOfDay(t('2026-11-14T03:00:00Z'), ZONE), 0);
    assert.strictEqual(s.minuteOfDay(t('2026-11-14T03:00:00Z'), null), 180);
  });

  test('window 22:00-06:00 crossing midnight', () => {
    const inside = (iso) => s.insideWindow(t(iso), night, ZONE);
    assert.strictEqual(inside('2026-11-14T00:30:00Z'), false); // 21:30
    assert.strictEqual(inside('2026-11-14T01:00:00Z'), true); // 22:00
    assert.strictEqual(inside('2026-11-14T05:30:00Z'), true); // 02:30
    assert.strictEqual(inside('2026-11-14T08:59:00Z'), true); // 05:59
    assert.strictEqual(inside('2026-11-14T09:00:00Z'), false); // 06:00
  });

  test('window 08:00-18:00 within a single day', () => {
    assert.strictEqual(s.insideWindow(t('2026-11-14T11:00:00Z'), day, ZONE), true); // 08:00
    assert.strictEqual(s.insideWindow(t('2026-11-14T21:00:00Z'), day, ZONE), false); // 18:00
    assert.strictEqual(s.insideWindow(t('2026-11-14T10:59:00Z'), day, ZONE), false); // 07:59
  });

  test('no window means always inside', () => {
    assert.strictEqual(s.insideWindow(t('2026-11-14T00:30:00Z'), null, ZONE), true);
    assert.strictEqual(s.nextInsideWindow(123456, null, ZONE), 123456);
  });

  test('nextInsideWindow gives the next opening, or the instant itself when already inside', () => {
    assert.strictEqual(s.nextInsideWindow(t('2026-11-14T00:30:00Z'), night, ZONE), t('2026-11-14T01:00:00Z'));
    assert.strictEqual(s.nextInsideWindow(t('2026-11-14T02:00:30Z'), night, ZONE), t('2026-11-14T02:00:30Z'));
    assert.strictEqual(s.nextInsideWindow(t('2026-11-14T09:00:00Z'), night, ZONE), t('2026-11-15T01:00:00Z'));
    // a second past the minute boundary: the next whole minute that is inside
    assert.strictEqual(s.nextInsideWindow(t('2026-11-14T00:59:30Z'), night, ZONE), t('2026-11-14T01:00:00Z'));
  });

  test('daylight saving gaps: a short window is found within 3 days, never an instant outside it', () => {
    const ny = 'America/New_York';
    const short = { inicio: '03:00', fim: '03:01' };
    assert.strictEqual(s.nextInsideWindow(t('2026-10-31T07:01:00Z'), short, ny), t('2026-11-01T08:00:00Z'));
    const gap = { inicio: '02:10', fim: '02:50' };
    assert.strictEqual(s.nextInsideWindow(t('2027-03-13T07:50:00Z'), gap, ny), t('2027-03-15T06:10:00Z'));
    const found = s.nextInsideWindow(t('2027-03-13T07:50:00Z'), gap, ny);
    assert.strictEqual(s.insideWindow(/** @type {number} */ (found), gap, ny), true);
  });

  test('one formatter is built per zone, however many times the clock is read', () => {
    const Original = Intl.DateTimeFormat;
    let created = 0;
    // count constructions of the formatter (a zone no other test uses, so nothing is cached yet)
    Intl.DateTimeFormat = /** @type {any} */ (
      class extends Original {
        constructor(/** @type {any[]} */ ...args) {
          super(.../** @type {[any, any]} */ (args));
          created++;
        }
      }
    );
    try {
      const zone = 'Europe/Lisbon';
      s.nextInsideWindow(t('2027-03-13T07:50:00Z'), { inicio: '02:10', fim: '02:50' }, zone);
      for (let i = 0; i < 5; i++) s.minuteOfDay(t('2026-11-14T00:30:00Z') + i, zone);
      assert.strictEqual(created, 1);
    } finally {
      Intl.DateTimeFormat = Original;
    }
  });

  test('no fuso means UTC', () => {
    assert.strictEqual(s.insideWindow(t('2026-11-14T23:00:00Z'), night, null), true);
    assert.strictEqual(s.insideWindow(t('2026-11-14T12:00:00Z'), night, null), false);
  });

  test('nextRun after a round starts or ends: now + interval, for every interval', () => {
    const agora = t('2026-11-14T10:05:00Z');
    for (const min of s.VALID_INTERVALS) {
      const proxima = s.nextRun({ agora, ultimaInicio: agora, intervaloMin: min, janela: null, fuso: ZONE });
      assert.strictEqual(proxima, agora + min * 60000, `${min} min`);
    }
  });

  test('a 2 h round that ends later schedules the next one an interval after the end', () => {
    const fim = t('2026-11-14T12:05:00Z');
    assert.strictEqual(s.nextRun({ agora: fim, ultimaInicio: t('2026-11-14T10:05:00Z'), intervaloMin: 60, janela: null, fuso: null }), fim + 3600000);
  });

  test('nextRun is pushed to the window opening', () => {
    // 20:30 in the zone + 60 min = 21:30, outside 22:00-06:00: wait for 22:00
    const agora = t('2026-11-14T23:30:00Z');
    const proxima = s.nextRun({ agora, ultimaInicio: agora, intervaloMin: 60, janela: night, fuso: ZONE });
    assert.strictEqual(proxima, t('2026-11-15T01:00:00Z'));
  });

  test('nextRun right after the server starts waits 5 minutes after the start', () => {
    const subida = t('2026-11-14T10:00:00Z');
    const proxima = s.nextRun({ agora: subida, ultimaInicio: null, intervaloMin: 30, janela: null, fuso: null, subida });
    assert.strictEqual(proxima, subida + 30 * 60000);
    // a base earlier than start + 5 min is raised to it
    const aoSalvar = s.nextRun({ agora: subida, ultimaInicio: subida - 3600000, intervaloMin: 30, janela: null, fuso: null, subida, aoSalvar: true });
    assert.strictEqual(aoSalvar, subida + 5 * 60000);
  });

  test('nextRun on save: at least 1 min away and at least an interval after the last start', () => {
    const agora = t('2026-11-14T10:00:00Z');
    const base = { agora, intervaloMin: 60, janela: null, fuso: null, aoSalvar: true };
    assert.strictEqual(s.nextRun({ ...base, ultimaInicio: agora - 3 * 3600000 }), agora + 60000);
    assert.strictEqual(s.nextRun({ ...base, ultimaInicio: null }), agora + 60000);
    assert.strictEqual(s.nextRun({ ...base, ultimaInicio: agora - 20 * 60000 }), agora + 40 * 60000);
  });

  test('nextRun on save is pushed into the window too', () => {
    const agora = t('2026-11-14T09:30:00Z'); // 06:30 in the zone, outside
    assert.strictEqual(s.nextRun({ agora, ultimaInicio: null, intervaloMin: 60, janela: night, fuso: ZONE, aoSalvar: true }), t('2026-11-15T01:00:00Z'));
  });

  test('logStamp formats dd/mm HH:MM:SS in the zone, UTC when there is none', () => {
    assert.strictEqual(s.logStamp(t('2026-11-14T00:30:00Z'), ZONE), '13/11 21:30:00');
    assert.strictEqual(s.logStamp(t('2026-11-14T00:30:00Z'), null), '14/11 00:30:00 UTC');
    assert.strictEqual(s.logStamp(t('2026-03-05T09:07:03Z'), 'UTC'), '05/03 09:07:03');
  });

  test('isValidZone', () => {
    assert.strictEqual(s.isValidZone(ZONE), true);
    assert.strictEqual(s.isValidZone('Lua/Marte'), false);
    assert.strictEqual(s.isValidZone(''), false);
  });
}
