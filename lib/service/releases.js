/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Release folders of a deployment.
 *
 * Every deploy builds into a folder of its own and the app path
 * (`deploy_path`, e.g. apps/my-app) is a symlink to the live one. A broken
 * build therefore never touches the running code, and going back means
 * pointing the symlink at the previous folder:
 *
 *   apps/my-app                  -> apps/.releases/my-app/20261211-171500-69bc5c5
 *   apps/.releases/my-app/       one folder per release, newest last by name
 *   apps/.shared/my-app/<path>   shared paths, linked into every release
 *
 * Shared paths are files or folders an app writes at runtime and has to keep
 * across deploys (a SQLite folder, uploads). A deployment that still has a
 * plain folder at its app path, from before releases existed, is adopted as
 * a release on its next deploy.
 *
 * This module only works on the file system. The git calls and the deploy
 * order live in deployRunner.js.
 */

import crypto from 'node:crypto';
import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** Releases kept per deployment, the live one included. */
export const KEEP_RELEASES = 3;

/** Upper bound for the shared paths of one deployment. */
export const MAX_SHARED_PATHS = 20;

/** Longest shared path accepted. */
const MAX_SHARED_PATH_LENGTH = 200;

/** `YYYYMMDD-HHMMSS-<short commit>`, the name of every release folder. */
const RELEASE_NAME = /^(\d{8})-(\d{6})-([0-9a-z]{1,40})$/;

/** Prefix of a release folder that is still being built. */
const BUILDING_PREFIX = '.building-';

/**
 * Folder that holds the releases of a deployment.
 *
 * @param {string} deployPath - App path of the deployment.
 * @returns {string}
 */
export function releasesDir(deployPath) {
  return path.join(path.dirname(deployPath), '.releases', path.basename(deployPath));
}

/**
 * Folder that holds the shared paths of a deployment.
 *
 * @param {string} deployPath - App path of the deployment.
 * @returns {string}
 */
export function sharedDir(deployPath) {
  return path.join(path.dirname(deployPath), '.shared', path.basename(deployPath));
}

/**
 * Name of a release folder: the time it was built (UTC) and its commit.
 * Names sort in the order the releases were built.
 *
 * @param {Date} date
 * @param {string | null} commit - Head commit of the release.
 * @returns {string}
 */
