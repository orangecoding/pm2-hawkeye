/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Deployment operations shared by the HTTP API and the MCP server.
 *
 * Validation lives here, at the trust boundary both transports cross, and
 * every function answers with a plain result object (`{ ok: false, status,
 * error }` for expected failures) that each transport maps onto its own
 * error format.
 */

import path from 'node:path';
import {
  validateAppName,
  validateRepoUrl,
  validateBranch,
  resolveDeployPath,
  runDeploy,
  runRollback,
  runRestart,
  resolveConfirmation,
} from './deployRunner.js';
import {
  checkEnvFilePath,
  envFileNames,
  normalizeEnvContent,
  readEnvFile,
  updateEnvContent,
  writeEnvFile,
} from './envFile.js';
import { isReleaseName, normalizeSharedPaths } from './releases.js';
import { normalizeHealthUrl } from './healthCheck.js';
import {
  createDeployment,
  updateDeployment,
  getDeploymentByName,
  getDeploymentById,
  claimDeploying,
  deleteDeployment,
  DEFAULT_WATCH_INTERVAL_MINUTES,
} from '../storage/deploymentStorage.js';
import logger from './logger.js';

/** Upper bound for the branch-watch poll interval (24 hours, in minutes). */
const MAX_WATCH_INTERVAL_MINUTES = 1440;

/** Most instances a deployment runs in cluster mode. */
export const MAX_CLUSTER_INSTANCES = 10;

/**
 * @typedef {{ ok: false, status: number, error: string }} OperationError
 */

/** True for a non-null object that is not an array. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalise the branch-watching fields of a deployment request body.
 *
 * @param {object} body - Parsed request body.
 * @returns {{ ok: true, watchEnabled: boolean, watchIntervalMinutes: number } | { ok: false, error: string }}
 */
function parseWatchFields(body) {
  const minutes = Number(body.watchIntervalMinutes ?? DEFAULT_WATCH_INTERVAL_MINUTES);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_WATCH_INTERVAL_MINUTES) {
    return {
      ok: false,
      error: `Invalid watch interval. Use a whole number of minutes between 1 and ${MAX_WATCH_INTERVAL_MINUTES}.`,
    };
  }
  return { ok: true, watchEnabled: body.watchEnabled === true, watchIntervalMinutes: minutes };
}

/**
 * Validate how PM2 runs the app: one process in fork mode, or 1 to
 * MAX_CLUSTER_INSTANCES instances in cluster mode. `exec_mode` comes back as
 * `fork` or `cluster` and `instances` as a number, each only when it was set.
 *
 * @param {object} pm2Options - The PM2 options of the request, a plain object.
 * @returns {{ ok: true, pm2Options: object } | { ok: false, error: string }}
 */
function parseRunMode(pm2Options) {
  const mode = String(pm2Options.exec_mode ?? 'fork').replace(/_mode$/, '');
  if (mode !== 'fork' && mode !== 'cluster') {
    return { ok: false, error: 'Exec mode must be fork or cluster.' };
  }
  const raw = pm2Options.instances ?? 1;
  const instances = typeof raw === 'string' && /^\s*\d+\s*$/.test(raw) ? Number(raw) : raw;
  if (mode === 'cluster' && !(Number.isInteger(instances) && instances >= 1 && instances <= MAX_CLUSTER_INSTANCES)) {
    return {
      ok: false,
      error: `Cluster mode runs between 1 and ${MAX_CLUSTER_INSTANCES} instances. Use a whole number.`,
    };
  }
  if (mode === 'fork' && instances !== 1) {
    return { ok: false, error: 'Fork mode runs one instance. Turn on cluster mode to run more.' };
  }
  const normalized = { ...pm2Options };
  if (pm2Options.exec_mode != null) normalized.exec_mode = mode;
  if (pm2Options.instances != null) normalized.instances = instances;
  return { ok: true, pm2Options: normalized };
}

/**
 * Validate and normalise the editable fields of a deployment, shared by
 * create and update.
 *
 * Every field that later reaches git, a shell or PM2 is type-checked here:
 * the branch in particular is passed to `git fetch origin <branch>` as an
 * argument, so a value starting with `-` would be read as an option.
 *
 * @param {object} body - Deployment fields in camelCase.
 * @returns {{ ok: true, fields: object } | { ok: false, error: string }}
 */
