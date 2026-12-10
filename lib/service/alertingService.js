/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Alerting service.
 *
 * Evaluates incoming log events against the current alerting configuration and
 * dispatches to enabled reporters.  An in-memory throttle map prevents alert
 * flooding when mode is set to 'throttle'.
 */

import { getAlertingConfig } from '../storage/alertingSettingsStorage.js';
import { getAlertPrefs } from '../storage/monitoringStorage.js';
import { sendWebhook } from './reporters/webhook.js';
import { sendNtfy } from './reporters/ntfy.js';
import { sendAlerta } from './reporters/alerta.js';
import logger from './logger.js';

/**
 * Tag of the lines Hawkeye logs about alerting itself, such as a reporter that
 * failed. Such a line never raises an alert: when Hawkeye monitors its own
 * process, an alert about a failed send would fail the same way and log the
 * next line, an endless loop that also fills the log table.
 */
export const ALERTING_LOG_TAG = '[ALERTING]';

/** Most ignore patterns one process may have. */
export const MAX_IGNORE_PATTERNS = 50;

/** Longest ignore pattern accepted, in characters. */
export const MAX_IGNORE_PATTERN_LENGTH = 500;

/**
 * Split an ignore pattern into the literal parts between its wildcards,
 * lowercased. `%` is the wildcard, `\%` a literal percent sign, every other
 * character stands for itself.
 *
 * @param {string} pattern
 * @returns {string[]} One more part than the pattern has wildcards.
 */
function ignorePatternParts(pattern) {
  const lower = pattern.toLowerCase();
  const parts = [''];
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] === '\\' && lower[i + 1] === '%') {
      parts[parts.length - 1] += '%';
      i++;
    } else if (lower[i] === '%') {
      parts.push('');
    } else {
      parts[parts.length - 1] += lower[i];
    }
  }
  return parts;
}

/**
 * Whether a pattern has no literal text besides white space, so it would
 * match every log entry.
 *
 * @param {string[]} parts - See `ignorePatternParts`.
 * @returns {boolean}
 */
function matchesAnyText(parts) {
  return parts.join('').trim() === '';
}

/**
 * Whether a log entry matches one of the ignore patterns of its process.
 *
 * Everything in a pattern is taken literally except `%`, which stands for any
 * text, line breaks included, so a pattern can span the lines of one entry,
 * and `\%`, which is a literal percent sign. A pattern is not anchored: it
 * matches wherever it appears, case ignored. The parts between the wildcards
 * are looked up in order with `indexOf` instead of a regular expression,
 * which with several wildcards could backtrack for seconds on a long stack
 * trace and block the event loop.
 *
 * A pattern without literal text would match everything. The API refuses
 * such a pattern, and one that reaches the database anyway is skipped here,
 * so it can never silence a process.
 *
 * @param {string} logText - The whole log entry, continuation lines included.
 * @param {string[]} patterns
 * @returns {boolean}
 */
export function matchesIgnorePattern(logText, patterns) {
  if (patterns.length === 0) return false;
  const text = logText.toLowerCase();
  return patterns.some((pattern) => {
    const parts = ignorePatternParts(pattern);
    if (matchesAnyText(parts)) return false;
    let from = 0;
    for (const part of parts) {
      const at = text.indexOf(part, from);
      if (at === -1) return false;
      from = at + part.length;
    }
    return true;
  });
}

/**
 * Validate one ignore pattern a client wants to add. Leading and trailing
 * white space is dropped, since it is invisible in the list and mostly comes
 * from copying a log line. A pattern without literal text, such as `%`, would
 * match every entry: switching alerts off does that, so it is refused.
 *
 * @param {unknown} value
 * @returns {{ pattern: string } | { error: string }}
 */
export function normalizeIgnorePattern(value) {
  if (typeof value !== 'string') return { error: 'An ignore pattern must be a string.' };
  const pattern = value.trim();
  if (!pattern) return { error: 'An ignore pattern must not be empty.' };
  if (pattern.length > MAX_IGNORE_PATTERN_LENGTH) {
    return { error: `An ignore pattern may be at most ${MAX_IGNORE_PATTERN_LENGTH} characters long.` };
  }
  if (matchesAnyText(ignorePatternParts(pattern))) {
    return { error: `"${pattern}" would ignore every message. Switch alerts off instead.` };
  }
  return { pattern };
}

/**
 * Apply one change to the stored ignore patterns of a process.
 *
 * `remove` drops the pattern with exactly that text. `add` is appended unless
 * the list already holds it in any case, since matching ignores case and a
 * second spelling would match the same entries.
 *
 * @param {string[]} current - The stored patterns.
 * @param {{ add?: string, remove?: string }} change - `add` already validated by `normalizeIgnorePattern`.
 * @returns {{ patterns: string[] } | { error: string }}
 */
export function applyIgnorePatternChange(current, { add, remove }) {
  const patterns = remove === undefined ? [...current] : current.filter((p) => p !== remove);
  if (add !== undefined && !patterns.some((p) => p.toLowerCase() === add.toLowerCase())) {
    if (patterns.length >= MAX_IGNORE_PATTERNS) {
      return { error: `At most ${MAX_IGNORE_PATTERNS} ignore patterns are allowed.` };
    }
    patterns.push(add);
  }
  return { patterns };
}

/** @type {Map<string, number>} pm2Name -> last alert timestamp (ms) */
const lastAlertAt = new Map();

/** @type {Map<string, Promise<void>>} pm2Name -> queued throttle dispatch */
const pendingThrottleDispatch = new Map();

