/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Wording of the Backup page: schedules, backup contents and the restore
 * overview.
 */

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Labels of the backup triggers in the list. */
export const TRIGGER_LABELS = { manual: 'By hand', auto: 'Automatic', mcp: 'MCP' };

/** Shown once under the restore overview. */
export const RESTORE_SCOPE_NOTE = 'Not part of any backup: SSH keys and files that setup scripts read from elsewhere.';

/**
 * The automatic backup schedule as one sentence, for the line above the list.
 *
 * @param {{ enabled: boolean, frequency: 'daily' | 'weekly', weekday: number, time: string }} schedule -
 *   `weekday` counts from 0 for Sunday, like cron.
 * @returns {string} e.g. `Automatic backup every Sunday at 02:30.`
 */
export function describeSchedule(schedule) {
  if (!schedule?.enabled) return 'Automatic backup is off.';
  const day = schedule.frequency === 'weekly' ? (WEEKDAYS[schedule.weekday] ?? 'week') : 'day';
  return `Automatic backup every ${day} at ${schedule.time}.`;
}

/**
 * What a backup holds, one label per chip in the list.
 *
 * @param {{ deployments: string[], settings: boolean }} backup
 * @returns {string[]} The deployment names, then `Settings` when the backup holds them.
 */
export function backupContents({ deployments, settings }) {
  return settings ? [...deployments, 'Settings'] : [...deployments];
}

/**
 * What a new backup takes of one deployment, for its row in the chooser.
 *
 * @param {{ pm2_options?: { env_file?: string }, shared_paths?: string[] }} deployment
 * @returns {string} e.g. `Configuration, env file, shared db`.
 */
export function deploymentContents(deployment) {
  const parts = ['Configuration'];
  if (deployment.pm2_options?.env_file) parts.push('env file');
  const shared = deployment.shared_paths ?? [];
  if (shared.length > 0) parts.push(`shared ${shared.join(', ')}`);
  return parts.join(', ');
}

/**
 * The tag of one deployment in the restore overview: what the restore does
 * to this server in two or three words.
 *
 * @param {{ kind: 'new' | 'existing' | 'plain-pm2' }} item - A plan item of POST /api/restores.
 * @returns {{ text: string, warn: boolean }} `warn` when something on this server is replaced.
 */
export function planItemTag(item) {
  if (item.kind === 'existing') return { text: 'Replaces the running app', warn: true };
  if (item.kind === 'plain-pm2') return { text: 'Replaces a PM2 process', warn: true };
  return { text: 'New', warn: false };
}

/**
 * What a restore does to one deployment, for its card in the overview.
 *
 * @param {{
 *   kind: 'new' | 'existing' | 'plain-pm2',
 *   deployPath: string,
 *   sharedPaths: { path: string, bytes: number }[],
 *   envFileNote: string | null,
 *   folderAtPath: boolean,
 *   sharedDataNow?: string[],
 * }} item - A plan item of POST /api/restores.
 * @returns {string[]}
 */
export function planItemWarnings(item) {
  const lines = [];
  if (item.kind === 'new') lines.push('Is created and deployed.');
  if (item.kind === 'existing') {
    lines.push('Its configuration is replaced by the backup, then it is redeployed.');
    if (item.sharedPaths.length > 0) {
      lines.push('The app stops right before the switch. Its current data stays next to it as .before-restore-<time>.');
    }
  }
  if (item.kind === 'plain-pm2') {
    lines.push('The PM2 process of this name is stopped and removed, then the app is deployed.');
  }
  if (item.sharedDataNow?.length > 0) {
    lines.push(
      `Its shared data on disk (${item.sharedDataNow.join(', ')}) stays next to it as .before-restore-<time>. The data of the backup takes its place.`,
    );
  }
  if (item.folderAtPath) lines.push(`The folder at ${item.deployPath} is kept as the previous release.`);
  if (item.envFileNote) lines.push(`The env file is not part of the backup. ${item.envFileNote}`);
  return lines;
}

/**
 * What a restore of the Hawkeye settings changes. Names `.env` keys, never
 * their values. A needed restart is the card's tag, not a line.
 *
 * @param {{
 *   alerting: boolean,
 *   mcpKeyTakenOver: boolean,
 *   envChanges: { key: string, secret: boolean }[],
 *   restartNeeded: boolean,
 * }} settings - The settings part of a restore plan.
 * @returns {string[]}
 */
export function settingsPlanLines(settings) {
  const lines = [];
  if (settings.alerting) lines.push('Alerting settings and MCP tool switches are replaced by the backup.');
  if (settings.mcpKeyTakenOver) lines.push('The MCP key of the backup is taken over.');
  if (settings.envChanges.length > 0) {
    lines.push(`.env keys that change: ${settings.envChanges.map((change) => change.key).join(', ')}.`);
    if (settings.envChanges.some((change) => change.key.startsWith('AUTH_'))) {
      lines.push('The sign-in of the backup replaces the current one.');
    }
  } else {
    lines.push("Hawkeye's .env stays as it is.");
  }
  return lines;
}