export function parseDeploymentFields(body) {
  const {
    repoUrl,
    branch = 'master',
    startScript = 'index.js',
    installCmd = 'npm install',
    buildCmd = '',
    preSetupScript = '',
    postSetupScript = '',
    envVars = {},
    pm2Options = {},
  } = body;

  if (!validateRepoUrl(repoUrl)) {
    return {
      ok: false,
      error:
        'Invalid repo URL. Accepted: HTTPS GitHub/GitLab URLs or SSH git URLs (e.g. git@github.com:user/repo.git).',
    };
  }
  if (!validateBranch(branch)) {
    return { ok: false, error: 'Invalid branch name.' };
  }
  if (typeof startScript !== 'string' || !startScript.trim()) {
    return { ok: false, error: 'Start script must be a non-empty string.' };
  }
  if (typeof installCmd !== 'string' || !installCmd.trim()) {
    return { ok: false, error: 'Install command must be a non-empty string.' };
  }
  for (const [label, value] of [
    ['Build command', buildCmd],
    ['Pre-setup script', preSetupScript],
    ['Post-setup script', postSetupScript],
  ]) {
    if (value !== null && typeof value !== 'string') {
      return { ok: false, error: `${label} must be a string.` };
    }
  }
  if (!isPlainObject(envVars) || !Object.values(envVars).every((v) => typeof v === 'string')) {
    return { ok: false, error: 'Environment variables must be an object of strings.' };
  }
  if (!isPlainObject(pm2Options)) {
    return { ok: false, error: 'PM2 options must be an object.' };
  }
  const runMode = parseRunMode(pm2Options);
  if (!runMode.ok) {
    return { ok: false, error: runMode.error };
  }

  const watch = parseWatchFields(body);
  if (!watch.ok) {
    return { ok: false, error: watch.error };
  }
  const shared = normalizeSharedPaths(body.sharedPaths);
  if (!shared.ok) {
    return { ok: false, error: shared.error };
  }
  const health = normalizeHealthUrl(body.healthUrl);
  if (!health.ok) {
    return { ok: false, error: health.error };
  }

  return {
    ok: true,
    fields: {
      repoUrl,
      branch,
      startScript: startScript.trim(),
      installCmd: installCmd.trim(),
      buildCmd: buildCmd || null,
      preSetupScript: preSetupScript || null,
      postSetupScript: postSetupScript || null,
      envVars,
      pm2Options: runMode.pm2Options,
      watchEnabled: watch.watchEnabled,
      watchIntervalMinutes: watch.watchIntervalMinutes,
      discardLocalChanges: body.discardLocalChanges === true,
      sharedPaths: shared.paths,
      healthUrl: health.url,
    },
  };
}

/**
 * Map a stored deployment record onto the camelCase fields
 * `parseDeploymentFields` accepts, so a partial update can be merged over
 * the current values and validated as a whole.
 *
 * @param {object} record - Deployment record from deploymentStorage.
 * @returns {object}
 */
export function deploymentToFields(record) {
  return {
    repoUrl: record.repo_url,
    branch: record.branch,
    startScript: record.start_script,
    installCmd: record.install_cmd,
    buildCmd: record.build_cmd ?? '',
    preSetupScript: record.pre_setup_script ?? '',
    postSetupScript: record.post_setup_script ?? '',
    envVars: record.env_vars ?? {},
    pm2Options: record.pm2_options ?? {},
    watchEnabled: record.watch_enabled === 1,
    watchIntervalMinutes: record.watch_interval_minutes,
    discardLocalChanges: record.discard_local_changes === 1,
    sharedPaths: record.shared_paths ?? [],
    healthUrl: record.health_url ?? '',
  };
}

/**
 * Check the env file content a create or update sent along, if any. It is
 * written to the deployment's env file (`pm2Options.env_file`), which has to
 * be an absolute path outside the app folder, see envFile.js.
 *
 * @param {object} body - Request body; `envFileContent` is optional.
 * @param {object} pm2Options - The validated PM2 options of the deployment.
 * @param {string} deployPath - The deployment's app path.
 * @returns {{ ok: true, write: { path: string, content: string } | null } | { ok: false, error: string }}
 *   `write` is null when no content was sent: the file stays as it is.
 */
function prepareEnvFile(body, pm2Options, deployPath) {
  if (body.envFileContent === undefined) return { ok: true, write: null };
  const content = normalizeEnvContent(body.envFileContent);
  if (!content.ok) return content;
  const target = checkEnvFilePath(pm2Options?.env_file, { deployPath });
  if (!target.ok) return target;
  return { ok: true, write: { path: target.path, content: content.content } };
}