/**
 * @typedef {Object} AlertPayload
 * @property {string} log_level
 * @property {string} log
 * @property {string} time
 * @property {string} process_name
 */

/**
 * @typedef {Object} Reporter
 * @property {(config: object, payload: AlertPayload) => Promise<void>} send
 * @property {object} config
 * @property {string} name
 */

/**
 * Build the list of reporters that are enabled in the current configuration.
 *
 * @param {object} config - Result of getAlertingConfig().
 * @returns {Reporter[]}
 */
function buildReporters(config) {
  return [
    config.webhook.enabled ? { name: 'webhook', send: sendWebhook, config: config.webhook } : null,
    config.ntfy.enabled ? { name: 'ntfy', send: sendNtfy, config: config.ntfy } : null,
    config.alerta.enabled ? { name: 'alerta', send: sendAlerta, config: config.alerta } : null,
  ].filter(Boolean);
}

/**
 * Send a payload to every reporter concurrently, logging individual failures
 * so one broken reporter never blocks the others.
 *
 * @param {Reporter[]} reporters
 * @param {AlertPayload} payload
 * @param {string} pm2Name - Used for log context only.
 * @returns {Promise<boolean>} True when at least one reporter accepted the payload.
 */
async function dispatchAll(reporters, payload, pm2Name) {
  const results = await Promise.all(
    reporters.map(async (reporter) => {
      try {
        await reporter.send(reporter.config, payload);
        return true;
      } catch (err) {
        logger.warn(`${ALERTING_LOG_TAG} Reporter "${reporter.name}" failed for ${pm2Name}: ${err.message}`);
        return false;
      }
    }),
  );
  return results.some(Boolean);
}

/**
 * Evaluate a log event and dispatch to enabled reporters if conditions are met.
 *
 * Steps:
 *  1. Return early for Hawkeye's own alerting lines (see `ALERTING_LOG_TAG`).
 *  2. Load fresh config from DB.
 *  3. Return early if no reporters are enabled.
 *  4. Return early if the log level is not in the threshold set, before the
 *     process's preferences are read, so most entries cost no query.
 *  5. Return early if alerts are disabled for this process.
 *  6. Return early if the entry matches an ignore pattern of this process.
 *     An ignored entry does not start a throttle window.
 *  7. Apply throttle if configured.
 *  8. Build payload and dispatch to all enabled reporters concurrently.
 *
 * The optional `_reporters` parameter replaces the default reporters, enabling
 * clean unit testing without module-level mocking.
 *
 * @param {string} pm2Name - PM2 process name.
 * @param {string | null | undefined} logLevel - Detected log level.
 * @param {string} logText - Raw log line text.
 * @param {Reporter[] | null} [_reporters] - Override reporters for testing.
 * @returns {Promise<void>}
 */
export async function evaluateAndDispatch(pm2Name, logLevel, logText, _reporters = null) {
  if (logText.includes(ALERTING_LOG_TAG)) return;

  const config = getAlertingConfig();

  const reporters = _reporters ?? buildReporters(config);

  if (reporters.length === 0) return;

  const effectiveLevel = logLevel ?? 'info';
  if (!config.logLevelThreshold.includes(effectiveLevel)) return;

  const prefs = getAlertPrefs(pm2Name);
  if (!prefs.alertsEnabled) return;

  if (matchesIgnorePattern(logText, prefs.ignorePatterns)) return;

  const dispatch = async () => {
    if (config.mode === 'throttle') {
      const last = lastAlertAt.get(pm2Name);
      if (last !== undefined) {
        const windowMs = config.throttleMinutes * 60 * 1000;
        if (Date.now() - last < windowMs) return;
      }
    }

    /** @type {AlertPayload} */
    const payload = {
      log_level: effectiveLevel,
      log: logText,
      time: new Date().toISOString(),
      process_name: pm2Name,
    };

    const delivered = await dispatchAll(reporters, payload, pm2Name);
    if (delivered) lastAlertAt.set(pm2Name, Date.now());
  };

  if (config.mode !== 'throttle') {
    await dispatch();
    return;
  }

  const pending = pendingThrottleDispatch.get(pm2Name);
  if (pending) {
    await pending;
    return;
  }

  const queued = dispatch();
  pendingThrottleDispatch.set(pm2Name, queued);
  try {
    await queued;
  } finally {
    if (pendingThrottleDispatch.get(pm2Name) === queued) {
      pendingThrottleDispatch.delete(pm2Name);
    }
  }
}

/**
 * Send a notification about the outcome of an unattended deployment.
 *
 * Unlike log alerts this deliberately ignores the log-level threshold, the
 * throttle window, and the per-process alerts toggle: those gate log lines, and
 * a deploy result is not a log line.  Only the reporters enabled in the
 * alerting settings decide whether anything is sent at all.
 *
 * @param {string} pm2Name - PM2 process name the deployment belongs to.
 * @param {'info' | 'error'} level - Outcome level.
 * @param {string} message - Human-readable outcome text.
 * @param {Reporter[] | null} [_reporters] - Override reporters for testing.
 * @returns {Promise<void>}
 */
export async function dispatchDeployNotification(pm2Name, level, message, _reporters = null) {
  const reporters = _reporters ?? buildReporters(getAlertingConfig());
  if (reporters.length === 0) return;

  /** @type {AlertPayload} */
  const payload = {
    log_level: level,
    log: message,
    time: new Date().toISOString(),
    process_name: pm2Name,
  };

  await dispatchAll(reporters, payload, pm2Name);
}
