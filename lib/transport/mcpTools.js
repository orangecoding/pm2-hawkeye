/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Tool registry of the MCP server.
 *
 * Every tool an agent can call is one entry in `TOOLS`. Its `access` decides
 * the default state (read tools are on, write and destructive tools are off
 * until the user turns them on in Settings) and the MCP annotations. Handlers
 * call the same service functions as the HTTP routes, return plain data and
 * throw an Error with a readable message for anything the agent should see as
 * a failed call.
 */

import { z } from 'zod';
import * as pm2 from '../service/pm2Service.js';
import * as logLevel from '../service/logLevelService.js';
import { detectLogLevel } from '../service/logLevel.js';
import { getDeployRun } from '../service/deployRunner.js';
import { getLastHostReading } from '../service/hostMetricsCollector.js';
import {
  resolvePm2Name,
  removeProcess,
  runLifecycle,
  triggerAction,
  setMonitoring,
  getMetricsHistory,
  getStoredLogPage,
  MAX_LOG_PAGE_SIZE,
} from '../service/processOperations.js';
import {
  startDeployment,
  editDeployment,
  startRedeploy,
  startRollback,
  startRestart,
  updateDeploymentEnvFile,
  confirmDeployment,
  removeDeployment,
  deploymentToFields,
} from '../service/deploymentOperations.js';
import { getAllDeployments, getDeploymentById, getDeploymentByName } from '../storage/deploymentStorage.js';
import { listReleases } from '../service/releases.js';
import { createBackup } from '../service/backupService.js';
import { getByPm2Name } from '../storage/monitoringStorage.js';
import { getHostMetricsWindow } from '../storage/hostMetricsStorage.js';
import { findConnection, listConnections, loadSchema, runQuery } from '../service/sqlExplorer.js';
import { buildProcessList } from './ws.js';

/**
 * @typedef {'read' | 'write' | 'destructive'} ToolAccess
 */

/**
 * @typedef {Object} ToolContext
 * @property {{ name: string, identity: string }} actor - Who calls, for the audit log.
 */

/**
 * @typedef {Object} ToolDefinition
 * @property {string} name
 * @property {string} title
 * @property {string} description - What the agent reads to decide when to call it.
 * @property {string} summary - One line for the Settings page.
 * @property {ToolAccess} access
 * @property {boolean} [runsCode] - Runs code from a repository or setup script on the server.
 * @property {Record<string, import('zod').ZodType>} inputSchema - Zod raw shape.
 * @property {(args: object, ctx: ToolContext) => Promise<object>} run
 */

/** Same rule as the `:id` parameter of the HTTP API: a pm_id or a PM2 name. */
const processRef = z
  .string()
  .regex(/^[\w .@:+-]{1,128}$/, 'Use a pm_id or a PM2 process name.')
  .describe('PM2 process: its name (every instance of a cluster app) or a numeric pm_id (that one instance).');

const deploymentRef = z.string().min(1).max(128).describe('Deployment id (UUID) or app name.');

const STORED_LEVELS = ['error', 'warn', 'info', 'debug'];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Editable deployment fields, shared by create and update. */
const deploymentFieldShape = {
  repoUrl: z.string().describe('HTTPS GitHub/GitLab URL or SSH git URL.'),
  branch: z.string().describe('Branch to deploy. Default master.'),
  startScript: z.string().describe('Script PM2 starts, relative to the repository. Default index.js.'),
  installCmd: z.string().describe('Install command, or "skip". Default npm install.'),
  buildCmd: z.string().describe('Build command, empty for none.'),
  preSetupScript: z.string().describe('Shell script run in the deploy base directory before the clone.'),
  postSetupScript: z.string().describe('Shell script run in the app directory after the build.'),
  envVars: z.record(z.string(), z.string()).describe('Environment variables of the app.'),
  pm2Options: z
    .record(z.string(), z.unknown())
    .describe(
      'PM2 options such as max_memory_restart. exec_mode is fork (one instance) or cluster with instances 1 to 10; ' +
        'deploys reload cluster instances one by one, a switch between the modes restarts the app once.',
    ),
  watchEnabled: z.boolean().describe('Redeploy automatically when the branch gets new commits.'),
  watchIntervalMinutes: z.number().int().min(1).max(1440).describe('Minutes between branch checks.'),
  discardLocalChanges: z
    .boolean()
    .describe('Discard tracked local changes in the running release on every redeploy without asking.'),
  sharedPaths: z
    .array(z.string())
    .describe(
      'Files or folders, relative to the repository, that every release links to instead of getting its own copy: data the app writes at runtime, such as a SQLite folder.',
    ),
  healthUrl: z
    .string()
    .describe(
      'http(s) address that has to answer with 2xx after a deploy, or the deploy is rolled back. Empty for none.',
    ),
};

