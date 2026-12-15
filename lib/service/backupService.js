/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Backups in the backup folder: create (by hand, on a schedule or over MCP),
 * list, delete, keep the newest N, and the one lock that backups and
 * restores share, so neither copies data the other is moving.
 *
 * Every backup is written into the backup folder first; the Backup page
 * offers it from there as a download.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Cron } from 'croner';
import config from '../config.js';
import { getAllDeployments, getDeploymentByName } from '../storage/deploymentStorage.js';
import { dispatchDeployNotification } from './alertingService.js';
import { packBackup, readBackupSummary } from './backupArchive.js';
import { stageBackup } from './backupContent.js';
import { getBackupPassword, getBackupSettings, onBackupSettingsSaved } from './backupSettings.js';
import { isDatabaseUnavailable } from '../storage/postgresAdapter.js';
import logger from './logger.js';

/** The only file names listed, offered, pruned or deleted. */
const BACKUP_NAME = /^hawkeye-backup-(\d{8})-(\d{6})-(manual|auto|mcp)\.hkb$/;
/** Name of an uploaded backup in the staging folder. */
const UPLOAD_NAME = /^upload-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.hkb$/;
const STAGING = '.staging';
const LOCKED_MESSAGE = 'A backup or restore is running.';
const TOO_LARGE_MESSAGE = 'A backup to restore can be at most 5 GB.';

/** The largest backup an upload may carry. */
export const MAX_UPLOAD_BYTES = 5 * 1024 ** 3;

let locked = false;
/** @type {Cron | null} */
let job = null;

/**
 * @typedef {{
 *   file: string,
 *   createdAt: number,
 *   size: number,
 *   trigger: 'manual' | 'auto' | 'mcp',
 *   deployments: string[],
 *   settings: boolean,
 * }} BackupInfo
 *
 * @typedef {{ ok: false, status: number, error: string }} OperationError
 */

/** @returns {boolean} Whether a backup or restore holds the lock. */
export function isBackupLocked() {
  return locked;
}

/**
 * Run `fn` holding the backup lock. The lock is taken synchronously when
 * this is called, so a job started without awaiting it holds the lock from
 * the first moment.
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 * @throws {Error & { status: 409 }} When the lock is held.
 */
export async function withBackupLock(fn) {
  if (locked) throw Object.assign(new Error(LOCKED_MESSAGE), { status: 409 });
  locked = true;
  try {
    return await fn();
  } finally {
    locked = false;
  }
}

/** @returns {Promise<string>} The folder for unpacked restores and uploads. */
export async function stagingRoot() {
  return path.join((await getBackupSettings()).folder, STAGING);
}

/**
 * Path of a backup file in the backup folder, or null when `file` is not a
 * backup name.
 *
 * @param {unknown} file
 * @returns {Promise<string | null>}
 */
export async function backupFilePath(file) {
  if (typeof file !== 'string' || !BACKUP_NAME.test(file)) return null;
  return path.join((await getBackupSettings()).folder, file);
}

/**
 * Path of an uploaded backup in the staging folder, or null when `upload`
 * is not an upload name.
 *
 * @param {unknown} upload
 * @returns {Promise<string | null>}
 */
export async function uploadFilePath(upload) {
  if (typeof upload !== 'string' || !UPLOAD_NAME.test(upload)) return null;
  return path.join(await stagingRoot(), upload);
}

/**
 * A new name for an upload.
 *
 * @returns {string}
 */
export function newUploadName() {
  return `upload-${crypto.randomUUID()}.hkb`;
}

/**
 * Store an uploaded backup in the staging folder under a new upload name.
 * The file is removed again when the stream breaks off (the browser aborted)
 * or grows past {@link MAX_UPLOAD_BYTES}.
 *
 * @param {import('node:stream').Readable} body - The raw request body.
 * @param {{ maxBytes?: number }} [opts] - A smaller limit for tests.
 * @returns {Promise<{ ok: true, upload: string } | OperationError>}
 * @throws {Error} When the stream breaks off; the partial file is gone by then.
 */
export async function saveUpload(body, { maxBytes = MAX_UPLOAD_BYTES } = {}) {
  const upload = newUploadName();
  const target = await uploadFilePath(upload);
  await fsp.mkdir(await stagingRoot(), { recursive: true, mode: 0o700 });
  let bytes = 0;
  const limit = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(Object.assign(new Error(TOO_LARGE_MESSAGE), { status: 413 }));
      else done(null, chunk);
    },
  });
  try {
    // pipeline settles only after the file stream closed, so the file exists
    // by the time the cleanup below runs.
    await pipeline(body, limit, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
  } catch (err) {
    await fsp.rm(target, { force: true });
    if (err.status === 413) return { ok: false, status: 413, error: TOO_LARGE_MESSAGE };
    throw err;
  }
  return { ok: true, upload };
}

