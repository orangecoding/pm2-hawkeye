/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Restore from a backup, in two steps:
 *
 * 1. prepare: unpack the backup into the staging folder and plan what a
 *    restore does with each deployment in it (new, existing, plain PM2
 *    process) and with the settings. Nothing live is touched. The prepared
 *    restore waits 30 minutes for the apply, then it is thrown away.
 * 2. apply: settings first, then the chosen deployments one after another,
 *    through the same functions the HTTP routes use. An existing app with
 *    shared data in the backup is stopped right before the switch, its data
 *    swapped for the backup's and its old data kept next to it.
 *
 * Backups and restores share one lock (backupService.js).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getSetting, KNOWN_ALERTING_KEYS, MCP_SETTING_KEYS, setSettings } from '../storage/alertingSettingsStorage.js';
import {
  claimDeploying,
  getAllDeployments,
  getDeploymentById,
  getDeploymentByName,
  setDeploying,
} from '../storage/deploymentStorage.js';
import { addMonitored, isMonitored, setAlertIgnorePatterns, setAlertsEnabled } from '../storage/monitoringStorage.js';
import { applyIgnorePatternChange, normalizeIgnorePattern } from './alertingService.js';
import { broadcastRestoreProgress } from '../transport/ws.js';
import { BackupFormatError, BackupPasswordError, unpackBackup } from './backupArchive.js';
import { backupFilePath, isBackupLocked, stagingRoot, uploadFilePath, withBackupLock } from './backupService.js';
import { getBackupPassword } from './backupSettings.js';
import { resolveDeployPath, runDeploy } from './deployRunner.js';
import { createDeploymentRecord, deploymentToFields, editDeployment } from './deploymentOperations.js';
import { checkEnvFilePath } from './envFile.js';
import { readHawkeyeEnv, writeHawkeyeEnv } from './hawkeyeEnv.js';
import { DB_ENV_KEYS } from './databaseConfig.js';
import logger from './logger.js';
import * as pm2 from './pm2Service.js';
import { sharedDir } from './releases.js';

const EXPIRE_MS = 30 * 60_000;
const EXPIRED_MESSAGE = 'This restore expired, pick the backup again.';
const LOCKED_MESSAGE = 'A backup or restore is running.';
/** `.env` keys whose values a person should not see in the overview. */
const SECRET_ENV_KEY = /^AUTH_|KEY|SECRET|TOKEN|PASSWORD|HASH|SALT/;

/**
 * @typedef {import('./backupContent.js').Manifest} Manifest
 *
 * @typedef {{
 *   name: string,
 *   kind: 'new' | 'existing' | 'plain-pm2',
 *   repoUrl: string,
 *   branch: string,
 *   commit: string | null,
 *   version: string | null,
 *   deployPath: string,
 *   sharedPaths: { path: string, bytes: number }[],
 *   envFilePath: string | null,
 *   envFileNote: string | null,
 *   folderAtPath: boolean,
 *   sharedDataNow: string[],
 * }} PlanItem - `sharedDataNow` names the shared paths of the backup that
 *   already hold data on disk for a new or plain PM2 item; the restore sets
 *   them aside as `.before-restore-<time>`.
 *
 * @typedef {{
 *   alerting: boolean,
 *   mcpKeyTakenOver: boolean,
 *   envChanges: { key: string, secret: boolean }[],
 *   restartNeeded: boolean,
 * }} SettingsPlan
 *
 * @typedef {{ restoreId: string, createdAt: number, deployments: PlanItem[], settings: SettingsPlan | null }} RestorePlan
 *
 * @typedef {{
 *   restoreId: string,
 *   running: boolean,
 *   settings: null | { status: 'queued' | 'running' | 'done' | 'failed', error?: string, restartNeeded: boolean },
 *   items: { name: string, status: 'queued' | 'running' | 'done' | 'failed', error?: string }[],
 * }} RestoreState
 *
 * @typedef {{
 *   id: string,
 *   dir: string,
 *   plan: RestorePlan,
 *   deployments: Record<string, { appName: string, fields: object, envFileContent: string | null,
 *     monitoring: { monitored: boolean, alertsEnabled: boolean, alertIgnorePatterns: string[] } }>,
 *   settings: { alerting: Record<string, string>, env: Record<string, string> } | null,
 *   timer: NodeJS.Timeout,
 * }} PendingRestore
 *
 * @typedef {{ ok: false, status: number, error: string }} OperationError
 */

