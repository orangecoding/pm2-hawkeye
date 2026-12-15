/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../lib/config.js';
import { getDb } from '../lib/storage/db.js';
import {
  checkBackupFolder,
  getBackupPassword,
  getBackupSettings,
  saveBackupSettings,
  setBackupPassword,
} from '../lib/service/backupSettings.js';
import { readHawkeyeEnv, writeHawkeyeEnv } from '../lib/service/hawkeyeEnv.js';

const projectRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('backupSettings', () => {
  beforeEach(async () => {
    await getDb().run("DELETE FROM alerting_settings WHERE key LIKE 'backup.%'");
  });

  it('has defaults', async () => {
    assert.deepEqual(await getBackupSettings(), {
      folder: path.join(path.dirname(config.SQLITE_DB_PATH), 'backups'),
      keep: 7,
      schedule: { enabled: false, frequency: 'daily', weekday: 1, time: '03:00' },
      passwordSet: false,
    });
  });

  describe('checkBackupFolder', () => {
    it('refuses a relative path', () => {
      const result = checkBackupFolder('backups');
      assert.equal(result.ok, false);
      assert.match(result.error, /absolute/);
    });

    for (const inside of ['.shared/app', '.releases/app/x', 'fredy_self/db', '']) {
      it(`refuses ${inside || 'the deploy base folder itself'}`, () => {
        const result = checkBackupFolder(path.join(config.DEPLOY_BASE_DIR, inside));
        assert.equal(result.ok, false);
      });
    }

    it("refuses Hawkeye's public folder", () => {
      assert.equal(checkBackupFolder(path.join(projectRoot, 'public', 'backups')).ok, false);
    });

    it('accepts a folder of its own next to the apps or elsewhere', () => {
      assert.deepEqual(checkBackupFolder('/var/backups/hawkeye'), { ok: true, folder: '/var/backups/hawkeye' });
      assert.equal(checkBackupFolder(path.join(config.DEPLOY_BASE_DIR, '.backups')).ok, true);
    });
  });

  describe('saveBackupSettings', () => {
    for (const [label, body] of [
      ['keep 0', { keep: 0 }],
      ['keep 366', { keep: 366 }],
      ['time 25:00', { schedule: { enabled: true, frequency: 'daily', weekday: 1, time: '25:00' } }],
      ['weekday 7', { schedule: { enabled: true, frequency: 'weekly', weekday: 7, time: '03:00' } }],
      ['frequency hourly', { schedule: { enabled: true, frequency: 'hourly', weekday: 1, time: '03:00' } }],
      ['a relative folder', { folder: 'backups' }],
    ]) {
      it(`refuses ${label}`, async () => {
        const result = await saveBackupSettings(body);
        assert.equal(result.ok, false);
        assert.equal(result.status, 400);
      });
    }

    it('saves keep and schedule and keeps the rest', async () => {
      const result = await saveBackupSettings({
        keep: 14,
        schedule: { enabled: true, frequency: 'weekly', weekday: 0, time: '02:30' },
      });
      assert.equal(result.ok, true);
      assert.deepEqual(await getBackupSettings(), {
        folder: path.join(path.dirname(config.SQLITE_DB_PATH), 'backups'),
        keep: 14,
        schedule: { enabled: true, frequency: 'weekly', weekday: 0, time: '02:30' },
        passwordSet: false,
      });
    });
  });

  describe('password', () => {
    it('refuses a short one', async () => {
      const result = await setBackupPassword('short');
      assert.equal(result.ok, false);
      assert.match(result.error, /at least 8/);
    });

    it('stores one and says it is set', async () => {
      assert.deepEqual(await setBackupPassword('correct horse'), { ok: true });
      assert.equal((await getBackupSettings()).passwordSet, true);
      assert.equal(await getBackupPassword(), 'correct horse');
    });

    it('has none by default', async () => {
      assert.equal(await getBackupPassword(), null);
    });
  });
});

describe('hawkeyeEnv', () => {
  let before;

  beforeEach(() => {
    before = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
  });

  afterEach(() => {
    fs.writeFileSync(config.ENV_FILE_PATH, before, 'utf8');
  });

  it('reads every key, the sensitive ones too', () => {
    fs.writeFileSync(config.ENV_FILE_PATH, '# comment\nPORT=3030\nAUTH_PASSWORD_HASH=abc\n', 'utf8');
    assert.deepEqual(readHawkeyeEnv(), { PORT: '3030', AUTH_PASSWORD_HASH: 'abc' });
  });

  it('merges values and keeps comments and other keys', () => {
    fs.writeFileSync(config.ENV_FILE_PATH, '# comment\nPORT=3030\nHOST=0.0.0.0\n', 'utf8');
    writeHawkeyeEnv({ PORT: '4000', SESSION_TTL_MS: '1000' });
    assert.equal(
      fs.readFileSync(config.ENV_FILE_PATH, 'utf8'),
      '# comment\nPORT=4000\nHOST=0.0.0.0\n\nSESSION_TTL_MS=1000',
    );
  });

  it('refuses a value with a line break', () => {
    assert.throws(() => writeHawkeyeEnv({ PORT: '1\nAUTH_PASSWORD_HASH=x' }), /line break/);
  });

  it('refuses a key that is not an env key', () => {
    assert.throws(() => writeHawkeyeEnv({ 'port number': '1' }), /not an env key/);
  });
});