/**
 * The answer to an upload whose declared length is already too large, so
 * the route can refuse it before reading a byte.
 *
 * @param {unknown} contentLength - The Content-Length header.
 * @returns {OperationError | null}
 */
export function checkUploadLength(contentLength) {
  const declared = Number(contentLength);
  return Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES
    ? { ok: false, status: 413, error: TOO_LARGE_MESSAGE }
    : null;
}

/**
 * File name of a backup made at `time`.
 *
 * @param {number} time - Epoch ms.
 * @param {'manual' | 'auto' | 'mcp'} trigger
 * @returns {string}
 */
function backupName(time, trigger) {
  const iso = new Date(time).toISOString();
  const stamp = `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`;
  return `hawkeye-backup-${stamp}-${trigger}.hkb`;
}

/**
 * Backup names in the folder, newest first.
 *
 * @param {string} folder
 * @returns {Promise<string[]>}
 */
async function backupNames(folder) {
  let names;
  try {
    names = await fsp.readdir(folder);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter((name) => BACKUP_NAME.test(name)).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

/**
 * Delete the oldest backups so that `keep` remain. Files in `protect` are
 * never deleted.
 *
 * @param {number} keep
 * @param {Set<string>} protect
 * @returns {Promise<string[]>} Deleted file names.
 */
export async function pruneBackups(keep, protect) {
  const folder = (await getBackupSettings()).folder;
  const deleted = [];
  for (const name of (await backupNames(folder)).slice(keep)) {
    if (protect.has(name)) continue;
    await fsp.rm(path.join(folder, name), { force: true });
    deleted.push(name);
  }
  return deleted;
}

/**
 * Describe one backup file from its name, size and plaintext summary.
 *
 * @param {string} folder
 * @param {string} name
 * @returns {Promise<BackupInfo | null>} Null for a file that is not readable as a backup.
 */
async function describeBackup(folder, name) {
  const file = path.join(folder, name);
  try {
    const [{ size }, summary] = await Promise.all([fsp.stat(file), readBackupSummary(file)]);
    return {
      file: name,
      createdAt: summary.createdAt,
      size,
      trigger: summary.trigger,
      deployments: summary.deployments,
      settings: summary.settings,
    };
  } catch (err) {
    logger.warn(`[BACKUP] Cannot read ${name}: ${err.message}`);
    return null;
  }
}

/**
 * The backups in the backup folder, newest first.
 *
 * @returns {Promise<BackupInfo[]>}
 */
export async function listBackups() {
  const folder = (await getBackupSettings()).folder;
  const infos = await Promise.all((await backupNames(folder)).map((name) => describeBackup(folder, name)));
  return infos.filter(Boolean);
}

/**
 * Delete a backup file.
 *
 * @param {unknown} file - Its name in the backup folder.
 * @returns {Promise<{ ok: true } | OperationError>}
 */
export async function deleteBackup(file) {
  const target = await backupFilePath(file);
  if (!target) return { ok: false, status: 404, error: 'Backup not found.' };
  try {
    await fsp.rm(target);
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: false, status: 404, error: 'Backup not found.' };
    throw err;
  }
  logger.info(`[BACKUP] Deleted ${file}`);
  return { ok: true };
}

/**
 * Make a backup in the backup folder, then delete the oldest so that the
 * configured number remain.
 *
 * @param {{ deployments: string[] | 'all', settings: boolean, trigger: 'manual' | 'auto' | 'mcp' }} choice
 * @param {{ now?: () => number }} [opts] - `now` for tests.
 * @returns {Promise<{ ok: true, backup: BackupInfo } | OperationError>}
 * @throws {import('../storage/postgresAdapter.js').DatabaseUnavailableError} When the database is away.
 */
export async function createBackup({ deployments, settings, trigger }, { now = Date.now } = {}) {
  const password = await getBackupPassword();
  if (!password) return { ok: false, status: 400, error: 'Set a backup password first.' };

  const names = deployments === 'all' ? (await getAllDeployments()).map((d) => d.pm2_name) : deployments;
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string')) {
    return { ok: false, status: 400, error: 'Deployments must be a list of names.' };
  }
  let unknown;
  for (const name of names) {
    if (!(await getDeploymentByName(name))) {
      unknown = name;
      break;
    }
  }
  if (unknown !== undefined) return { ok: false, status: 400, error: `Deployment "${unknown}" not found.` };
  if (names.length === 0 && !settings) {
    return { ok: false, status: 400, error: 'Choose at least one deployment or the Hawkeye settings.' };
  }
  if (isBackupLocked()) return { ok: false, status: 409, error: LOCKED_MESSAGE };

  return withBackupLock(async () => {
    const { folder, keep } = await getBackupSettings();
    const createdAt = now();
    const name = backupName(createdAt, trigger);
    const stage = path.join(folder, STAGING, crypto.randomUUID());
    try {
      // A folder Hawkeye creates is its owner's only; one that exists keeps
      // its mode (a mount may refuse chmod, a shared folder needs its own).
      await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
      await fsp.mkdir(stage, { recursive: true, mode: 0o700 });
      if (
        await fsp.lstat(path.join(folder, name)).then(
          () => true,
          () => false,
        )
      ) {
        return { ok: false, status: 409, error: `${name} already exists. Try again in a second.` };
      }
      await stageBackup({ deployments: names, settings: Boolean(settings) }, stage, (line) =>
        logger.info(`[BACKUP] ${line.trim()}`),
      );
      const summary = {
        format: 1,
        createdAt,
        trigger,
        hawkeyeVersion: config.APP_VERSION,
        deployments: names,
        settings: Boolean(settings),
      };
      const { size } = await packBackup(stage, path.join(folder, name), password, summary);
      const pruned = await pruneBackups(keep, new Set([name]));
      logger.info(`[BACKUP] Created ${name} (${size} bytes)${pruned.length ? `, removed ${pruned.join(', ')}` : ''}`);
      return {
        ok: true,
        backup: { file: name, createdAt, size, trigger, deployments: names, settings: summary.settings },
      };
    } catch (err) {
      // A database that is away is no failure of the backup itself: the
      // caller answers 503, an auto backup skips its run.
      if (isDatabaseUnavailable(err)) throw err;
      logger.error(`[BACKUP] Backup failed: ${err.message}`);
      return { ok: false, status: 500, error: `Backup failed: ${err.message}` };
    } finally {
      await fsp.rm(stage, { recursive: true, force: true });
    }
  });
}