/**
 * Write what {@link prepareEnvFile} accepted.
 *
 * @param {{ path: string, content: string } | null} write
 * @param {string} appName - For the log.
 * @returns {{ ok: true } | OperationError}
 */
function applyEnvFile(write, appName) {
  if (!write) return { ok: true };
  try {
    writeEnvFile(write.path, write.content);
  } catch (err) {
    logger.error(`[DEPLOY] Could not write the env file of "${appName}" at ${write.path}: ${err.message}`);
    return { ok: false, status: 500, error: `Could not write ${write.path}: ${err.message}` };
  }
  logger.info(`[DEPLOY] Wrote the env file of "${appName}" at ${write.path}`);
  return { ok: true };
}

/**
 * Validate a new deployment, write its env file and create its record,
 * without deploying. A restore awaits the deploy itself; everything else
 * goes through {@link startDeployment}.
 *
 * @param {object} body - `appName` plus the deployment fields in camelCase,
 *   and optionally `envFileContent`.
 * @returns {Promise<{ ok: true, deployment: object } | OperationError>}
 */
export async function createDeploymentRecord(body) {
  const { appName } = body;
  if (!validateAppName(appName)) {
    return {
      ok: false,
      status: 400,
      error:
        'Invalid app name. Use alphanumeric characters, dashes, and underscores (max 64 chars), not only digits and not "all".',
    };
  }

  const parsed = parseDeploymentFields(body);
  if (!parsed.ok) {
    return { ok: false, status: 400, error: parsed.error };
  }

  let deployPath;
  try {
    deployPath = resolveDeployPath(appName);
  } catch {
    return { ok: false, status: 400, error: 'Deploy path would escape the base directory.' };
  }

  const envFile = prepareEnvFile(body, parsed.fields.pm2Options, deployPath);
  if (!envFile.ok) {
    return { ok: false, status: 400, error: envFile.error };
  }

  if (await getDeploymentByName(appName)) {
    return {
      ok: false,
      status: 409,
      error: `A deployment named "${appName}" already exists. Use the redeploy endpoint to update it.`,
    };
  }

  // Before the first deploy, which reads it when it starts the app.
  const written = applyEnvFile(envFile.write, appName);
  if (!written.ok) return written;

  const record = await createDeployment({ pm2Name: appName, deployPath, ...parsed.fields });
  return { ok: true, deployment: await getDeploymentById(record.id) };
}

/**
 * Create a deployment record and start its first deploy in the background.
 * Progress streams over the WebSocket and into the run log of `deployRunner`.
 *
 * @param {object} body - `appName` plus the deployment fields in camelCase.
 * @param {{ trigger?: 'manual' | 'mcp' }} [opts] - Who starts the deploy, kept
 *   in the deploy history.
 * @returns {Promise<{ ok: true, deploymentId: string } | OperationError>}
 */
export async function startDeployment(body, { trigger = 'manual' } = {}) {
  const created = await createDeploymentRecord(body);
  if (!created.ok) return created;
  const { deployment } = created;

  // Taken before the answer goes out, so a request that follows at once (a
  // delete, say) is refused while the first deploy runs.
  if (!(await claimDeploying(deployment.id))) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }

  // Fire-and-forget: runDeploy never throws, it reports through its run log.
  runDeploy(deployment, { isRedeploy: false, trigger }).catch(() => {});

  logger.info(`[DEPLOY] Started deployment for "${deployment.pm2_name}" from ${deployment.repo_url}`);
  return { ok: true, deploymentId: deployment.id };
}

/**
 * Replace the editable fields of a deployment, and write its env file when
 * `envFileContent` came along. Does not redeploy; changes take effect on the
 * next deploy or restart (see {@link startRestart}), and a changed
 * repository URL or branch on the next deploy.
 *
 * @param {string} id - Deployment id.
 * @param {object} body - Deployment fields in camelCase.
 * @returns {Promise<{ ok: true, deployment: object } | OperationError>}
 */
export async function editDeployment(id, body) {
  const deployment = await getDeploymentById(id);
  if (!deployment) {
    return { ok: false, status: 404, error: 'Deployment not found.' };
  }
  if (deployment.deploying) {
    return { ok: false, status: 409, error: 'Cannot edit a deployment that is currently in progress.' };
  }

  const parsed = parseDeploymentFields(body);
  if (!parsed.ok) {
    return { ok: false, status: 400, error: parsed.error };
  }
  const envFile = prepareEnvFile(body, parsed.fields.pm2Options, deployment.deploy_path);
  if (!envFile.ok) {
    return { ok: false, status: 400, error: envFile.error };
  }
  const written = applyEnvFile(envFile.write, deployment.pm2_name);
  if (!written.ok) return written;

  await updateDeployment(id, parsed.fields);
  logger.info(`[DEPLOY] Updated deployment record for "${deployment.pm2_name}"`);
  return { ok: true, deployment: await getDeploymentById(id) };
}