/** @type {PendingRestore | null} */
let pending = null;
/** @type {RestoreState | null} */
let state = null;

/**
 * Plan a restore: what happens with each deployment of the backup and with
 * its settings. Pure; `live` describes the server as it is now.
 *
 * @param {Manifest} manifest
 * @param {{ settings: { alerting: Record<string, string>, env: Record<string, string> } | null }} entries
 * @param {{
 *   deploymentNames: Set<string>,
 *   pm2Names: Set<string>,
 *   folderExists: (name: string) => boolean,
 *   deployPathOf: (name: string) => string,
 *   mcpKey: string | null,
 *   env: Record<string, string>,
 *   sharedExists: (name: string, sharedPath: string) => boolean,
 * }} live
 * @returns {Omit<RestorePlan, 'restoreId'>}
 */
export function planRestore(manifest, entries, live) {
  const deployments = manifest.deployments.map((d) => {
    const kind = live.deploymentNames.has(d.name) ? 'existing' : live.pm2Names.has(d.name) ? 'plain-pm2' : 'new';
    return {
      name: d.name,
      kind,
      repoUrl: d.repoUrl,
      branch: d.branch,
      commit: d.commit,
      version: d.version,
      deployPath: live.deployPathOf(d.name),
      sharedPaths: d.sharedPaths,
      envFilePath: d.envFile?.included ? d.envFile.path : null,
      envFileNote: d.envFile && !d.envFile.included ? d.envFile.reason : null,
      folderAtPath: kind === 'new' && live.folderExists(d.name),
      // An existing app's data is swapped right before the switch, see swapSharedData.
      sharedDataNow:
        kind === 'existing' ? [] : d.sharedPaths.map((s) => s.path).filter((p) => live.sharedExists(d.name, p)),
    };
  });

  let settings = null;
  if (manifest.settings && entries.settings) {
    const { alerting, env } = entries.settings;
    const envChanges = Object.keys(env)
      .filter((key) => !DB_ENV_KEYS.has(key) && env[key] !== live.env[key])
      .sort()
      .map((key) => ({ key, secret: SECRET_ENV_KEY.test(key) }));
    settings = {
      alerting: Object.keys(alerting).some((key) => !key.startsWith('backup.')),
      mcpKeyTakenOver: !live.mcpKey && Boolean(alerting['mcp.key']),
      envChanges,
      restartNeeded: envChanges.length > 0,
    };
  }
  return { createdAt: manifest.createdAt, deployments, settings };
}

/**
 * Throw away the prepared restore, if any.
 *
 * @returns {void}
 */
function dropPending() {
  if (!pending) return;
  clearTimeout(pending.timer);
  fs.rmSync(pending.dir, { recursive: true, force: true });
  pending = null;
}

/**
 * Read a JSON file of the unpacked backup.
 *
 * @param {string} file
 * @returns {Promise<any>}
 */
async function readJson(file) {
  return JSON.parse(await fsp.readFile(file, 'utf8'));
}

/**
 * Unpack a backup into the staging folder and plan its restore. A
 * restore that was prepared earlier and not applied is thrown away.
 *
 * @param {{ file?: string, upload?: string, password?: string }} source - A
 *   backup in the backup folder or an upload; without `password` the stored
 *   backup password is tried.
 * @param {{ loadProcessList?: () => Promise<object[]>, expireMs?: number }} [opts] - For tests.
 * @returns {Promise<{ ok: true, restoreId: string, plan: RestorePlan } | (OperationError & { needsPassword?: true })>}
 */
