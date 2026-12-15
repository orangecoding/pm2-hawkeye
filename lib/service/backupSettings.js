/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The settings of backups: folder, how many to keep, the auto backup
 * schedule and the backup password. Stored as `backup.*` keys in the
 * `alerting_settings` table, which `GET /api/alerting/settings` never
 * returns, and never part of a backup or a restore.
 */

import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';
import { getSetting, getSettingJson, setSetting, setSettings } from '../storage/alertingSettingsStorage.js';

const DEFAULT_KEEP = 7;
const MAX_KEEP = 365;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_FOLDER_LENGTH = 500;
const DEFAULT_SCHEDULE = Object.freeze({ enabled: false, frequency: 'daily', weekday: 1, time: '03:00' });

/** Called after a successful save; the backup service hooks its scheduler in. */
let onScheduleChange = () => {};

/**
 * @typedef {{ enabled: boolean, frequency: 'daily' | 'weekly', weekday: number, time: string }} BackupSchedule
 * @typedef {{ folder: string, keep: number, schedule: BackupSchedule, passwordSet: boolean }} BackupSettings
 */

/** @returns {string} The default backup folder, next to Hawkeye's database. */
function defaultFolder() {
  return path.join(path.dirname(config.SQLITE_DB_PATH), 'backups');
}

/**
 * Real path of `target`, resolving the deepest part that exists, so a link
 * in the path cannot hide where the folder really is.
 *
 * @param {string} target - Absolute path, existing or not.
 * @returns {string}
 */
function realPathOf(target) {
  let existing = target;
  const rest = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  try {
    return path.join(fs.realpathSync(existing), ...rest);
  } catch {
    return target;
  }
}

/**
 * Whether `child` is `parent` or lies inside it.
 *
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Check a backup folder. It has to be absolute, and outside the places a
 * deploy rewrites or Hawkeye serves: the deploy base folder itself, an app
 * folder in it, `.releases`, `.shared`, and Hawkeye's `public/`. A folder of
 * its own inside the deploy base folder, such as `.backups`, is fine.
 *
 * @param {unknown} folder
 * @returns {{ ok: true, folder: string } | { ok: false, error: string }}
 */
export function checkBackupFolder(folder) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder)) {
    return { ok: false, error: 'The backup folder has to be an absolute path.' };
  }
  if (folder.length > MAX_FOLDER_LENGTH || folder.includes('\0') || path.normalize(folder) !== folder) {
    return { ok: false, error: 'The backup folder is not a plain absolute path.' };
  }
  const candidates = [folder, realPathOf(folder)];
  for (const base of new Set([config.DEPLOY_BASE_DIR, realPathOf(config.DEPLOY_BASE_DIR)])) {
    for (const candidate of candidates) {
      if (!isInside(candidate, base)) continue;
      const first = path.relative(base, candidate).split(path.sep)[0];
      if (!first || !first.startsWith('.') || first === '.releases' || first === '.shared') {
        return {
          ok: false,
          error: 'The backup folder must not be the app folder, an app or the .releases or .shared folder in it.',
        };
      }
    }
  }
  for (const publicDir of new Set([config.PUBLIC_DIR, realPathOf(config.PUBLIC_DIR)])) {
    if (candidates.some((candidate) => isInside(candidate, publicDir))) {
      return { ok: false, error: 'The backup folder must not be inside the folder Hawkeye serves to browsers.' };
    }
  }
  return { ok: true, folder };
}

/**
 * Check a schedule as the Backup page sends it.
 *
 * @param {unknown} value
 * @returns {{ ok: true, schedule: BackupSchedule } | { ok: false, error: string }}
 */
function checkSchedule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'The schedule is missing.' };
  }
  const { enabled, frequency, weekday, time } = /** @type {Record<string, unknown>} */ (value);
  if (frequency !== 'daily' && frequency !== 'weekly') {
    return { ok: false, error: 'The schedule runs daily or weekly.' };
  }
  if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) {
    return { ok: false, error: 'The weekday is a number from 0 (Sunday) to 6.' };
  }
  const match = typeof time === 'string' ? time.match(/^([01]\d|2[0-3]):([0-5]\d)$/) : null;
  if (!match) return { ok: false, error: 'The time is HH:MM, from 00:00 to 23:59.' };
  return { ok: true, schedule: { enabled: Boolean(enabled), frequency, weekday, time } };
}

/**
 * The backup settings with defaults filled in. The password itself is not
 * part of it, only whether one is set.
 *
 * @returns {Promise<BackupSettings>}
 */
export async function getBackupSettings() {
  const keep = Number.parseInt((await getSetting('backup.keep')) ?? '', 10);
  const stored = checkSchedule(await getSettingJson('backup.schedule', null));
  return {
    folder: (await getSetting('backup.folder')) || defaultFolder(),
    keep: Number.isInteger(keep) && keep >= 1 && keep <= MAX_KEEP ? keep : DEFAULT_KEEP,
    schedule: stored.ok ? stored.schedule : { ...DEFAULT_SCHEDULE },
    passwordSet: Boolean(await getSetting('backup.password')),
  };
}

/**
 * The stored backup password.
 *
 * @returns {Promise<string | null>}
 */
export async function getBackupPassword() {
  return (await getSetting('backup.password')) || null;
}

/**
 * Save the folder, keep count and schedule the Backup page sent. Fields that
 * are left out stay as they are.
 *
 * @param {{ folder?: unknown, keep?: unknown, schedule?: unknown }} body
 * @returns {Promise<{ ok: true, settings: BackupSettings } | { ok: false, status: 400, error: string }>}
 */
export async function saveBackupSettings(body) {
  const updates = {};
  if (body?.folder !== undefined) {
    const folder = checkBackupFolder(body.folder);
    if (!folder.ok) return { ok: false, status: 400, error: folder.error };
    updates['backup.folder'] = folder.folder;
  }
  if (body?.keep !== undefined) {
    if (!Number.isInteger(body.keep) || body.keep < 1 || body.keep > MAX_KEEP) {
      return { ok: false, status: 400, error: `Keep between 1 and ${MAX_KEEP} backups.` };
    }
    updates['backup.keep'] = String(body.keep);
  }
  if (body?.schedule !== undefined) {
    const schedule = checkSchedule(body.schedule);
    if (!schedule.ok) return { ok: false, status: 400, error: schedule.error };
    updates['backup.schedule'] = JSON.stringify(schedule.schedule);
  }
  await setSettings(updates);
  await onScheduleChange();
  return { ok: true, settings: await getBackupSettings() };
}

/**
 * Set or change the backup password. Old backups keep the password they
 * were made with.
 *
 * @param {unknown} password
 * @returns {Promise<{ ok: true } | { ok: false, status: 400, error: string }>}
 */
export async function setBackupPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, status: 400, error: `The backup password needs at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  if (password.length > MAX_PASSWORD_LENGTH || /[\0\r\n]/.test(password)) {
    return { ok: false, status: 400, error: 'The backup password is too long or holds a line break.' };
  }
  await setSetting('backup.password', password);
  return { ok: true };
}

/**
 * Register what runs after the settings were saved (the scheduler).
 *
 * @param {() => void | Promise<void>} listener
 * @returns {void}
 */
export function onBackupSettingsSaved(listener) {
  onScheduleChange = listener;
}
