/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BackupFormatError,
  BackupPasswordError,
  packBackup,
  readBackupSummary,
  unpackBackup,
} from '../lib/service/backupArchive.js';

/** @returns {import('../lib/service/backupArchive.js').BackupSummary} */
function summary() {
  return {
    format: 1,
    createdAt: 1797013000000,
    trigger: 'manual',
    hawkeyeVersion: '7.7.0',
    deployments: ['fredy_self'],
    settings: true,
  };
}

/** Every file below `dir`, relative path to content. */
function readTree(dir) {
  const out = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    out[path.relative(dir, full)] = fs.readFileSync(full).toString('base64');
  }
  return out;
}

describe('backupArchive', () => {
  let tmp;
  let source;
  let file;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-archive-'));
    source = path.join(tmp, 'source');
    fs.mkdirSync(path.join(source, 'deployments/a/shared/db'), { recursive: true });
    fs.writeFileSync(path.join(source, 'manifest.json'), '{"format":1}');
    fs.writeFileSync(path.join(source, 'deployments/a/shared/db/x.bin'), crypto.randomBytes(1024 * 1024));
    file = path.join(tmp, 'hawkeye-backup-20261211-030000-manual.hkb');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('round trip restores every file byte for byte', async () => {
    await packBackup(source, file, 'correct horse', summary());
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    const back = await unpackBackup(file, 'correct horse', target);
    assert.deepEqual(readTree(target), readTree(source));
    assert.deepEqual(back, summary());
  });

  it('reports the size of the written file', async () => {
    const { size } = await packBackup(source, file, 'correct horse', summary());
    assert.equal(size, fs.statSync(file).size);
  });

  it('readBackupSummary works without the password', async () => {
    await packBackup(source, file, 'correct horse', summary());
    assert.deepEqual(await readBackupSummary(file), summary());
  });

  it('wrong password is refused without writing anything', async () => {
    await packBackup(source, file, 'correct horse', summary());
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    await assert.rejects(unpackBackup(file, 'wrong horse', target), BackupPasswordError);
    assert.deepEqual(fs.readdirSync(target), []);
    assert.deepEqual(
      fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp')),
      [],
    );
  });

  it('reports a folder it cannot write to, not a wrong password', async () => {
    await packBackup(source, file, 'correct horse', summary());
    const locked = path.join(tmp, 'locked');
    const target = path.join(locked, 'target');
    fs.mkdirSync(target, { recursive: true });
    fs.chmodSync(locked, 0o500);
    try {
      await assert.rejects(unpackBackup(file, 'correct horse', target), (err) => {
        assert.equal(err instanceof BackupPasswordError, false, 'not a password error');
        assert.equal(err.code, 'EACCES');
        return true;
      });
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('a changed byte in the payload is refused', async () => {
    const { size } = await packBackup(source, file, 'correct horse', summary());
    const bytes = fs.readFileSync(file);
    bytes[size - 100] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    await assert.rejects(unpackBackup(file, 'correct horse', target), BackupPasswordError);
    assert.deepEqual(fs.readdirSync(target), []);
  });

  it('a changed byte in the summary is refused', async () => {
    await packBackup(source, file, 'correct horse', summary());
    const bytes = fs.readFileSync(file);
    const at = bytes.indexOf(Buffer.from('fredy_self'));
    bytes[at] = 'g'.charCodeAt(0);
    fs.writeFileSync(file, bytes);
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    await assert.rejects(unpackBackup(file, 'correct horse', target), BackupPasswordError);
  });

  it('a file that is not a backup is refused', async () => {
    fs.writeFileSync(file, 'hello');
    await assert.rejects(readBackupSummary(file), BackupFormatError);
    await assert.rejects(unpackBackup(file, 'correct horse', tmp), BackupFormatError);
  });

  it('a newer format is refused', async () => {
    await packBackup(source, file, 'correct horse', summary());
    const bytes = fs.readFileSync(file);
    bytes[4] = 2;
    fs.writeFileSync(file, bytes);
    await assert.rejects(
      readBackupSummary(file),
      (err) => err instanceof BackupFormatError && /newer/.test(err.message),
    );
  });

  it('links in the archive are not unpacked', async () => {
    fs.symlinkSync('/etc', path.join(source, 'deployments/a/shared/link'));
    await packBackup(source, file, 'correct horse', summary());
    const target = path.join(tmp, 'target');
    fs.mkdirSync(target);
    await unpackBackup(file, 'correct horse', target);
    assert.equal(fs.existsSync(path.join(target, 'deployments/a/shared/link')), false);
    assert.equal(fs.existsSync(path.join(target, 'deployments/a/shared/db/x.bin')), true);
  });

  it('writes the file with mode 600 and leaves no temp file', async () => {
    await packBackup(source, file, 'correct horse', summary());
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(
      fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp')),
      [],
    );
  });

  it('a failed pack leaves neither the file nor a temp file', async () => {
    await assert.rejects(packBackup(path.join(tmp, 'missing'), file, 'correct horse', summary()));
    assert.equal(fs.existsSync(file), false);
    assert.deepEqual(
      fs.readdirSync(tmp).filter((name) => name.endsWith('.tmp')),
      [],
    );
  });
});