export async function prepareRestore(
  { file, upload, password } = {},
  { loadProcessList = pm2.loadProcessList, expireMs = EXPIRE_MS } = {},
) {
  const source = file !== undefined ? await backupFilePath(file) : await uploadFilePath(upload);
  if (!source || !fs.existsSync(source)) return { ok: false, status: 404, error: 'Backup not found.' };
  if (isBackupLocked()) return { ok: false, status: 409, error: LOCKED_MESSAGE };
  const tried = password ?? (await getBackupPassword());
  if (!tried) return { ok: false, status: 422, needsPassword: true, error: 'Enter the password of this backup.' };

  dropPending();
  const id = crypto.randomUUID();
  const dir = path.join(await stagingRoot(), `restore-${id}`);

  return withBackupLock(async () => {
    try {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      await unpackBackup(source, tried, dir);
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true });
      if (err instanceof BackupPasswordError) {
        return {
          ok: false,
          status: 422,
          needsPassword: true,
          error:
            password === undefined
              ? 'This backup was made with another password. Enter it.'
              : 'The password does not fit this backup.',
        };
      }
      if (err instanceof BackupFormatError) return { ok: false, status: 400, error: err.message };
      throw err;
    }
    if (upload !== undefined) await fsp.rm(source, { force: true });

    try {
      const manifest = await readJson(path.join(dir, 'manifest.json'));
      const deployments = {};
      for (const { name } of manifest.deployments) {
        deployments[name] = await readJson(path.join(dir, 'deployments', name, 'deployment.json'));
      }
      const settings = manifest.settings ? await readJson(path.join(dir, 'settings', 'settings.json')) : null;
      const processes = await loadProcessList();
      const plan = {
        restoreId: id,
        ...planRestore(
          manifest,
          { settings },
          {
            deploymentNames: new Set((await getAllDeployments()).map((d) => d.pm2_name)),
            pm2Names: new Set(processes.map((p) => p.name)),
            folderExists: (name) => fs.existsSync(resolveDeployPath(name)),
            deployPathOf: (name) => resolveDeployPath(name),
            mcpKey: await getSetting('mcp.key'),
            env: readHawkeyeEnv(),
            sharedExists: (appName, sharedPath) =>
              fs.lstatSync(path.join(sharedDir(resolveDeployPath(appName)), sharedPath), { throwIfNoEntry: false }) !==
              undefined,
          },
        ),
      };
      const timer = setTimeout(() => {
        if (pending?.id === id) {
          logger.info('[RESTORE] A prepared restore expired.');
          dropPending();
        }
      }, expireMs);
      timer.unref();
      pending = { id, dir, plan, deployments, settings, timer };
      return { ok: true, restoreId: id, plan };
    } catch (err) {
      await fsp.rm(dir, { recursive: true, force: true });
      return { ok: false, status: 400, error: `This backup cannot be read: ${err.message}` };
    }
  });
}

/**
 * The prepared restore with this id.
 *
 * @param {string} restoreId
 * @returns {PendingRestore | null}
 */
export function getPendingRestore(restoreId) {
  return pending && pending.id === restoreId ? pending : null;
}

/**
 * Throw away a prepared restore.
 *
 * @param {string} restoreId
 * @returns {{ ok: true } | OperationError}
 */
export function cancelRestore(restoreId) {
  if (!getPendingRestore(restoreId)) return { ok: false, status: 404, error: EXPIRED_MESSAGE };
  dropPending();
  return { ok: true };
}

/**
 * The state of the running or last restore since Hawkeye started.
 *
 * @returns {RestoreState | null}
 */
export function getRestoreState() {
  return state ? structuredClone(state) : null;
}

/**
 * Move a folder. A rename where it can; across file systems (backup folder
 * on another disk than the apps) a copy followed by removing the source.
 *
 * @param {string} src
 * @param {string} dest - Must not exist.
 * @param {{ rename?: typeof fsp.rename }} [opts] - `rename` for tests.
 * @returns {Promise<void>}
 */
export async function moveDir(src, dest, { rename = fsp.rename } = {}) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await rename(src, dest);
  } catch (err) {
    if (err.code !== 'EXDEV') throw err;
    await fsp.cp(src, dest, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    await fsp.rm(src, { recursive: true, force: true });
  }
}

/**
 * Whether something is at `target`, a link included.
 *
 * @param {string} target
 * @returns {Promise<boolean>}
 */
function exists(target) {
  return fsp.lstat(target).then(
    () => true,
    () => false,
  );
}

/** @returns {string} UTC time as YYYYMMDD-HHMMSS, for names of kept data. */
function stampNow() {
  const iso = new Date().toISOString();
  return `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`;
}