/**
 * Start a redeploy (fetch, install, build, restart) in the background.
 *
 * @param {string} id - Deployment id.
 * @param {{ autoConfirm?: boolean, trigger?: 'manual' | 'mcp' }} [opts] -
 *   `autoConfirm` discards tracked local changes instead of waiting for
 *   someone to confirm it. `trigger` says who starts the deploy, kept in the
 *   deploy history.
 * @returns {Promise<{ ok: true, deploymentId: string } | OperationError>}
 */
export async function startRedeploy(id, { autoConfirm = false, trigger = 'manual' } = {}) {
  const deployment = await getDeploymentById(id);
  if (!deployment) {
    return { ok: false, status: 404, error: 'Deployment not found.' };
  }
  if (deployment.deploying) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }

  if (!(await claimDeploying(id))) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }

  runDeploy(deployment, { isRedeploy: true, autoConfirm, trigger }).catch(() => {});

  logger.info(`[DEPLOY] Started redeploy for "${deployment.pm2_name}"`);
  return { ok: true, deploymentId: deployment.id };
}

/**
 * Read an env file for the deploy form. A path that cannot be edited there
 * (relative, inside the app folder, Hawkeye's own .env) is answered with the
 * reason instead of its content.
 *
 * @param {{ path?: unknown, deploymentId?: unknown, appName?: unknown }} query -
 *   `deploymentId` for a deployment being edited, `appName` for a new one:
 *   either gives the app folder the file must stay out of.
 * @returns {Promise<{ ok: true, file: { path: string, editable: boolean, reason?: string, exists?: boolean, content?: string } } | OperationError>}
 */
export async function readDeploymentEnvFile({ path: target, deploymentId, appName } = {}) {
  let deployPath;
  if (deploymentId) {
    const deployment = typeof deploymentId === 'string' ? await getDeploymentById(deploymentId) : null;
    if (!deployment) {
      return { ok: false, status: 404, error: 'Deployment not found.' };
    }
    deployPath = deployment.deploy_path;
  } else if (validateAppName(appName)) {
    try {
      deployPath = resolveDeployPath(appName);
    } catch {
      // Not a usable name: nothing to compare against.
    }
  }

  const shown = typeof target === 'string' ? target : '';
  const checked = checkEnvFilePath(target, { deployPath });
  if (!checked.ok) {
    return { ok: true, file: { path: shown, editable: false, reason: checked.error } };
  }
  try {
    const { exists, content } = readEnvFile(checked.path);
    return { ok: true, file: { path: shown, editable: true, exists, content } };
  } catch (err) {
    return { ok: true, file: { path: shown, editable: false, reason: err.message } };
  }
}

/**
 * Set and remove single variables in a deployment's env file on disk, for
 * agents: they name what to change and never get to see a value. The file is
 * the one in `pm2_options.env_file`, under the same rules as the deploy form
 * (absolute, outside the app folder, see envFile.js); a missing one is
 * created with its folder. Takes effect on the next restart or deploy.
 *
 * @param {string} id - Deployment id.
 * @param {{ set?: Record<string, string>, unset?: string[] }} changes
 * @returns {Promise<{ ok: true, file: { path: string, created: boolean, changed: string[], added: string[], removed: string[], missing: string[], names: string[] } }
 *   | OperationError>} `names` are all variables in the file afterwards.
 */
