/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Unit tests for alerting storage modules.
 *
 * All tests operate on the in-memory SQLite database initialised in setup.mjs.
 */

import { strict as assert } from 'node:assert';
import {
  getSetting,
  getAllSettings,
  setSetting,
  setSettings,
  getSettingJson,
  getAlertingConfig,
} from '../lib/storage/alertingSettingsStorage.js';
import {
  addMonitored,
  getAlertsEnabled,
  setAlertsEnabled,
  getAllAlertPrefs,
  getAlertPrefs,
  setAlertIgnorePatterns,
} from '../lib/storage/monitoringStorage.js';
import { getDb } from '../lib/storage/db.js';
import { changeAlertPrefs } from '../lib/service/processOperations.js';

/** Remove all rows from alerting and monitoring tables between tests. */
async function cleanDb() {
  await getDb().run('DELETE FROM alerting_settings');
  await getDb().run('DELETE FROM log_entries');
  await getDb().run('DELETE FROM metrics_history');
  await getDb().run('DELETE FROM monitored_processes');
}

describe('alertingSettingsStorage', () => {
  beforeEach(cleanDb);

  it('getSetting returns null for absent key', async () => {
    assert.strictEqual(await getSetting('does.not.exist'), null);
  });

  it('setSetting upserts a value; getSetting returns the updated value', async () => {
    await setSetting('alert.mode', 'throttle');
    assert.strictEqual(await getSetting('alert.mode'), 'throttle');
    await setSetting('alert.mode', 'every');
    assert.strictEqual(await getSetting('alert.mode'), 'every');
  });

  it('setSettings writes multiple keys atomically', async () => {
    await setSettings({ 'alert.mode': 'throttle', 'alert.throttleMinutes': '30' });
    assert.strictEqual(await getSetting('alert.mode'), 'throttle');
    assert.strictEqual(await getSetting('alert.throttleMinutes'), '30');
  });

  it('getAllSettings returns all stored entries', async () => {
    await setSettings({ 'reporter.webhook.enabled': '1', 'reporter.ntfy.enabled': '0' });
    const result = await getAllSettings();
    assert.strictEqual(result['reporter.webhook.enabled'], '1');
    assert.strictEqual(result['reporter.ntfy.enabled'], '0');
  });

  it('getSettingJson returns parsed value for valid JSON', async () => {
    await setSetting('alert.logLevelThreshold', '["error","warn"]');
    const result = await getSettingJson('alert.logLevelThreshold', ['error']);
    assert.deepEqual(result, ['error', 'warn']);
  });

  it('getSettingJson returns default for absent key', async () => {
    const result = await getSettingJson('does.not.exist', ['error']);
    assert.deepEqual(result, ['error']);
  });

  it('getSettingJson returns default for malformed JSON', async () => {
    await setSetting('alert.logLevelThreshold', 'not-valid-json{');
    const result = await getSettingJson('alert.logLevelThreshold', ['error']);
    assert.deepEqual(result, ['error']);
  });

  it('getAlertingConfig returns safe defaults when DB is empty', async () => {
    const cfg = await getAlertingConfig();
    assert.strictEqual(cfg.mode, 'every');
    assert.strictEqual(cfg.throttleMinutes, 60);
    assert.deepEqual(cfg.logLevelThreshold, ['error']);
    assert.strictEqual(cfg.webhook.enabled, false);
    assert.strictEqual(cfg.ntfy.enabled, false);
    assert.deepEqual(cfg.alerta, { enabled: false, url: '', apiKey: '', endpoints: '', priority: 'active' });
  });

  it('getAlertingConfig parses multi-value threshold', async () => {
    await setSetting('alert.logLevelThreshold', '["error","warn"]');
    const cfg = await getAlertingConfig();
    assert.deepEqual(cfg.logLevelThreshold, ['error', 'warn']);
  });

  it('getAlertingConfig maps reporter flags correctly', async () => {
    await setSetting('reporter.webhook.enabled', '1');
    await setSetting('reporter.webhook.url', 'https://example.com');
    await setSetting('reporter.ntfy.enabled', '0');
    const cfg = await getAlertingConfig();
    assert.strictEqual(cfg.webhook.enabled, true);
    assert.strictEqual(cfg.webhook.url, 'https://example.com');
    assert.strictEqual(cfg.ntfy.enabled, false);
  });
});

