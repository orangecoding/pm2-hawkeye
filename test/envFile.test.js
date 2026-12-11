/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../lib/config.js';
import { checkEnvFilePath, normalizeEnvContent, readEnvFile, writeEnvFile } from '../lib/service/envFile.js';
import { releasesDir, sharedDir } from '../lib/service/releases.js';

describe('envFile', () => {
  let dir;
  let deployPath;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-envfile-'));
    deployPath = path.join(dir, 'apps', 'my-app');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('checkEnvFilePath', () => {
    it('accepts absolute paths with an env file name', () => {
      for (const good of ['/opt/x/.env', '/opt/x/.env.production', '/opt/x/app.env']) {
        assert.deepEqual(checkEnvFilePath(good, { deployPath }), { ok: true, path: good }, good);
      }
      const shared = path.join(sharedDir(deployPath), '.env');
      assert.equal(checkEnvFilePath(shared, { deployPath }).ok, true, 'the shared folder outlives releases');
    });

    it('rejects relative, unnormalized, half-typed and non-env paths', () => {
      for (const bad of ['.env', 'conf/.env', '/opt/to', '/a/../b/.env', '/opt/x/config.json', '/opt/x/', '', 7]) {
        assert.equal(checkEnvFilePath(bad, { deployPath }).ok, false, String(bad));
      }
      assert.equal(checkEnvFilePath(`/opt/${'a'.repeat(500)}/.env`, { deployPath }).ok, false);
    });

    it('rejects a path inside the app folder or its releases', () => {
      const inApp = checkEnvFilePath(path.join(deployPath, '.env'), { deployPath });
      assert.equal(inApp.ok, false);
      assert.match(inApp.error, /Shared paths/);
      assert.equal(checkEnvFilePath(path.join(releasesDir(deployPath), 'x', '.env'), { deployPath }).ok, false);
    });

    it("rejects Hawkeye's own .env, also through a linked folder", () => {
      assert.equal(checkEnvFilePath(config.ENV_FILE_PATH, { deployPath }).ok, false);
      const link = path.join(dir, 'linked');
      fs.symlinkSync(path.dirname(config.ENV_FILE_PATH), link);
      assert.equal(checkEnvFilePath(path.join(link, path.basename(config.ENV_FILE_PATH)), { deployPath }).ok, false);
    });
  });

  describe('normalizeEnvContent', () => {
    it('uses LF line endings and ends with a newline', () => {
      assert.deepEqual(normalizeEnvContent('A=1\r\nB=2'), { ok: true, content: 'A=1\nB=2\n' });
      assert.deepEqual(normalizeEnvContent(''), { ok: true, content: '' });
    });

    it('rejects what is not a small text file', () => {
      assert.equal(normalizeEnvContent('A=\0').ok, false);
      assert.equal(normalizeEnvContent('x'.repeat(65_537)).ok, false);
      assert.equal(normalizeEnvContent(null).ok, false);
    });
  });

  describe('readEnvFile and writeEnvFile', () => {
    it('creates missing folders and writes the file for its owner only', () => {
      const file = path.join(dir, 'secrets', 'my-app', '.env');
      assert.deepEqual(readEnvFile(file), { exists: false, content: '' });

      writeEnvFile(file, 'A=1\n');

      assert.deepEqual(readEnvFile(file), { exists: true, content: 'A=1\n' });
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
      writeEnvFile(file, 'A=2\n');
      assert.equal(readEnvFile(file).content, 'A=2\n');
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['.env'], 'no temp file is left behind');
    });

    it('keeps an existing file readable only by its owner', () => {
      const file = path.join(dir, '.env');
      fs.writeFileSync(file, 'A=1\n', { mode: 0o644 });
      writeEnvFile(file, 'A=2\n');
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    });

    it('refuses a link or a folder at the path', () => {
      const target = path.join(dir, 'target.env');
      fs.writeFileSync(target, 'A=1\n');
      const link = path.join(dir, '.env');
      fs.symlinkSync(target, link);
      assert.throws(() => writeEnvFile(link, 'A=2\n'), /not a regular file/);
      assert.throws(() => readEnvFile(link), /not a regular file/);
      assert.equal(fs.readFileSync(target, 'utf8'), 'A=1\n');

      const folder = path.join(dir, 'x.env');
      fs.mkdirSync(folder);
      assert.throws(() => writeEnvFile(folder, 'A=2\n'), /not a regular file/);
    });
  });
});