/**
 * Change the restore state and tell every client.
 *
 * @param {(current: RestoreState) => void} change
 * @returns {void}
 */
function updateState(change) {
  change(state);
  broadcastRestoreProgress(getRestoreState());
}

/**
 * Restore the settings: the alerting and MCP keys of the backup, never
 * `backup.*` and `database.*`, and the MCP key and switch only when no key is
 * set here; then every key of Hawkeye's .env except the database keys
 * (`DB_ENV_KEYS`), whatever the backup holds: an older one may hold
 * SQLITE_DB_PATH, and where the data lives is not the backup's to decide.
 *
 * @param {{ alerting: Record<string, string>, env: Record<string, string> }} settings
 * @returns {Promise<void>}
 */
async function restoreSettings(settings) {
  const keepMcpKey = Boolean(await getSetting('mcp.key'));
  const known = new Set([...KNOWN_ALERTING_KEYS, ...MCP_SETTING_KEYS]);
  const alerting = Object.fromEntries(
    Object.entries(settings.alerting ?? {}).filter(
      ([key, value]) =>
        known.has(key) && typeof value === 'string' && !(keepMcpKey && (key === 'mcp.key' || key === 'mcp.enabled')),
    ),
  );
  await setSettings(alerting);
  writeHawkeyeEnv(Object.fromEntries(Object.entries(settings.env ?? {}).filter(([key]) => !DB_ENV_KEYS.has(key))));
}

/**
 * Whether restoring the settings of a prepared restore would change the
 * sign-in: any `AUTH_` key of the backup's .env that differs from the file
 * now, such as another password hash or `AUTH_FORCE_PASSWORD_LOGIN`. The
 * restore route then asks for the same fresh confirmation as the Sign-in page.
 *
 * @param {string} restoreId
 * @returns {boolean} False for an unknown or expired restore, which fails later anyway.
 */
export function restoreChangesSignIn(restoreId) {
  const env = getPendingRestore(restoreId)?.settings?.env ?? {};
  const live = readHawkeyeEnv();
  return Object.keys(env).some((key) => key.startsWith('AUTH_') && env[key] !== live[key]);
}

/**
 * Apply the monitoring prefs of the backup. A process the backup did not
 * monitor is left as it is: stopping monitoring would delete its stored logs.
 *
 * @param {string} name
 * @param {{ monitored: boolean, alertsEnabled: boolean, alertIgnorePatterns: string[] } | undefined} monitoring
 * @returns {Promise<void>}
 */
async function restoreMonitoring(name, monitoring) {
  if (!monitoring?.monitored) return;
  if (!(await isMonitored(name))) await addMonitored(name);
  await setAlertsEnabled(name, monitoring.alertsEnabled !== false);
  let patterns = [];
  for (const value of Array.isArray(monitoring.alertIgnorePatterns) ? monitoring.alertIgnorePatterns : []) {
    const normalized = normalizeIgnorePattern(value);
    if ('error' in normalized) continue;
    const changed = applyIgnorePatternChange(patterns, { add: normalized.pattern });
    if ('patterns' in changed) patterns = changed.patterns;
  }
  await setAlertIgnorePatterns(name, patterns);
}

/** Files SQLite keeps next to a database file. They belong to it. */
const SQLITE_SIDE_FILES = ['-wal', '-shm', '-journal'];

/**
 * Rename `from` to `to` together with the SQLite side files next to `from`:
 * a database moved without its WAL lacks every commit not yet checkpointed,
 * and a WAL left behind would be replayed onto the next file at that path.
 *
 * @param {string} from
 * @param {string} to
 * @returns {Promise<void>}
 */
async function renameWithSideFiles(from, to) {
  await fsp.rename(from, to);
  for (const suffix of SQLITE_SIDE_FILES) {
    if (await exists(`${from}${suffix}`)) await fsp.rename(`${from}${suffix}`, `${to}${suffix}`);
  }
}

/**
 * Remove `target` together with the SQLite side files next to it.
 *
 * @param {string} target
 * @returns {Promise<void>}
 */