/** Rows an SQL tool returns unless the agent asks for another number. */
const SQL_ROW_LIMIT = 100;

/** Inputs shared by the SQL tools. */
const sqlShape = {
  connection: z.string().min(1).max(128).describe('SQL connection: its id or its name, as list_databases lists them.'),
  database: z
    .string()
    .min(1)
    .max(63)
    .optional()
    .describe("Another database on the same PostgreSQL server. Leave it out for the connection's own."),
  sql: z.string().min(1).max(100_000).describe('One SQL statement.'),
  limit: z.number().int().min(1).max(1000).optional().describe(`Most rows to return. Default ${SQL_ROW_LIMIT}.`),
};

/**
 * Throw the error of a failed operation result, return the result otherwise.
 *
 * @template T
 * @param {T} result - Result of a processOperations or deploymentOperations call.
 * @returns {T}
 */
function unwrap(result) {
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result;
}

/**
 * Find a running PM2 process or fail the call.
 *
 * @param {string} ref - pm_id or name.
 * @returns {Promise<object>} Raw PM2 descriptor.
 */
async function requireProcess(ref) {
  const proc = await pm2.findProcess(ref);
  if (!proc) {
    throw new Error(`Process not found: ${ref}`);
  }
  return proc;
}

/**
 * Find a deployment by id or app name or fail the call.
 *
 * @param {string} ref - Deployment id or app name.
 * @returns {Promise<object>} Deployment record.
 */
async function requireDeployment(ref) {
  const deployment = UUID_PATTERN.test(ref) ? await getDeploymentById(ref) : await getDeploymentByName(ref);
  if (!deployment) {
    throw new Error(`Deployment not found: ${ref}`);
  }
  return deployment;
}

/**
 * Describe a deployment for an agent. Environment variable values are left
 * out, so secrets of the deployed apps never end up in the agent's context;
 * only their names are listed.
 *
 * @param {object} record - Deployment record.
 * @returns {object}
 */
function describeDeployment(record) {
  const { env_vars: envVars, ...rest } = record;
  const run = getDeployRun(record.id);
  return {
    ...rest,
    deploying: Boolean(record.deploying),
    env_var_names: Object.keys(envVars ?? {}),
    last_run: run
      ? { status: run.status, stage: run.stage, startedAt: run.startedAt, finishedAt: run.finishedAt }
      : null,
  };
}

/**
 * Describe a SQL Explorer connection for an agent, never with a password.
 * `usableByTools` is false when Hawkeye keeps no password for it: an agent
 * cannot type one.
 *
 * @param {object} connection - As listConnections returns it.
 * @returns {object}
 */
function describeConnection(connection) {
  const target =
    connection.type === 'postgres'
      ? { host: connection.host, port: connection.port, user: connection.user, database: connection.database }
      : { path: connection.path };
  return {
    id: connection.id,
    name: connection.name,
    type: connection.type,
    readOnly: connection.readOnly,
    ...target,
    usableByTools: connection.type === 'sqlite' || connection.rememberPassword === 'always' || connection.hasPassword,
  };
}

/**
 * Find a SQL Explorer connection by id or name or fail the call.
 *
 * @param {string} ref
 * @returns {Promise<object>} The connection as listConnections describes it.
 */
async function requireConnection(ref) {
  return unwrap(await findConnection(ref)).connection;
}

/**
 * The answer of a SQL tool from a SQL Explorer result, or a failed call
 * with what the database said.
 *
 * @param {object} result - `result` of runQuery or loadSchema.
 * @returns {object} The result without its status and without the grid's edit info.
 */