describe('monitoringStorage alert prefs', () => {
  beforeEach(cleanDb);

  it('stores alert preferences and changes them in one transaction', async () => {
    await addMonitored('pref-app');
    await setAlertsEnabled('pref-app', false);
    await setAlertIgnorePatterns('pref-app', ['%x%']);
    assert.deepEqual(await getAlertPrefs('pref-app'), { alertsEnabled: false, ignorePatterns: ['%x%'] });

    const result = await changeAlertPrefs('pref-app', { alertsEnabled: true, addAlertIgnorePattern: 'y' });
    assert.equal(result.ok, true);
    assert.deepEqual((await getAlertPrefs('pref-app')).ignorePatterns, ['%x%', 'y']);
    const all = await getAllAlertPrefs();
    assert.equal(all.find((r) => r.pm2_name === 'pref-app').alerts_enabled, 1);
  });

  it('getAlertsEnabled returns true for unknown pm2_name', async () => {
    assert.strictEqual(await getAlertsEnabled('no-such-process'), true);
  });

  it('setAlertsEnabled(false) on existing process causes getAlertsEnabled to return false', async () => {
    await addMonitored('my-app');
    await setAlertsEnabled('my-app', false);
    assert.strictEqual(await getAlertsEnabled('my-app'), false);
  });

  it('setAlertsEnabled(true) re-enables alerts; getAlertsEnabled returns true', async () => {
    await addMonitored('my-app');
    await setAlertsEnabled('my-app', false);
    await setAlertsEnabled('my-app', true);
    assert.strictEqual(await getAlertsEnabled('my-app'), true);
  });

  it('getAllAlertPrefs returns all monitored processes with alerts_enabled values', async () => {
    await addMonitored('app-one');
    await addMonitored('app-two');
    await setAlertsEnabled('app-two', false);

    const prefs = await getAllAlertPrefs();
    const one = prefs.find((r) => r.pm2_name === 'app-one');
    const two = prefs.find((r) => r.pm2_name === 'app-two');

    assert.ok(one, 'app-one should be in prefs');
    assert.ok(two, 'app-two should be in prefs');
    assert.notEqual(one.alerts_enabled, 0, 'app-one alerts should be enabled');
    assert.strictEqual(two.alerts_enabled, 0, 'app-two alerts should be disabled');
  });

  it('new monitored process defaults to alerts_enabled = 1', async () => {
    await addMonitored('fresh-app');
    assert.strictEqual(await getAlertsEnabled('fresh-app'), true);
  });

  it('a new monitored process has no ignore patterns', async () => {
    await addMonitored('fresh-app');
    assert.deepStrictEqual((await getAlertPrefs('fresh-app')).ignorePatterns, []);
  });

  it('setAlertIgnorePatterns stores the patterns per process', async () => {
    await addMonitored('app-one');
    await addMonitored('app-two');
    await setAlertIgnorePatterns('app-one', ['%timeout%', 'not yet started']);

    assert.deepStrictEqual((await getAlertPrefs('app-one')).ignorePatterns, ['%timeout%', 'not yet started']);
    assert.deepStrictEqual((await getAlertPrefs('app-two')).ignorePatterns, []);
    const prefs = await getAllAlertPrefs();
    assert.deepStrictEqual(prefs.find((r) => r.pm2_name === 'app-one').alert_ignore_patterns, [
      '%timeout%',
      'not yet started',
    ]);
  });

  it('getAlertPrefs returns no patterns for an unknown process or a broken value', async () => {
    assert.deepStrictEqual(await getAlertPrefs('no-such-process'), { alertsEnabled: true, ignorePatterns: [] });
    await addMonitored('broken-app');
    await getDb().run('UPDATE monitored_processes SET alert_ignore_patterns = ? WHERE pm2_name = ?', [
      'nope',
      'broken-app',
    ]);
    assert.deepStrictEqual((await getAlertPrefs('broken-app')).ignorePatterns, []);
  });
});