async function removeWithSideFiles(target) {
  await fsp.rm(target, { recursive: true, force: true });
  for (const suffix of SQLITE_SIDE_FILES) await fsp.rm(`${target}${suffix}`, { force: true });
}

/**
 * Stop every instance of an app, if PM2 has it.
 *
 * @param {{ loadProcessList: () => Promise<object[]>, stopProcess: (nameOrId: string | number) => Promise<void> }} pm2Ops
 * @param {string} name
 * @returns {Promise<void>}
 */
async function stopApp({ loadProcessList, stopProcess }, name) {
  // By name: PM2 then stops every instance of a cluster, not only the first.
  if ((await loadProcessList()).some((p) => p.name === name)) await stopProcess(name);
}

/**
 * The step a redeploy runs right before the switch: stop the app, keep its
 * shared data as `<path>.before-restore-<time>` and move the restored data
 * into place. Returns the undo for a deploy that fails after it. The undo
 * stops the app again first: the new release may still run, or PM2 may
 * restart it, and it must not open the data being put back.
 *
 * @param {{ name: string, root: string, incoming: { sharedPath: string, dest: string }[], stamp: string,
 *   loadProcessList: () => Promise<object[]>, stopProcess: (nameOrId: string | number) => Promise<void> }} opts
 * @returns {() => Promise<() => Promise<void>>}
 */
function swapSharedData({ name, root, incoming, stamp, loadProcessList, stopProcess }) {
  const pm2Ops = { loadProcessList, stopProcess };
  return async () => {
    await stopApp(pm2Ops, name);
    /** @type {{ live: string, kept: string | null, placed: boolean }[]} */
    const swapped = [];
    const undo = async () => {
      await stopApp(pm2Ops, name);
      for (const step of [...swapped].reverse()) {
        if (step.placed) await removeWithSideFiles(step.live);
        if (step.kept && (await exists(step.kept))) await renameWithSideFiles(step.kept, step.live);
      }
    };
    try {
      for (const { sharedPath, dest } of incoming) {
        const step = { live: path.join(root, sharedPath), kept: null, placed: false };
        swapped.push(step);
        if (await exists(step.live)) {
          step.kept = `${step.live}.before-restore-${stamp}`;
          await renameWithSideFiles(step.live, step.kept);
        }
        await fsp.rename(dest, step.live);
        step.placed = true;
      }
    } catch (err) {
      await undo();
      throw err;
    }
    return undo;
  };
}

/**
 * The env file a restore writes for a deployment, or null when the backup
 * holds none.
 *
 * @param {{ fields: object, envFileContent: string | null }} stored
 * @param {string} deployPath
 * @returns {string | null}
 */
function envTargetOf(stored, deployPath) {
  if (typeof stored.envFileContent !== 'string') return null;
  const target = checkEnvFilePath(stored.fields.pm2Options?.env_file, { deployPath });
  return target.ok ? target.path : null;
}

/**
 * Copy the env file a restore is about to overwrite to
 * `<file>.before-restore-<time>` (mode 600).
 *
 * @param {string | null} target
 * @param {string} stamp
 * @returns {Promise<{ target: string, kept: string | null } | null>} `kept`
 *   is null when there was no file yet.
 */
async function keepEnvFile(target, stamp) {
  if (!target) return null;
  if (!(await exists(target))) return { target, kept: null };
  const kept = `${target}.before-restore-${stamp}`;
  await fsp.copyFile(target, kept, fs.constants.COPYFILE_EXCL);
  await fsp.chmod(kept, 0o600);
  return { target, kept };
}

/**
 * Put back the env file {@link keepEnvFile} kept, or remove the one the
 * restore wrote where there was none.
 *
 * @param {{ target: string, kept: string | null } | null} envFile
 * @returns {Promise<void>}
 */
async function putEnvFileBack(envFile) {
  if (!envFile) return;
  if (envFile.kept) await fsp.rename(envFile.kept, envFile.target);
  else await fsp.rm(envFile.target, { force: true });
}

/**
 * Restore one deployment of a prepared restore and deploy it.
 *
 * @param {PendingRestore} restore
 * @param {string} name
 * @param {object} ops - PM2 and timing replacements for tests, passed on to runDeploy.
 * @returns {Promise<void>}
 * @throws {Error} With the reason when the item failed.
 */
