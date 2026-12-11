/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import config from '../lib/config.js';
import {
  checkEnvFilePath,
  formatEnvValue,
  normalizeEnvContent,
  readEnvFile,
  updateEnvContent,
  writeEnvFile,
} from '../lib/service/envFile.js';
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

  describe('updateEnvContent', () => {
    it('changes, adds and removes variables and keeps everything else', () => {
      const before = ['# database', 'DB_URL=postgres://old', '', 'export TOKEN="abc"', 'KEEP=1 # stays', 'GONE=x'].join(
        '\n',
      );
      const result = updateEnvContent(before, {
        set: { DB_URL: 'postgres://new', TOKEN: 'def', NEW: 'yes' },
        unset: ['GONE', 'NOPE'],
      });
      assert.equal(result.ok, true);
      assert.equal(
        result.content,
        ['# database', 'DB_URL=postgres://new', '', 'TOKEN=def', 'KEEP=1 # stays', 'NEW=yes'].join('\n'),
      );
      assert.deepEqual(result.changed, ['DB_URL', 'TOKEN']);
      assert.deepEqual(result.added, ['NEW']);
      assert.deepEqual(result.removed, ['GONE']);
      assert.deepEqual(result.missing, ['NOPE']);
    });

    it('replaces a value that spans lines and drops repeated keys', () => {
      const before = 'KEY="line one\nline two"\nOTHER=1\nKEY=again';
      const result = updateEnvContent(before, { set: { KEY: 'flat' } });
      assert.equal(result.content, 'KEY=flat\nOTHER=1');
    });

    it('starts an empty file', () => {
      assert.equal(updateEnvContent('', { set: { A: '1' } }).content, 'A=1');
    });

    it('refuses bad names, a name in both lists and unwritable values, without echoing values', () => {
      assert.equal(updateEnvContent('', { set: { 'BAD-NAME': '1' } }).ok, false);
      assert.equal(updateEnvContent('', { set: { A: '1' }, unset: ['A'] }).ok, false);
      assert.equal(updateEnvContent('', {}).ok, false);
      const tooLong = updateEnvContent('', { set: { SECRET: 'x'.repeat(8193) } });
      assert.equal(tooLong.ok, false);
      assert.match(tooLong.error, /SECRET/);
      // Every quote style and a line break: dotenv has no way to read that back.
      const impossible = updateEnvContent('', { set: { SECRET: 'a\'b`c"d\ne' } });
      assert.equal(impossible.ok, false);
      assert.doesNotMatch(impossible.error, /a'b/);
    });
  });

  describe('formatEnvValue', () => {
    it('writes values dotenv reads back unchanged', () => {
      const values = [
        'plain',
        '',
        'hello world',
        'a#b',
        "it's",
        'say "hi"',
        'line1\nline2',
        'x=y',
        ' lead',
        'C:\\dir',
        '$HOME',
      ];
      for (const value of values) {
        const line = `KEY=${formatEnvValue(value)}`;
        assert.equal(dotenv.parse(line).KEY, value, line);
      }
      assert.equal(formatEnvValue('postgres://u@h:5432/db'), 'postgres://u@h:5432/db');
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