/**
 * Remove what a stop in the middle of a backup or restore left behind:
 * `*.hkb.tmp` files and everything in the staging folder. Runs at startup.
 *
 * @returns {Promise<void>}
 */
export async function cleanupBackupLeftovers() {
  const folder = (await getBackupSettings()).folder;
  let names;
  try {
    names = await fsp.readdir(folder);
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const name of names) {
    if (/^hawkeye-backup-.*\.hkb\.tmp$/.test(name)) await fsp.rm(path.join(folder, name), { force: true });
  }
  const staging = path.join(folder, STAGING);
  for (const name of await fsp.readdir(staging).catch(() => [])) {
    await fsp.rm(path.join(staging, name), { recursive: true, force: true });
  }
}

/**
 * The cron expression of a schedule, in the server's time zone.
 *
 * @param {{ enabled: boolean, frequency: 'daily' | 'weekly', weekday: number, time: string }} schedule
 * @returns {string | null} Null when auto backups are off.
 */
export function cronForSchedule(schedule) {
  if (!schedule?.enabled) return null;
  const [hours, minutes] = schedule.time.split(':').map(Number);
  return `${minutes} ${hours} * * ${schedule.frequency === 'weekly' ? schedule.weekday : '*'}`;
}

/**
 * One auto backup: every deployment and the settings. A run that finds a
 * backup or restore in progress is skipped, and so is a run whose database
 * is away (one warning, no alert: the reporters need the database too). Any
 * other failure goes out through the alerting reporters.
 *
 * @param {{ notify?: typeof dispatchDeployNotification }} [opts] - `notify` for tests.
 * @returns {Promise<void>}
 */
export async function runAutoBackup({ notify = dispatchDeployNotification } = {}) {
  if (isBackupLocked()) {
    logger.warn('[BACKUP] Auto backup skipped: a backup or restore is running.');
    return;
  }
  let result;
  try {
    result = await createBackup({ deployments: 'all', settings: true, trigger: 'auto' });
  } catch (err) {
    if (!isDatabaseUnavailable(err)) throw err;
    logger.warn('[BACKUP] Auto backup skipped: database not reachable.');
    return;
  }
  if (result.ok) return;
  if (result.status === 409) {
    logger.warn(`[BACKUP] Auto backup skipped: ${result.error}`);
    return;
  }
  logger.error(`[BACKUP] Auto backup failed: ${result.error}`);
  await notify('pm2-hawkeye', 'error', `Auto backup failed: ${result.error}`).catch((err) =>
    logger.warn(`[BACKUP] Could not send the auto backup alert: ${err.message}`),
  );
}

/**
 * (Re)schedule the auto backup from the stored settings.
 *
 * @returns {Promise<void>}
 */
export async function rescheduleBackups() {
  const expr = cronForSchedule((await getBackupSettings()).schedule);
  job?.stop();
  job = null;
  if (!expr) {
    logger.debug('[BACKUP] Auto backup is off.');
    return;
  }
  job = new Cron(expr, { name: 'auto-backup', protect: true, unref: true }, () => runAutoBackup());
  logger.info(`[BACKUP] Auto backup scheduled (${expr}).`);
}

/**
 * Schedule the auto backup and follow later changes of its settings.
 *
 * @returns {Promise<void>}
 */
export async function startBackupScheduler() {
  onBackupSettingsSaved(rescheduleBackups);
  await rescheduleBackups();
}