async function restoreDeployment(restore, name, ops) {
  const stored = restore.deployments[name];
  const loadProcessList = ops.loadProcessList ?? pm2.loadProcessList;
  const stopProcess = ops.stopProcess ?? pm2.stopProcess;
  const deleteProcess = ops.deleteProcess ?? pm2.deleteProcess;
  const body = {
    ...stored.fields,
    appName: name,
    ...(typeof stored.envFileContent === 'string' ? { envFileContent: stored.envFileContent } : {}),
  };
  const stagedShared = path.join(restore.dir, 'deployments', name, 'shared');
  const sharedPaths = [];
  for (const sharedPath of stored.fields.sharedPaths ?? []) {
    if (await exists(path.join(stagedShared, sharedPath))) sharedPaths.push(sharedPath);
  }
  const stamp = stampNow();

  let result;
  const existing = await getDeploymentByName(name);
  if (existing) {
    if (existing.deploying) throw new Error('A deploy is in progress.');
    // What a failed deploy puts back: the record and the env file as they were.
    const previousFields = deploymentToFields(existing);
    const envFile = await keepEnvFile(envTargetOf(stored, existing.deploy_path), stamp);
    const edited = await editDeployment(existing.id, body);
    if (!edited.ok) {
      if (envFile?.kept) await fsp.rm(envFile.kept, { force: true });
      throw new Error(edited.error);
    }
    if (!(await claimDeploying(existing.id))) {
      let error = 'A deploy is in progress.';
      try {
        const reverted = await editDeployment(existing.id, previousFields);
        if (!reverted.ok) throw new Error(reverted.error);
        await putEnvFileBack(envFile);
      } catch (err) {
        error += ` Putting the previous configuration back failed: ${err.message}`;
      }
      throw new Error(error);
    }
    const root = sharedDir(existing.deploy_path);
    const incoming = [];
    try {
      try {
        for (const sharedPath of sharedPaths) {
          const dest = path.join(root, `${sharedPath}.restore-${stamp}`);
          await moveDir(path.join(stagedShared, sharedPath), dest);
          incoming.push({ sharedPath, dest });
        }
      } catch (err) {
        await setDeploying(existing.id, false);
        throw err;
      }
      const beforeActivate =
        incoming.length > 0 ? swapSharedData({ name, root, incoming, stamp, loadProcessList, stopProcess }) : null;
      const record = await readClaimed(existing.id);
      result = await runDeploy(record, {
        isRedeploy: true,
        autoConfirm: true,
        trigger: 'restore',
        ops,
        beforeActivate,
      });
    } finally {
      // Restored data that never went live (the deploy failed before the switch).
      for (const { dest } of incoming) await fsp.rm(dest, { recursive: true, force: true });
    }
    if (!result.ok) {
      let error = result.error;
      try {
        const reverted = await editDeployment(existing.id, previousFields);
        if (!reverted.ok) throw new Error(reverted.error);
        await putEnvFileBack(envFile);
        error += ' The previous configuration and env file are back.';
      } catch (err) {
        error += ` Putting the previous configuration back failed: ${err.message}`;
      }
      throw new Error(error);
    }
  } else {
    const proc = (await loadProcessList()).find((p) => p.name === name);
    const envFile = await keepEnvFile(envTargetOf(stored, resolveDeployPath(name)), stamp);
    // Validated and created first, so an entry that no longer validates touches nothing.
    const created = await createDeploymentRecord(body);
    if (!created.ok) {
      if (envFile?.kept) await fsp.rm(envFile.kept, { force: true });
      throw new Error(created.error);
    }
    const { id, deploy_path: deployPath } = created.deployment;
    if (!(await claimDeploying(id))) throw new Error('A deploy is in progress.');
    try {
      if (proc) await deleteProcess(name);
      const root = sharedDir(deployPath);
      // Only the paths the backup brings are set aside; other data stays.
      for (const sharedPath of sharedPaths) {
        const live = path.join(root, sharedPath);
        if (await exists(live)) await renameWithSideFiles(live, `${live}.before-restore-${stamp}`);
        await moveDir(path.join(stagedShared, sharedPath), live);
      }
    } catch (err) {
      await setDeploying(id, false);
      throw err;
    }
    const record = await readClaimed(id);
    result = await runDeploy(record, {
      isRedeploy: false,
      autoConfirm: true,
      trigger: 'restore',
      ops,
    });
    if (!result.ok) throw new Error(result.error);
  }
  await restoreMonitoring(name, stored.monitoring);
}