export function releaseName(date, commit) {
  const stamp = date.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${stamp}-${commit ? commit.slice(0, 7).toLowerCase() : 'unknown'}`;
}

/**
 * Whether a folder name is one of a release (not a build in progress or
 * anything else that ended up in the releases folder).
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isReleaseName(name) {
  return RELEASE_NAME.test(name);
}

/**
 * Validate and normalise the shared paths of a deployment.
 *
 * A shared path is relative to the repository root, stays inside it and does
 * not point into `.git` or `node_modules`, which every release has its own
 * of. Two entries may not overlap, since one would be linked over the other.
 *
 * @param {unknown} value - Array of paths, or null/undefined for none.
 * @returns {{ ok: true, paths: string[] } | { ok: false, error: string }}
 */
export function normalizeSharedPaths(value) {
  if (value == null) return { ok: true, paths: [] };
  if (!Array.isArray(value)) {
    return { ok: false, error: 'Shared paths must be a list of paths.' };
  }
  const paths = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      return { ok: false, error: 'Shared paths must be strings.' };
    }
    const trimmed = raw.trim().replace(/\/+$/, '');
    if (!trimmed) continue;
    if (trimmed.length > MAX_SHARED_PATH_LENGTH || /[\\\0]/.test(trimmed)) {
      return { ok: false, error: `Invalid shared path: ${trimmed.slice(0, 50)}` };
    }
    const normalized = path.posix.normalize(trimmed);
    const segments = normalized.split('/');
    if (
      path.posix.isAbsolute(normalized) ||
      normalized === '.' ||
      segments.includes('..') ||
      segments[0] === '.git' ||
      segments.includes('node_modules')
    ) {
      return {
        ok: false,
        error: `Shared path "${trimmed}" has to be relative to the repository, without "..", .git or node_modules.`,
      };
    }
    if (!paths.includes(normalized)) paths.push(normalized);
  }
  if (paths.length > MAX_SHARED_PATHS) {
    return { ok: false, error: `At most ${MAX_SHARED_PATHS} shared paths.` };
  }
  for (const a of paths) {
    const inside = paths.find((b) => b !== a && b.startsWith(`${a}/`));
    if (inside) {
      return { ok: false, error: `Shared paths "${a}" and "${inside}" overlap. Keep only one of them.` };
    }
  }
  return { ok: true, paths };
}

/**
 * Whether `entry` (a path relative to the repository) is a shared path or
 * lies inside one.
 *
 * @param {string} entry
 * @param {string[]} sharedPaths
 * @returns {boolean}
 */
export function isUnderSharedPath(entry, sharedPaths) {
  const clean = entry.replace(/\/+$/, '');
  return sharedPaths.some((shared) => clean === shared || clean.startsWith(`${shared}/`));
}

/** lstat that answers null for a missing path. */
async function lstatOrNull(target) {
  try {
    return await fsp.lstat(target);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** realpath that answers null for a missing path or a dangling link. */
async function realpathOrNull(target) {
  try {
    return await fsp.realpath(target);
  } catch {
    return null;
  }
}

/**
 * The folder the app path stands for right now.
 *
 * @param {string} deployPath
 * @returns {Promise<{ dir: string, legacy: boolean } | null>} `legacy` for a
 *   plain folder from before releases existed; null when nothing is there.
 */
export async function activeRelease(deployPath) {
  const stat = await lstatOrNull(deployPath);
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    const dir = await realpathOrNull(deployPath);
    return dir ? { dir, legacy: false } : null;
  }
  return stat.isDirectory() ? { dir: deployPath, legacy: true } : null;
}

/**
 * Read the `version` of a release's package.json.
 *
 * @param {string} dir
 * @returns {Promise<string | null>}
 */
async function readVersion(dir) {
  try {
    const { version } = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8'));
    return typeof version === 'string' && version.trim() ? version.trim().slice(0, 64) : null;
  } catch {
    return null;
  }
}

/**
 * The releases of a deployment, newest first.
 *
 * @param {string} deployPath
 * @returns {Promise<{ name: string, commit: string | null, version: string | null, builtAt: number, active: boolean }[]>}
 */
export async function listReleases(deployPath) {
  let names;
  try {
    names = await fsp.readdir(releasesDir(deployPath));
  } catch {
    return [];
  }
  const live = await realpathOrNull(deployPath);
  const root = await realpathOrNull(releasesDir(deployPath));
  const releases = [];
  for (const name of names.filter(isReleaseName).sort().reverse()) {
    const [, day, time, commit] = RELEASE_NAME.exec(name);
    const builtAt = Date.UTC(
      Number(day.slice(0, 4)),
      Number(day.slice(4, 6)) - 1,
      Number(day.slice(6, 8)),
      Number(time.slice(0, 2)),
      Number(time.slice(2, 4)),
      Number(time.slice(4, 6)),
    );
    releases.push({
      name,
      commit: commit === 'unknown' ? null : commit,
      version: await readVersion(path.join(releasesDir(deployPath), name)),
      builtAt,
      active: Boolean(live && root && live === path.join(root, name)),
    });
  }
  return releases;
}

/**
 * Create the folder a new release is built in. It gets its final name once
 * its commit is known, see {@link nameRelease}.
 *
 * @param {string} deployPath
 * @returns {Promise<string>} Absolute path; it does not exist yet, git clone creates it.
 */
export async function newBuildDir(deployPath) {
  await fsp.mkdir(releasesDir(deployPath), { recursive: true });
  return path.join(releasesDir(deployPath), `${BUILDING_PREFIX}${crypto.randomUUID()}`);
}

/**
 * Give a freshly cloned release its final name.
 *
 * @param {string} deployPath
 * @param {string} buildDir - From {@link newBuildDir}.
 * @param {string | null} commit
 * @param {Date} [date]
 * @returns {Promise<string>} The release folder.
 */
export async function nameRelease(deployPath, buildDir, commit, date = new Date()) {
  const dir = path.join(releasesDir(deployPath), releaseName(date, commit));
  await fsp.rename(buildDir, dir);
  return dir;
}

/**
 * Link the shared paths into a new release.
 *
 * The first time a path is shared, whatever the running release has at that
 * place is moved into the shared folder and a link is left behind, so the
 * running app keeps reading and writing the same files (a rename keeps open
 * files open). Without anything to move, an empty folder is created.
 * Whatever git put at a shared path in the new release is replaced by the
 * link.
 *
 * @param {{
 *   deployPath: string,
 *   releaseDir: string,
 *   currentDir: string | null,
 *   sharedPaths: string[],
 *   log: (line: string) => void,
 * }} opts - `currentDir` is the running release, null on a first deploy.
 * @returns {Promise<void>}
 */
export async function linkSharedPaths({ deployPath, releaseDir, currentDir, sharedPaths, log }) {
  const root = sharedDir(deployPath);
  for (const shared of sharedPaths) {
    const target = path.join(root, shared);
    const running = currentDir ? path.join(currentDir, shared) : null;
    const runningStat = running ? await lstatOrNull(running) : null;

    if (!(await lstatOrNull(target))) {
      await fsp.mkdir(path.dirname(target), { recursive: true });
      if (runningStat) {
        await fsp.rename(running, target);
        await fsp.symlink(target, running);
        log(`Moved ${shared} from the running release to ${target}\n`);
      } else {
        await fsp.mkdir(target, { recursive: true });
        log(`Created ${target} for ${shared}\n`);
      }
    } else if (runningStat && !runningStat.isSymbolicLink()) {
      // Both hold data: linking would quietly switch the app to the older copy.
      throw Object.assign(
        new Error(
          `Both the running release and ${target} have ${shared}. Move one of them away by hand, then deploy again.`,
        ),
        { permanent: true },
      );
    }

    const link = path.join(releaseDir, shared);
    await fsp.rm(link, { recursive: true, force: true });
    await fsp.mkdir(path.dirname(link), { recursive: true });
    await fsp.symlink(target, link);
  }
}

/**
 * Point the app path at a release. The new link is created next to the old
 * one and renamed over it, so the app path never goes missing.
 *
 * @param {string} deployPath
 * @param {string} releaseDir
 * @returns {Promise<void>}
 */
export async function switchRelease(deployPath, releaseDir) {
  const next = `${deployPath}.next-${crypto.randomUUID().slice(0, 8)}`;
  await fsp.symlink(releaseDir, next);
  try {
    await fsp.rename(next, deployPath);
  } catch (err) {
    await fsp.rm(next, { force: true });
    throw err;
  }
}

/**
 * Put a release live. A plain folder at the app path (from before releases
 * existed) is moved into the releases folder first, under `legacyName`, and
 * stays available to roll back to.
 *
 * @param {string} deployPath
 * @param {string} releaseDir
 * @param {string} legacyName - Release name for a plain folder at the app path.
 * @returns {Promise<string | null>} The folder that was live before, if any.
 */
export async function putLive(deployPath, releaseDir, legacyName) {
  const stat = await lstatOrNull(deployPath);
  let previous = null;
  if (stat?.isSymbolicLink()) {
    previous = await realpathOrNull(deployPath);
  } else if (stat?.isDirectory()) {
    previous = path.join(releasesDir(deployPath), legacyName);
    await fsp.mkdir(releasesDir(deployPath), { recursive: true });
    await fsp.rename(deployPath, previous);
  } else if (stat) {
    await fsp.rm(deployPath, { force: true });
  }
  await switchRelease(deployPath, releaseDir);
  return previous;
}

/**
 * Delete old releases, keeping the newest {@link KEEP_RELEASES} and always
 * the live one. Leftovers of builds that never finished go too.
 *
 * @param {string} deployPath
 * @param {{ keep?: number, building?: string | null }} [opts] - `building`
 *   is a build folder still in use, which stays.
 * @returns {Promise<string[]>} Names of the deleted folders.
 */
export async function pruneReleases(deployPath, { keep = KEEP_RELEASES, building = null } = {}) {
  let names;
  try {
    names = await fsp.readdir(releasesDir(deployPath));
  } catch {
    return [];
  }
  const live = await realpathOrNull(deployPath);
  const root = await realpathOrNull(releasesDir(deployPath));
  const isLive = (name) => Boolean(live && root && live === path.join(root, name));
  const releases = names.filter(isReleaseName).sort().reverse();
  const doomed = [
    ...releases.filter((name, i) => i >= keep && !isLive(name)),
    ...names.filter(
      (name) => name.startsWith(BUILDING_PREFIX) && path.join(releasesDir(deployPath), name) !== building,
    ),
  ];
  for (const name of doomed) {
    await fsp.rm(path.join(releasesDir(deployPath), name), { recursive: true, force: true });
  }
  return doomed;
}

/**
 * Delete everything a deployment has on disk: the app path, its releases and
 * its shared paths.
 *
 * @param {string} deployPath
 * @returns {Promise<void>}
 */
export async function deleteDeployFiles(deployPath) {
  await fsp.rm(deployPath, { recursive: true, force: true });
  await fsp.rm(releasesDir(deployPath), { recursive: true, force: true });
  await fsp.rm(sharedDir(deployPath), { recursive: true, force: true });
}

/**
 * Parse `git status --porcelain -z` output into entries.
 *
 * @param {string} output
 * @returns {{ status: string, path: string }[]}
 */
export function parseStatusEntries(output) {
  const tokens = output.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const status = token.slice(0, 2);
    entries.push({ status, path: token.slice(3) });
    // A rename or copy is followed by its source path.
    if (/[RC]/.test(status)) i += 1;
  }
  return entries;
}