export async function updateDeploymentEnvFile(id, changes) {
  const deployment = await getDeploymentById(id);
  if (!deployment) {
    return { ok: false, status: 404, error: 'Deployment not found.' };
  }
  if (deployment.deploying) {
    return { ok: false, status: 409, error: 'Cannot change the env file while a deploy is in progress.' };
  }
  const envFile = deployment.pm2_options?.env_file;
  if (!envFile) {
    return {
      ok: false,
      status: 400,
      error: `${deployment.pm2_name} has no env file. Set pm2Options.env_file to an absolute path outside the app folder first, e.g. ${path.join(path.dirname(deployment.deploy_path), '.shared', deployment.pm2_name, '.env')}.`,
    };
  }
  const target = checkEnvFilePath(envFile, { deployPath: deployment.deploy_path });
  if (!target.ok) {
    return { ok: false, status: 400, error: target.error };
  }

  let current;
  try {
    current = readEnvFile(target.path);
  } catch (err) {
    return { ok: false, status: 400, error: err.message };
  }
  const updated = updateEnvContent(current.content, changes);
  if (!updated.ok) {
    return { ok: false, status: 400, error: updated.error };
  }
  const content = normalizeEnvContent(updated.content);
  if (!content.ok) {
    return { ok: false, status: 400, error: content.error };
  }

  const written = applyEnvFile({ path: target.path, content: content.content }, deployment.pm2_name);
  if (!written.ok) return written;
  const { changed, added, removed, missing } = updated;
  return {
    ok: true,
    file: {
      path: target.path,
      created: !current.exists,
      changed,
      added,
      removed,
      missing,
      names: envFileNames(content.content),
    },
  };
}

/**
 * Restart a deployed app with its saved configuration (env file, variables,
 * PM2 options), without clone and build, in the background. The health
 * check of a deploy follows; the run shows like a deploy.
 *
 * @param {string} id - Deployment id.
 * @returns {Promise<{ ok: true, deploymentId: string } | OperationError>}
 */
export async function startRestart(id) {
  const deployment = await getDeploymentById(id);
  if (!deployment) {
    return { ok: false, status: 404, error: 'Deployment not found.' };
  }
  if (deployment.deploying) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }
  if (deployment.last_deployed_at == null) {
    return {
      ok: false,
      status: 409,
      error: `${deployment.pm2_name} has not been deployed yet. Deploy it once first.`,
    };
  }

  if (!(await claimDeploying(id))) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }

  runRestart(deployment).catch(() => {});

  logger.info(`[DEPLOY] Started a restart with the saved configuration for "${deployment.pm2_name}"`);
  return { ok: true, deploymentId: deployment.id };
}

/**
 * Put an earlier release of a deployment live again, in the background. The
 * run shows up in the run log and over the WebSocket like a deploy.
 *
 * @param {string} id - Deployment id.
 * @param {{ release?: unknown }} [opts] - Name of the release to go back to;
 *   the one before the live release when left out.
 * @returns {Promise<{ ok: true, deploymentId: string } | OperationError>}
 */
export async function startRollback(id, { release } = {}) {
  const deployment = await getDeploymentById(id);
  if (!deployment) {
    return { ok: false, status: 404, error: 'Deployment not found.' };
  }
  if (release != null && (typeof release !== 'string' || !isReleaseName(release))) {
    return { ok: false, status: 400, error: 'Invalid release name.' };
  }
  if (deployment.deploying) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }

  if (!(await claimDeploying(id))) {
    return { ok: false, status: 409, error: 'A deployment is already in progress for this app.' };
  }

  runRollback(deployment, { release: release ?? null }).catch(() => {});

  logger.info(`[DEPLOY] Started rollback for "${deployment.pm2_name}"${release ? ` to ${release}` : ''}`);
  return { ok: true, deploymentId: deployment.id };
}

/**
 * Answer the pending question of a running deploy: tracked local changes in
 * the running release, or files the new release would not have.
 *
 * @param {string} id - Deployment id.
 * @param {boolean} confirmed - True leaves them behind and continues, false cancels.
 * @returns {{ ok: true } | OperationError}
 */
export function confirmDeployment(id, confirmed) {
  if (!resolveConfirmation(id, confirmed)) {
    return { ok: false, status: 409, error: 'No confirmation is pending for this deployment. It may have timed out.' };
  }
  logger.info(`[DEPLOY] Confirmation ${confirmed ? 'accepted' : 'rejected'} for deployment "${id}"`);
  return { ok: true };
}

/**
 * Delete a deployment record. The PM2 process and the directory on disk stay.
 *
 * @param {string} id - Deployment id.
 * @returns {Promise<{ ok: true } | OperationError>}
 */
export async function removeDeployment(id) {
  const deployment = await getDeploymentById(id);
  if (!deployment) {
    return { ok: false, status: 404, error: 'Deployment not found.' };
  }
  if (deployment.deploying) {
    return { ok: false, status: 409, error: 'Cannot delete a deployment that is currently in progress.' };
  }
  await deleteDeployment(id);
  logger.info(`[DEPLOY] Deleted deployment record for "${deployment.pm2_name}"`);
  return { ok: true };
}