/**
 * Read a deployment whose `deploying` flag this restore just took. When the
 * read fails the flag is cleared again, since no deploy will run to do it.
 *
 * @param {string} id
 * @returns {Promise<object>}
 */
async function readClaimed(id) {
  try {
    return await getDeploymentById(id);
  } catch (err) {
    await setDeploying(id, false).catch(() => {});
    throw err;
  }
}

/**
 * Run a restore: settings first, then each deployment, one after another.
 * A failed item does not stop the next one.
 *
 * @param {PendingRestore} restore
 * @param {string[]} names
 * @param {boolean} withSettings
 * @param {object} ops
 * @returns {Promise<void>}
 */
async function runRestore(restore, names, withSettings, ops) {
  try {
    if (withSettings) {
      updateState((s) => (s.settings.status = 'running'));
      try {
        await restoreSettings(restore.settings);
        updateState((s) => (s.settings.status = 'done'));
      } catch (err) {
        logger.error(`[RESTORE] Restoring the settings failed: ${err.message}`);
        updateState((s) => Object.assign(s.settings, { status: 'failed', error: err.message }));
      }
    }
    for (const [index, name] of names.entries()) {
      updateState((s) => (s.items[index].status = 'running'));
      try {
        await restoreDeployment(restore, name, ops);
        logger.info(`[RESTORE] Restored "${name}".`);
        updateState((s) => (s.items[index].status = 'done'));
      } catch (err) {
        logger.error(`[RESTORE] Restoring "${name}" failed: ${err.message}`);
        updateState((s) => Object.assign(s.items[index], { status: 'failed', error: err.message }));
      }
    }
  } finally {
    await fsp.rm(restore.dir, { recursive: true, force: true });
    updateState((s) => (s.running = false));
  }
}

/**
 * Start a prepared restore in the background. Returns at once; progress goes
 * out as `restore_progress` over the WebSocket and through
 * {@link getRestoreState}.
 *
 * @param {string} restoreId
 * @param {{ deployments?: string[], settings?: boolean }} choice - Which items of the backup to restore.
 * @param {{ ops?: object }} [opts] - PM2 and timing replacements for tests.
 * @returns {{ ok: true, done: Promise<void> } | OperationError}
 */
export function applyRestore(restoreId, { deployments = [], settings = false } = {}, { ops = {} } = {}) {
  const restore = getPendingRestore(restoreId);
  if (!restore) return { ok: false, status: 404, error: EXPIRED_MESSAGE };
  if (!Array.isArray(deployments) || deployments.some((name) => !Object.hasOwn(restore.deployments, name))) {
    return { ok: false, status: 400, error: 'Choose deployments that are in this backup.' };
  }
  if (settings && !restore.settings) return { ok: false, status: 400, error: 'This backup holds no settings.' };
  if (deployments.length === 0 && !settings) {
    return { ok: false, status: 400, error: 'Choose at least one deployment or the settings.' };
  }
  if (isBackupLocked()) return { ok: false, status: 409, error: LOCKED_MESSAGE };

  clearTimeout(restore.timer);
  pending = null;
  // In the order of the backup.
  const names = restore.plan.deployments.map((item) => item.name).filter((name) => deployments.includes(name));
  state = {
    restoreId,
    running: true,
    settings: settings ? { status: 'queued', restartNeeded: restore.plan.settings.restartNeeded } : null,
    items: names.map((name) => ({ name, status: 'queued' })),
  };
  broadcastRestoreProgress(getRestoreState());
  logger.info(`[RESTORE] Restoring ${[...names, ...(settings ? ['settings'] : [])].join(', ')}.`);
  const done = withBackupLock(() => runRestore(restore, names, Boolean(settings), ops)).catch((err) =>
    logger.error(`[RESTORE] Restore stopped: ${err.message}`),
  );
  return { ok: true, done };
}