function sqlAnswer(result) {
  if (result.status === 'password') {
    throw new Error(
      'Hawkeye keeps no password for this connection, so tools cannot connect. Set Remember password to Always in its settings, or enter the password in SQL Explorer when it is kept until restart.',
    );
  }
  if (result.status === 'confirm') {
    throw new Error(
      `This ${result.command || 'statement'} changes data, and query_database only reads. write_database runs it; it is off until the user turns it on in Hawkeye's settings.`,
    );
  }
  if (result.status !== 'ok') {
    throw new Error(
      [result.error, result.detail && `Detail: ${result.detail}`, result.hint && `Hint: ${result.hint}`]
        .filter(Boolean)
        .join(' '),
    );
  }
  const answer = { ...result };
  delete answer.status;
  delete answer.editable;
  return answer;
}

/**
 * Run a PM2 lifecycle command on a process (a name: every instance of the
 * app, one after another) and answer with its fresh details.
 *
 * @param {'restart'|'stop'|'start'} command
 * @returns {ToolDefinition['run']}
 */
function lifecycle(command) {
  return async ({ process }, { actor }) => {
    const result = unwrap(await runLifecycle(process, command, { actor }));
    return { ok: true, details: result.details };
  };
}

/** @type {ToolDefinition[]} */
export const TOOLS = [
  // Read ──────────────────────────────────────────────────────────────────
  {
    name: 'list_processes',
    title: 'List processes',
    access: 'read',
    summary: 'Every PM2 app with status, CPU, memory, uptime, restarts and instances.',
    description:
      'List every PM2 app with status, CPU (percent), memory (bytes), uptime (epoch ms of the start), restarts and whether Hawkeye monitors it (stores its logs and metrics). One entry per app name: for a cluster app CPU, memory and restarts are the sums over its instances, and instances lists each one with its pm_id and own numbers. Also returns the current host CPU, RAM and disk usage.',
    inputSchema: {},
    run: async () => {
      const list = await buildProcessList();
      return { processes: list.items, host: list.hostCurrent };
    },
  },
  {
    name: 'get_process',
    title: 'Get process details',
    access: 'read',
    summary: 'Details and live application metrics of one process.',
    description:
      'Details of one PM2 process: status, CPU, memory, uptime, restarts, interpreter, paths, and the latest value of every application metric it reports (heap, event loop, custom tx2 metrics). By name it covers every instance of a cluster app (sums, each instance under instances, metrics combined by their aggregation), by pm_id one instance.',
    inputSchema: { process: processRef },
    run: async ({ process }) => {
      const details = await pm2.loadProcessDetails(process);
      if (!details) throw new Error(`Process not found: ${process}`);
      return { ...details, isMonitored: Boolean(await getByPm2Name(details.process.name)) };
    },
  },
  {
    name: 'get_logs',
    title: 'Read logs',
    access: 'read',
    summary: 'Recent log lines, filterable by level. Stored history for monitored processes.',
    description: `Recent log lines of a process, newest first. For a monitored process the lines come from Hawkeye's database and can be paged back with nextCursor (pass its before and beforeId). For any other process they are the tail of its PM2 log files. level keeps only lines with that detected level. At most ${MAX_LOG_PAGE_SIZE} lines per call.`,
    inputSchema: {
      process: processRef,
      limit: z.number().int().min(1).max(MAX_LOG_PAGE_SIZE).optional().describe('Lines to return. Default 100.'),
      level: z.array(z.enum(STORED_LEVELS)).optional().describe('Only lines with one of these levels.'),
      before: z.number().int().positive().optional().describe('Cursor: logged_at of the oldest line seen.'),
      beforeId: z.number().int().positive().optional().describe('Cursor: id of the oldest line seen.'),
    },
    run: async ({ process, limit = 100, level, before, beforeId }) => {
      const pm2Name = await resolvePm2Name(process);
      if (await getByPm2Name(pm2Name)) {
        const page = await getStoredLogPage(pm2Name, { limit, before, beforeId, levels: level });
        return {
          pm2Name,
          source: 'stored',
          entries: page.entries.map((e) => ({
            id: e.id,
            time: new Date(e.logged_at).toISOString(),
            logged_at: e.logged_at,
            level: e.log_level,
            text: e.log,
          })),
          nextCursor: page.nextCursor,
        };
      }

      await requireProcess(process);
      const lines = (await pm2.readLogLinesByName(pm2Name))
        .map((line) => ({ text: line.text, level: detectLogLevel(line.text) }))
        .filter((line) => !level?.length || level.includes(line.level));
      return { pm2Name, source: 'log-files', entries: lines.slice(-limit).reverse(), nextCursor: null };
    },
  },
  {
    name: 'get_metrics',
    title: 'Read metric history',
    access: 'read',
    summary: 'CPU, memory and application metric history of a monitored process.',
    description:
      'Stored history of a monitored process: CPU and memory samples plus one series per application metric. Empty for a process Hawkeye does not monitor (see set_monitoring).',
    inputSchema: { process: processRef },
    run: async ({ process }) => {
      const history = await getMetricsHistory(process);
      return { ...history, isMonitored: Boolean(await getByPm2Name(history.pm2Name)) };
    },
  },
  {
    name: 'get_host_metrics',
    title: 'Read host metrics',
    access: 'read',
    summary: 'Host CPU, RAM and disk, current and history.',
    description:
      'Host CPU, RAM and disk usage: the current reading with absolute bytes, and the stored history in percent, oldest first.',
    inputSchema: {},
    run: async () => ({ current: getLastHostReading(), samples: await getHostMetricsWindow() }),
  },
  {
    name: 'list_deployments',
    title: 'List deployments',
    access: 'read',
    summary: 'Deployments with repo, branch and watch state. Env values stay hidden.',
    description:
      'Apps Hawkeye deployed from git: repository, branch, scripts, PM2 options, shared paths, health URL, branch watching, the state of the latest run, the recent deploys (newest first, with commit, package.json version and who started them: manual, watcher, mcp or rollback) and the release folders on disk (newest first, the live one marked active). Environment variable values are never returned, only their names.',
    inputSchema: {},
    run: async () => ({
      deployments: await Promise.all(
        (await getAllDeployments()).map(async (record) => ({
          ...describeDeployment(record),
          releases: await listReleases(record.deploy_path),
        })),
      ),
    }),
  },
  {
    name: 'get_deployment_status',
    title: 'Get deploy status',
    access: 'read',
    summary: 'Stage, output and open question of the latest deploy run.',
    description:
      'State of the latest deploy, rollback or restart run of a deployment since Hawkeye started: kind (deploy, rollback or restart), status (running, confirm, success, error), stage, error, and the tail of its output. Status confirm means the run waits for confirm_deployment, with the files in question in pendingChanges: at stage clone tracked local changes in the running release, at stage start files of the running release that the new one would not have.',
    inputSchema: { deployment: deploymentRef },
    run: async ({ deployment }) => {
      const record = await requireDeployment(deployment);
      return {
        deploymentId: record.id,
        appName: record.pm2_name,
        deploying: Boolean(record.deploying),
        lastDeployedAt: record.last_deployed_at,
        run: getDeployRun(record.id),
      };
    },
  },
  {
    name: 'list_actions',
    title: 'List custom actions',
    access: 'read',
    summary: 'Custom actions a process registered with PM2.',
    description: 'Custom actions a process registered with PM2 (through tx2 or @pm2/io), with their parameters.',
    inputSchema: { process: processRef },
    run: async ({ process }) => {
      const proc = await requireProcess(process);
      return { process: proc.name, actions: await pm2.getProcessActions(process) };
    },
  },
  {
    name: 'get_log_level',
    title: 'Get log level',
    access: 'read',
    summary: 'Current log level of a process that supports it.',
    description:
      'Ask a running process for its current log level. supported is false when the app does not answer Hawkeye log level messages.',
    inputSchema: { process: processRef },
    run: async ({ process }) => {
      const target = unwrap(await pm2.findOnlineProcess(process));
      const answer = await logLevel.queryLevel(target.pmId);
      return { process: target.name, supported: answer.ok === true, level: answer.ok ? answer.level : null };
    },
  },
  {
    name: 'list_databases',
    title: 'List databases',
    access: 'read',
    summary: 'The SQL Explorer connections, or the databases, tables and columns of one.',
    description:
      "Without connection: every database connection saved in Hawkeye's SQL Explorer (PostgreSQL servers and SQLite files) with id, name, type, whether it is read only and whether tools can use it (usableByTools is false when Hawkeye keeps no password for it). With connection: what it reaches, i.e. the databases on a PostgreSQL server and the schemas with their tables and columns, views and functions. database looks into another database on the same PostgreSQL server. Passwords are never returned.",
    inputSchema: {
      connection: sqlShape.connection.optional(),
      database: sqlShape.database,
    },
    run: async ({ connection, database }) => {
      if (!connection) {
        if (database) throw new Error('Name the connection of that database.');
        return { connections: (await listConnections()).map(describeConnection) };
      }
      const found = await requireConnection(connection);
      const schema = sqlAnswer(unwrap(await loadSchema(found.id, null, database)).result);
      return { connection: describeConnection(found), ...schema };
    },
  },
  {
    name: 'query_database',
    title: 'Query database',
    access: 'read',
    summary: 'Run a read-only SQL statement on a SQL Explorer connection.',
    description:
      "Run one SQL statement on a connection saved in Hawkeye's SQL Explorer and get the rows back. It only reads: PostgreSQL runs it in a READ ONLY transaction and SQLite refuses a statement that writes, so a statement that changes data fails. Answers with the columns (name and type), the rows as arrays in column order, truncated when more rows exist than limit, and durationMs. Values are text or numbers and NULL is null; big integers come as text, binary data as \\x hex.",
    inputSchema: sqlShape,
    run: async ({ connection, database, sql, limit }, { actor }) => {
      const found = await requireConnection(connection);
      const result = await runQuery(found.id, { sql, database, limit: limit ?? SQL_ROW_LIMIT }, actor);
      return sqlAnswer(unwrap(result).result);
    },
  },

  // Write ─────────────────────────────────────────────────────────────────
  {
    name: 'restart_process',
    title: 'Restart process',
    access: 'write',
    summary: 'Restart a process.',
    description: 'Restart a PM2 process and return its fresh details.',
    inputSchema: { process: processRef },
    run: lifecycle('restart'),
  },
  {
    name: 'stop_process',
    title: 'Stop process',
    access: 'write',
    summary: 'Stop a running process.',
    description: 'Stop a running PM2 process. It stays in the PM2 list and can be started again.',
    inputSchema: { process: processRef },
    run: lifecycle('stop'),
  },
  {
    name: 'start_process',
    title: 'Start process',
    access: 'write',
    summary: 'Start a stopped process.',
    description: 'Start a stopped PM2 process.',
    inputSchema: { process: processRef },
    run: lifecycle('start'),
  },
  {
    name: 'set_monitoring',
    title: 'Set monitoring',
    access: 'write',
    summary: 'Turn stored logs and metrics on or off for a process.',
    description:
      'Turn monitoring on or off. A monitored process has its logs and metrics stored by Hawkeye, which get_logs paging and get_metrics need. Turning it on imports the existing log files.',
    inputSchema: {
      process: processRef,
      monitored: z.boolean().describe('True to store logs and metrics, false to stop and delete the stored history.'),
    },
    run: async ({ process, monitored }) => {
      // Only a running process can be added; removing also works for an orphan by name.
      const pm2Name = monitored ? (await requireProcess(process)).name : await resolvePm2Name(process);
      return setMonitoring(pm2Name, monitored);
    },
  },
  {
    name: 'set_log_level',
    title: 'Set log level',
    access: 'write',
    summary: 'Change the log level of a running process.',
    description:
      'Change the log level of a running process that listens for Hawkeye log level messages. The level is not stored: after a restart the app starts with its own level again.',
    inputSchema: { process: processRef, level: z.enum(logLevel.LOG_LEVELS) },
    run: async ({ process, level }) => {
      const target = unwrap(await pm2.findOnlineProcess(process));
      const answer = await logLevel.setLevels(target.pmIds, logLevel.normalizeLevel(level));
      return {
        process: target.name,
        supported: answer.ok === true,
        level: answer.ok ? answer.level : null,
        requested: level,
      };
    },
  },
  {
    name: 'trigger_action',
    title: 'Trigger custom action',
    access: 'write',
    summary: 'Run a custom action of a process.',
    description: 'Run a custom action a process registered (see list_actions) and return its output.',
    inputSchema: {
      process: processRef,
      action: z.string().min(1).max(200).describe('Action name as listed by list_actions.'),
      params: z.string().max(2000).optional().describe('Parameter passed to the action, if it takes one.'),
    },
    run: async ({ process, action, params }, { actor }) => {
      const result = unwrap(await triggerAction(process, action, params, { actor }));
      return { process: result.pm2Name, action, output: result.output };
    },
  },
  {
    name: 'create_deployment',
    title: 'Deploy a new app',
    access: 'write',
    summary: 'Clone a repository, install, build and start it under PM2.',
    runsCode: true,
    description:
      'Clone a git repository, run the install, build and setup scripts and start it under PM2. Returns at once with the deployment id; follow the run with get_deployment_status. Runs code from the repository and the scripts on this server.',
    inputSchema: {
      appName: z.string().describe('PM2 name of the app: letters, digits, dashes and underscores, max 64.'),
      ...deploymentFieldShape,
      branch: deploymentFieldShape.branch.optional(),
      startScript: deploymentFieldShape.startScript.optional(),
      installCmd: deploymentFieldShape.installCmd.optional(),
      buildCmd: deploymentFieldShape.buildCmd.optional(),
      preSetupScript: deploymentFieldShape.preSetupScript.optional(),
      postSetupScript: deploymentFieldShape.postSetupScript.optional(),
      envVars: deploymentFieldShape.envVars.optional(),
      pm2Options: deploymentFieldShape.pm2Options.optional(),
      watchEnabled: deploymentFieldShape.watchEnabled.optional(),
      watchIntervalMinutes: deploymentFieldShape.watchIntervalMinutes.optional(),
      discardLocalChanges: deploymentFieldShape.discardLocalChanges.optional(),
      sharedPaths: deploymentFieldShape.sharedPaths.optional(),
      healthUrl: deploymentFieldShape.healthUrl.optional(),
    },
    run: async (args) => {
      const result = unwrap(await startDeployment(args, { trigger: 'mcp' }));
      return { ok: true, deploymentId: result.deploymentId, next: 'Call get_deployment_status to follow the run.' };
    },
  },
  {
    name: 'update_deployment',
    title: 'Edit a deployment',
    access: 'write',
    summary: 'Change repo, branch, scripts or env vars. Takes effect on the next deploy.',
    description:
      'Change fields of a deployment. Only the fields you pass change. envVars sets or overwrites the given variables and keeps the others; removeEnvVars deletes variables by name. Takes effect on the next deploy, not right away.',
    inputSchema: {
      deployment: deploymentRef,
      ...Object.fromEntries(Object.entries(deploymentFieldShape).map(([key, schema]) => [key, schema.optional()])),
      removeEnvVars: z.array(z.string()).optional().describe('Names of environment variables to delete.'),
    },
    run: async ({ deployment, removeEnvVars = [], envVars = {}, ...changes }) => {
      const record = await requireDeployment(deployment);
      const current = deploymentToFields(record);
      const mergedEnv = { ...current.envVars, ...envVars };
      for (const name of removeEnvVars) {
        delete mergedEnv[name];
      }
      const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
      const result = unwrap(await editDeployment(record.id, { ...current, ...defined, envVars: mergedEnv }));
      return { ok: true, deployment: describeDeployment(result.deployment) };
    },
  },
  {
    name: 'update_env_file',
    title: 'Edit the env file of a deployment',
    access: 'write',
    summary: 'Set or remove variables in the env file on the server. Values are never returned.',
    description:
      "Set or remove single variables in the deployment's env file on the server (pm2Options.env_file, an absolute path outside the app folder; set it with update_deployment first if there is none). Comments and the other variables stay as they are; a missing file is created with its folder, readable by its owner only. Values are written but never returned: the result lists variable names only. PM2 reads the file when it starts the app, so the change takes effect with restart: true (restart with the saved configuration, no clone or build, followed by the 30 s health check; follow it with get_deployment_status) or on the next deploy.",
    inputSchema: {
      deployment: deploymentRef,
      set: z
        .record(z.string(), z.string())
        .optional()
        .describe('Variables to set: name -> value. Existing ones are replaced, new ones added.'),
      unset: z.array(z.string()).optional().describe('Names of variables to remove.'),
      restart: z
        .boolean()
        .optional()
        .describe('Restart the app with the changed file right away, followed by the health check.'),
    },
    run: async ({ deployment, set = {}, unset = [], restart = false }) => {
      const record = await requireDeployment(deployment);
      const { file } = unwrap(await updateDeploymentEnvFile(record.id, { set, unset }));
      const result = { ok: true, ...file };
      if (!restart) {
        return { ...result, next: 'Takes effect on the next restart or deploy. Pass restart: true to apply it now.' };
      }
      // The file is written either way: a restart that cannot start is
      // reported next to it instead of failing the whole call.
      const started = await startRestart(record.id);
      return started.ok
        ? { ...result, restart: 'started', next: 'Call get_deployment_status to follow the restart.' }
        : { ...result, restart: 'not started', restartError: started.error };
    },
  },
  {
    name: 'redeploy',
    title: 'Redeploy',
    access: 'write',
    summary: 'Build the branch into a new release, switch to it and restart, with a health check.',
    runsCode: true,
    description:
      'Clone the configured branch into a new release folder, run install, build and setup scripts, switch the app to it and restart it. The app then has to stay up for 30 s (and answer on its health URL, if set), or the previous release goes live again. Returns at once; follow the run with get_deployment_status. With discardLocalChanges, tracked local changes in the running release are discarded instead of waiting for confirm_deployment; files that only the running release has stop such a deploy instead of being dropped. Runs code on this server.',
    inputSchema: {
      deployment: deploymentRef,
      discardLocalChanges: z.boolean().optional().describe('Discard tracked local changes without asking.'),
    },
    run: async ({ deployment, discardLocalChanges }) => {
      const record = await requireDeployment(deployment);
      const result = unwrap(
        await startRedeploy(record.id, { autoConfirm: discardLocalChanges === true, trigger: 'mcp' }),
      );
      return { ok: true, deploymentId: result.deploymentId, next: 'Call get_deployment_status to follow the run.' };
    },
  },
  {
    name: 'rollback_deployment',
    title: 'Roll back a deployment',
    access: 'write',
    summary: 'Put an earlier release live again, with a health check.',
    description:
      'Switch a deployment back to an earlier release folder (see releases in list_deployments) and restart it. By default the release before the live one. The app has to pass the same health check as after a deploy, otherwise the release that was live goes back. The branch watcher does not redeploy the commit that was left until the branch gets a new one. Returns at once; follow the run with get_deployment_status.',
    inputSchema: {
      deployment: deploymentRef,
      release: z.string().optional().describe('Release folder name, e.g. 20261211-171500-69bc5c5.'),
    },
    run: async ({ deployment, release }) => {
      const record = await requireDeployment(deployment);
      const result = unwrap(await startRollback(record.id, { release }));
      return { ok: true, deploymentId: result.deploymentId, next: 'Call get_deployment_status to follow the run.' };
    },
  },
  {
    name: 'confirm_deployment',
    title: 'Answer deploy question',
    access: 'write',
    summary: 'Answer the question of a running deploy that waits.',
    description:
      'Answer a running deploy that waits (get_deployment_status shows status confirm): either the running release has tracked local changes (stage clone), or it has files the new release would not have (stage start), listed in pendingChanges. discard true leaves them behind and continues, false cancels the deploy and the app keeps running as it is. The question expires after 60 seconds.',
    inputSchema: {
      deployment: deploymentRef,
      discard: z.boolean().describe('True leaves the files behind and continues, false cancels.'),
    },
    run: async ({ deployment, discard }) => {
      const record = await requireDeployment(deployment);
      unwrap(confirmDeployment(record.id, discard));
      return { ok: true };
    },
  },
  {
    name: 'create_backup',
    title: 'Create backup',
    access: 'write',
    summary: 'Back up deployments and/or the Hawkeye settings into the backup folder.',
    description:
      'Make an encrypted backup in the backup folder set in Hawkeye, with the backup password set there. scope all takes every deployment and the Hawkeye settings, deployments only the deployments named in deployments, settings only the Hawkeye settings. A deployment backup holds its configuration, its env file and its shared data. Answers with the file name, size and contents. Agents can create backups, never read, download or restore them.',
    inputSchema: {
      scope: z
        .enum(['all', 'deployments', 'settings'])
        .describe(
          'all: every deployment and the settings; deployments: the ones named; settings: the Hawkeye settings.',
        ),
      deployments: z
        .array(z.string().min(1).max(64))
        .optional()
        .describe('App names (pm2_name) for scope deployments.'),
    },
    run: async ({ scope, deployments }) => {
      if (scope === 'deployments' && !deployments?.length) {
        throw new Error('Name at least one deployment.');
      }
      const result = unwrap(
        await createBackup({
          deployments: scope === 'all' ? 'all' : scope === 'deployments' ? deployments : [],
          settings: scope !== 'deployments',
          trigger: 'mcp',
        }),
      );
      const { file, size, createdAt, deployments: names, settings } = result.backup;
      return { file, size, createdAt: new Date(createdAt).toISOString(), deployments: names, settings };
    },
  },

  // Destructive ───────────────────────────────────────────────────────────
  {
    name: 'write_database',
    title: 'Write to database',
    access: 'destructive',
    summary: 'Run an SQL statement that changes data or the schema on a SQL Explorer connection.',
    description:
      "Run one SQL statement that may change data or the schema (INSERT, UPDATE, DELETE, CREATE, ALTER, DROP) on a connection saved in Hawkeye's SQL Explorer. It runs as sent and cannot be undone; a connection set to read only refuses it. Use query_database for anything that only reads. Answers like query_database, plus affected: the rows the statement changed.",
    inputSchema: sqlShape,
    run: async ({ connection, database, sql, limit }, { actor }) => {
      const found = await requireConnection(connection);
      const result = await runQuery(
        found.id,
        { sql, database, limit: limit ?? SQL_ROW_LIMIT, confirmWrite: true },
        actor,
      );
      return sqlAnswer(unwrap(result).result);
    },
  },
  {
    name: 'delete_process',
    title: 'Delete process',
    access: 'destructive',
    summary: 'Remove a process from PM2, optionally with its deploy directory.',
    description:
      'Remove a process from PM2. With deleteDeployment, every instance with that name goes, plus its deployment record and its directory on disk. Cannot be undone.',
    inputSchema: {
      process: processRef,
      deleteDeployment: z.boolean().optional().describe('Also delete the deployment record and the deploy directory.'),
    },
    run: async ({ process, deleteDeployment }, { actor }) => {
      const result = unwrap(await removeProcess(process, { deleteDeploy: deleteDeployment === true, actor }));
      return { ok: true, pm2Name: result.pm2Name };
    },
  },
  {
    name: 'delete_deployment',
    title: 'Delete deployment record',
    access: 'destructive',
    summary: 'Delete a deployment record. The process keeps running.',
    description:
      'Delete a deployment record. The PM2 process keeps running and the directory on disk stays; Hawkeye only forgets how to redeploy it.',
    inputSchema: { deployment: deploymentRef },
    run: async ({ deployment }) => {
      const record = await requireDeployment(deployment);
      unwrap(await removeDeployment(record.id));
      return { ok: true, deleted: record.pm2_name };
    },
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/**
 * Default state of a tool: read tools are on, everything else is off.
 *
 * @param {ToolDefinition} tool
 * @returns {boolean}
 */
function isOnByDefault(tool) {
  return tool.access === 'read';
}

/**
 * Whether a tool is on, given the stored overrides.
 *
 * @param {ToolDefinition} tool
 * @param {Record<string, boolean>} overrides
 * @returns {boolean}
 */
export function isToolEnabled(tool, overrides) {
  return typeof overrides[tool.name] === 'boolean' ? overrides[tool.name] : isOnByDefault(tool);
}

/**
 * Every tool with its current state, for the Settings page.
 *
 * @param {Record<string, boolean>} overrides
 * @returns {{ name: string, title: string, summary: string, access: ToolAccess, runsCode: boolean, enabled: boolean }[]}
 */
export function listToolStates(overrides) {
  return TOOLS.map((tool) => ({
    name: tool.name,
    title: tool.title,
    summary: tool.summary,
    access: tool.access,
    runsCode: tool.runsCode === true,
    enabled: isToolEnabled(tool, overrides),
  }));
}

/**
 * Apply tool changes to the stored overrides. A tool set back to its default
 * loses its override, so the stored map only holds real deviations.
 *
 * @param {Record<string, boolean>} overrides - Current overrides.
 * @param {Record<string, unknown>} changes - Tool name -> wanted state.
 * @returns {{ ok: true, overrides: Record<string, boolean> } | { ok: false, error: string }}
 */
export function applyToolChanges(overrides, changes) {
  const unknown = Object.keys(changes).filter((name) => !TOOLS_BY_NAME.has(name));
  if (unknown.length > 0) {
    return { ok: false, error: `Unknown tools: ${unknown.join(', ')}` };
  }
  const invalid = Object.entries(changes).filter(([, value]) => typeof value !== 'boolean');
  if (invalid.length > 0) {
    return { ok: false, error: `Tool states must be booleans: ${invalid.map(([name]) => name).join(', ')}` };
  }

  const next = {};
  for (const tool of TOOLS) {
    const wanted = tool.name in changes ? changes[tool.name] : isToolEnabled(tool, overrides);
    if (wanted !== isOnByDefault(tool)) {
      next[tool.name] = wanted;
    }
  }
  return { ok: true, overrides: next };
}
