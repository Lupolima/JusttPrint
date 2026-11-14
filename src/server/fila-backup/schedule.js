'use strict';

/**
 * Time rules for the backup queue: the daily window, the interval between rounds and the log stamp.
 * Pure functions. The wall clock is always read in the zone saved with the settings (never the
 * process zone, which is UTC in the container); no zone saved means UTC.
 */

const VALID_INTERVALS = [30, 60, 120, 240, 360];
const MINUTE_MS = 60000;
const STARTUP_QUIET_MS = 5 * MINUTE_MS;
/** How far nextInsideWindow looks: 3 days, enough to get past a daylight saving gap that hides a short window. */
const SEARCH_MINUTES = 3 * 1440;

/** One formatter per zone: building one is the expensive part of reading a wall clock. */
/** @type {Map<string, Intl.DateTimeFormat>} */
const formatters = new Map();

/**
 * @param {unknown} text
 * @returns {number | null} minutes since midnight, or null when it is not a valid HH:MM
 */
function parseHHMM(text) {
  const match = typeof text === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

/**
 * @param {unknown} zone IANA zone name
 * @returns {boolean}
 */
function isValidZone(zone) {
  if (typeof zone !== 'string' || !zone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {number} ms
 * @param {string | null | undefined} fuso
 * @returns {Record<string, string>} the date parts of the instant in the zone
 */
function zoneParts(ms, fuso) {
  const zone = fuso || 'UTC';
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: zone,
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    });
    formatters.set(zone, formatter);
  }
  /** @type {Record<string, string>} */
  const parts = {};
  for (const part of formatter.formatToParts(ms)) parts[part.type] = part.value;
  return parts;
}

/**
 * @param {number} ms
 * @param {string | null | undefined} fuso
 * @returns {number} minutes since midnight in the zone, 0..1439
 */
function minuteOfDay(ms, fuso) {
  const parts = zoneParts(ms, fuso);
  return Number(parts.hour) * 60 + Number(parts.minute);
}

/**
 * @param {number} ms
 * @param {{ inicio: string, fim: string } | null} janela null = always inside
 * @param {string | null | undefined} fuso
 * @returns {boolean}
 */
function insideWindow(ms, janela, fuso) {
  if (!janela) return true;
  const start = parseHHMM(janela.inicio);
  const end = parseHHMM(janela.fim);
  if (start === null || end === null || start === end) return true;
  const minute = minuteOfDay(ms, fuso);
  return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

/**
 * First instant at or after `ms` that is inside the window: `ms` itself when it already is,
 * otherwise the start of the first minute that is. Walks minute by minute (at most 3 days), which
 * stays right across daylight saving changes.
 * @param {number} ms
 * @param {{ inicio: string, fim: string } | null} janela
 * @param {string | null | undefined} fuso
 * @returns {number | null} null when no minute inside the window exists in the next 3 days (never an instant outside it)
 */
function nextInsideWindow(ms, janela, fuso) {
  if (insideWindow(ms, janela, fuso)) return ms;
  let candidate = Math.ceil(ms / MINUTE_MS) * MINUTE_MS;
  for (let i = 0; i < SEARCH_MINUTES; i++, candidate += MINUTE_MS) if (insideWindow(candidate, janela, fuso)) return candidate;
  return null;
}

/**
 * When the next automatic round should start.
 * - After a round starts or ends (`aoSalvar` false): now + interval.
 * - When the settings are saved (`aoSalvar` true): at least 1 min from now and at least one
 *   interval after the last start.
 * - Never earlier than 5 min after the server started (`subida`, when given).
 * - Always moved to the next minute inside the window.
 * @param {{ agora: number, ultimaInicio: number | null, intervaloMin: number, janela: { inicio: string, fim: string } | null, fuso: string | null, subida?: number | null, aoSalvar?: boolean }} args
 * @returns {number | null} null only when nextInsideWindow finds no minute inside the window
 */
function nextRun({ agora, ultimaInicio, intervaloMin, janela, fuso, subida = null, aoSalvar = false }) {
  const interval = intervaloMin * MINUTE_MS;
  let base = agora + interval;
  if (aoSalvar) base = Math.max(agora + MINUTE_MS, (ultimaInicio ?? -Infinity) + interval);
  if (subida !== null && subida !== undefined) base = Math.max(base, subida + STARTUP_QUIET_MS);
  return nextInsideWindow(base, janela, fuso);
}

/**
 * Log line prefix: `dd/mm HH:MM:SS`, in the zone; without a zone it is UTC and says so.
 * @param {number} ms
 * @param {string | null | undefined} fuso
 * @returns {string}
 */
function logStamp(ms, fuso) {
  const p = zoneParts(ms, fuso);
  const stamp = `${p.day}/${p.month} ${p.hour}:${p.minute}:${p.second}`;
  return fuso ? stamp : `${stamp} UTC`;
}

module.exports = { VALID_INTERVALS, parseHHMM, isValidZone, minuteOfDay, insideWindow, nextInsideWindow, nextRun, logStamp };
