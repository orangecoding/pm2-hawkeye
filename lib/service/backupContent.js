/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Put together what a backup holds, as a folder that backupArchive.js packs:
 *
 *   manifest.json                              what is in it, read by a restore
 *   deployments/<name>/deployment.json         fields, env file content, monitoring
 *   deployments/<name>/shared/<shared path>    the app's shared data
 *   settings/settings.json                     alerting table and Hawkeye's .env
 *
 * SQLite databases in the shared data are copied with SQLite's online backup,
 * so a database the app writes to while the backup runs is copied whole.
 * Symbolic links are not copied: a restore never has to create a link.
 */

import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import config from '../config.js';
import { getAllSettings } from '../storage/alertingSettingsStorage.js';
import { getDeploymentByName } from '../storage/deploymentStorage.js';
import { getAlertPrefs, isMonitored } from '../storage/monitoringStorage.js';
import { readDeployedRevision } from './deployRunner.js';
import { deploymentToFields } from './deploymentOperations.js';
import { checkEnvFilePath, readEnvFile } from './envFile.js';
import { DB_ENV_KEYS } from './databaseConfig.js';
import { readHawkeyeEnv } from './hawkeyeEnv.js';
import { sharedDir } from './releases.js';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const SQLITE_SIDE_FILES = ['-wal', '-shm', '-journal'];

/**
 * @typedef {{
 *   name: string,
 *   repoUrl: string,
 *   branch: string,
 *   commit: string | null,
 *   version: string | null,
 *   sharedPaths: { path: string, bytes: number }[],
 *   envFile: { path: string, included: boolean, reason?: string } | null,
 * }} ManifestDeployment
 *
 * @typedef {{
 *   format: 1,
 *   createdAt: number,
 *   hawkeyeVersion: string,
 *   hostname: string,
 *   deployments: ManifestDeployment[],
 *   settings: boolean,
 * }} Manifest
 */

/**
 * Whether a file is a SQLite database, by its first 16 bytes.
 *
 * @param {string} file
 * @returns {Promise<boolean>}
 */
export async function isSqliteFile(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const head = Buffer.alloc(SQLITE_MAGIC.length);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    return bytesRead === head.length && head.equals(SQLITE_MAGIC);
  } finally {
    await handle.close();
  }
}

/**
 * Copy one SQLite database with SQLite's online backup.
 *
 * @param {string} src
 * @param {string} dest
 * @returns {Promise<void>}
 */
async function copySqlite(src, dest) {
  const db = new Database(src, { readonly: true, fileMustExist: true });
  try {
    await db.backup(dest);
  } finally {
    db.close();
  }
}

/**
 * Copy a file or folder tree: SQLite databases through their backup, other
 * files as they are, links left out and named in the log.
 *
 * @param {string} src
 * @param {string} dest
 * @param {(line: string) => void} log
 * @returns {Promise<number>} Bytes copied.
 */
async function copyEntry(src, dest, log) {
  const stat = await fsp.lstat(src);
  if (stat.isSymbolicLink()) {
    log(`Skipped the link ${src}: backups hold no links.\n`);
    return 0;
  }
  if (stat.isDirectory()) {
    await fsp.mkdir(dest, { recursive: true, mode: 0o700 });
    const names = await fsp.readdir(src);
    const sqlite = new Set();
    for (const name of names) {
      const full = path.join(src, name);
      if ((await fsp.lstat(full)).isFile() && (await isSqliteFile(full))) sqlite.add(name);
    }
    let bytes = 0;
    for (const name of names) {
      if (SQLITE_SIDE_FILES.some((suffix) => name.endsWith(suffix) && sqlite.has(name.slice(0, -suffix.length)))) {
        continue;
      }
      bytes += await copyEntry(path.join(src, name), path.join(dest, name), log);
    }
    return bytes;
  }
  if (!stat.isFile()) {
    log(`Skipped ${src}: neither a file nor a folder.\n`);
    return 0;
  }
  await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  if (await isSqliteFile(src)) await copySqlite(src, dest);
  else await fsp.copyFile(src, dest);
  return (await fsp.stat(dest)).size;
}

/**
 * The env file part of a deployment: its content when the path is one the
 * deploy form can edit and the file exists, otherwise why it is left out.
 *
 * @param {object} deployment - Deployment record.
 * @returns {{ info: ManifestDeployment['envFile'], content: string | null }}
 */
