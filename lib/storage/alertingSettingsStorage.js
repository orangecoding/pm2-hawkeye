/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Storage helpers for alerting configuration.
 *
 * All alerting config is stored in the `alerting_settings` key-value table.
 * General application settings remain in the `.env` file.
 */

import { getDb } from './db.js';

/** Known alerting settings keys: the Alerting page reads and writes only these. */
export const KNOWN_ALERTING_KEYS = new Set([
  'alert.mode',
  'alert.throttleMinutes',
  'alert.logLevelThreshold',
  'reporter.webhook.enabled',
  'reporter.webhook.url',
  'reporter.webhook.headers',
  'reporter.webhook.body',
  'reporter.ntfy.enabled',
  'reporter.ntfy.serverUrl',
  'reporter.ntfy.topic',
  'reporter.ntfy.priority',
  'reporter.ntfy.token',
  'reporter.alerta.enabled',
  'reporter.alerta.url',
  'reporter.alerta.apiKey',
  'reporter.alerta.endpoints',
  'reporter.alerta.priority',
]);

/** Insert a setting or replace its value; the same statement on SQLite and PostgreSQL. */
const UPSERT_SQL =
  'INSERT INTO alerting_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at';

/** The keys of the MCP server settings, kept in the same table. */
export const MCP_SETTING_KEYS = ['mcp.enabled', 'mcp.key', 'mcp.tools'];

/**
 * Retrieve a single alerting setting by key.
 *
 * @param {string} key
 * @returns {Promise<string | null>}
 */
export async function getSetting(key) {
  const row = await getDb().get('SELECT value FROM alerting_settings WHERE key = ?', [key]);
  return row ? row.value : null;
}

/**
 * Retrieve all alerting settings as a plain record.
 *
 * @returns {Promise<Record<string, string>>}
 */
export async function getAllSettings() {
  const rows = await getDb().all('SELECT key, value FROM alerting_settings');
  /** @type {Record<string, string>} */
  const result = {};
  for (const row of rows) {
    result[row.key] = row.value;
  }
  return result;
}

/**
 * Upsert a single alerting setting.
 *
 * @param {string} key
 * @param {string} value
 * @returns {Promise<void>}
 */
export async function setSetting(key, value) {
  await getDb().run(UPSERT_SQL, [key, value, Date.now()]);
}

/**
 * Delete a setting. A key that is not stored is no error.
 *
 * @param {string} key
 * @returns {Promise<void>}
 */
export async function deleteSetting(key) {
  await getDb().run('DELETE FROM alerting_settings WHERE key = ?', [key]);
}

/**
 * Atomically upsert multiple alerting settings inside a single transaction.
 *
 * @param {Record<string, string>} map - Key-value pairs to upsert.
 * @returns {Promise<void>}
 */
export async function setSettings(map) {
  await getDb().transaction(async (tx) => {
    const now = Date.now();
    for (const [key, value] of Object.entries(map)) {
      await tx.run(UPSERT_SQL, [key, value, now]);
    }
  });
}

/**
 * Retrieve a JSON-parsed alerting setting.
 *
 * Returns `def` if the key is absent or if JSON parsing fails.
 *
 * @template T
 * @param {string} key
 * @param {T} def - Default value returned on miss or parse failure.
 * @returns {Promise<T>}
 */
export async function getSettingJson(key, def) {
  const raw = await getSetting(key);
  if (raw === null) return def;
  try {
    return JSON.parse(raw);
  } catch {
    return def;
  }
}

/**
 * @typedef {Object} WebhookConfig
 * @property {boolean} enabled
 * @property {string} url
 * @property {{ key: string, value: string }[]} headers
 * @property {{ key: string, value: string }[]} body
 */

/**
 * @typedef {Object} NtfyConfig
 * @property {boolean} enabled
 * @property {string} serverUrl
 * @property {string} topic
 * @property {string} priority
 * @property {string} token
 */

/**
 * @typedef {Object} AlertaConfig
 * @property {boolean} enabled
 * @property {string} url
 * @property {string} apiKey
 * @property {string} endpoints - comma-separated endpoint names in alerta
 * @property {string} priority
 */

/**
 * @typedef {Object} AlertingConfig
 * @property {'every' | 'throttle'} mode
 * @property {number} throttleMinutes
 * @property {string[]} logLevelThreshold
 * @property {WebhookConfig} webhook
 * @property {NtfyConfig} ntfy
 * @property {AlertaConfig} alerta
 */

/**
 * Build a fully-typed alerting config object with safe defaults for any
 * missing keys.
 *
 * @returns {Promise<AlertingConfig>}
 */
export async function getAlertingConfig() {
  const mode = (await getSetting('alert.mode')) ?? 'every';
  const throttleMinutes = parseInt((await getSetting('alert.throttleMinutes')) ?? '60', 10);
  const logLevelThreshold = await getSettingJson('alert.logLevelThreshold', ['error']);

  const webhookEnabled = (await getSetting('reporter.webhook.enabled')) === '1';
  const webhookUrl = (await getSetting('reporter.webhook.url')) ?? '';
  const webhookHeaders = await getSettingJson('reporter.webhook.headers', []);
  const webhookBody = await getSettingJson('reporter.webhook.body', []);

  const ntfyEnabled = (await getSetting('reporter.ntfy.enabled')) === '1';
  const ntfyServerUrl = (await getSetting('reporter.ntfy.serverUrl')) ?? 'https://ntfy.sh';
  const ntfyTopic = (await getSetting('reporter.ntfy.topic')) ?? '';
  const ntfyPriority = (await getSetting('reporter.ntfy.priority')) ?? 'default';
  const ntfyToken = (await getSetting('reporter.ntfy.token')) ?? '';

  const alertaEnabled = (await getSetting('reporter.alerta.enabled')) === '1';
  const alertaUrl = (await getSetting('reporter.alerta.url')) ?? '';
  const alertaApiKey = (await getSetting('reporter.alerta.apiKey')) ?? '';
  const alertaEndpoints = (await getSetting('reporter.alerta.endpoints')) ?? '';
  const alertaPriority = (await getSetting('reporter.alerta.priority')) ?? 'active';

  return {
    mode: mode === 'throttle' ? 'throttle' : 'every',
    throttleMinutes: Number.isFinite(throttleMinutes) ? throttleMinutes : 60,
    logLevelThreshold: Array.isArray(logLevelThreshold) ? logLevelThreshold : ['error'],
    webhook: {
      enabled: webhookEnabled,
      url: webhookUrl,
      headers: Array.isArray(webhookHeaders) ? webhookHeaders : [],
      body: Array.isArray(webhookBody) ? webhookBody : [],
    },
    ntfy: {
      enabled: ntfyEnabled,
      serverUrl: ntfyServerUrl,
      topic: ntfyTopic,
      priority: ntfyPriority,
      token: ntfyToken,
    },
    alerta: {
      enabled: alertaEnabled,
      url: alertaUrl,
      apiKey: alertaApiKey,
      endpoints: alertaEndpoints,
      priority: alertaPriority,
    },
  };
}