function envFileOf(deployment) {
  const envFile = deployment.pm2_options?.env_file;
  if (!envFile) return { info: null, content: null };
  const target = checkEnvFilePath(envFile, { deployPath: deployment.deploy_path });
  if (!target.ok) {
    const reason = path.isAbsolute(envFile)
      ? target.error
      : 'The env file is a path in the repository, the deploy reads it from there.';
    return { info: { path: envFile, included: false, reason }, content: null };
  }
  const { exists, content } = readEnvFile(target.path);
  if (!exists) {
    return { info: { path: envFile, included: false, reason: 'The env file does not exist.' }, content: null };
  }
  return { info: { path: envFile, included: true }, content };
}

/**
 * Stage one deployment into `deployments/<name>/`.
 *
 * @param {string} name
 * @param {string} stagingDir
 * @param {(line: string) => void} log
 * @returns {Promise<ManifestDeployment>}
 */
async function stageDeployment(name, stagingDir, log) {
  const deployment = await getDeploymentByName(name);
  if (!deployment) throw new Error(`Deployment "${name}" not found.`);
  const dir = path.join(stagingDir, 'deployments', name);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });

  const sharedPaths = [];
  for (const shared of deployment.shared_paths ?? []) {
    const src = path.join(sharedDir(deployment.deploy_path), shared);
    const exists = await fsp.lstat(src).then(
      () => true,
      () => false,
    );
    const bytes = exists ? await copyEntry(src, path.join(dir, 'shared', shared), log) : 0;
    sharedPaths.push({ path: shared, bytes });
  }

  const envFile = envFileOf(deployment);
  const prefs = await getAlertPrefs(name);
  const stored = {
    appName: name,
    fields: deploymentToFields(deployment),
    envFileContent: envFile.content,
    monitoring: {
      monitored: await isMonitored(name),
      alertsEnabled: prefs.alertsEnabled,
      alertIgnorePatterns: prefs.ignorePatterns,
    },
  };
  await fsp.writeFile(path.join(dir, 'deployment.json'), JSON.stringify(stored, null, 2), { mode: 0o600 });

  const { commit, version } = await readDeployedRevision(deployment.deploy_path);
  return {
    name,
    repoUrl: deployment.repo_url,
    branch: deployment.branch,
    commit,
    version,
    sharedPaths,
    envFile: envFile.info,
  };
}

/**
 * Write the settings part: every alerting table key except `backup.*`,
 * `auth.*` and `database.*`, and every key of Hawkeye's .env except the
 * database keys (`DB_ENV_KEYS`): a backup made on SQLite restores onto
 * PostgreSQL and back, so where the data lives is no part of it. The password switch (`auth.*`)
 * belongs to the passkeys of this server, which no backup holds: restored
 * onto a server without them it could only lock the administrator out.
 *
 * @param {string} stagingDir
 * @returns {Promise<void>}
 */
async function stageSettings(stagingDir) {
  const alerting = Object.fromEntries(
    Object.entries(await getAllSettings()).filter(
      ([key]) => !key.startsWith('backup.') && !key.startsWith('auth.') && !key.startsWith('database.'),
    ),
  );
  const env = Object.fromEntries(Object.entries(readHawkeyeEnv()).filter(([key]) => !DB_ENV_KEYS.has(key)));
  const dir = path.join(stagingDir, 'settings');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(path.join(dir, 'settings.json'), JSON.stringify({ alerting, env }, null, 2), {
    mode: 0o600,
  });
}

/**
 * Stage the content of a backup into `stagingDir`, which must exist and be
 * empty. Any failure rejects; the caller removes the folder.
 *
 * @param {{ deployments: string[], settings: boolean }} choice
 * @param {string} stagingDir
 * @param {(line: string) => void} [log] - Gets notes such as skipped links.
 * @returns {Promise<Manifest>}
 */
export async function stageBackup({ deployments, settings }, stagingDir, log = () => {}) {
  const staged = [];
  for (const name of deployments) staged.push(await stageDeployment(name, stagingDir, log));
  if (settings) await stageSettings(stagingDir);
  const manifest = {
    format: 1,
    createdAt: Date.now(),
    hawkeyeVersion: config.APP_VERSION,
    hostname: os.hostname(),
    deployments: staged,
    settings: Boolean(settings),
  };
  await fsp.writeFile(path.join(stagingDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return manifest;
}
