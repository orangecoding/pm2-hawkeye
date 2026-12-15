/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import config from '../lib/config.js';
import {
  DB_ENV_KEYS,
  PG_ENV_KEYS,
  defaultSslMode,
  isLocalHost,
  pgEnvValues,
  readDbConfig,
  resolveSqlitePath,
} from '../lib/service/databaseConfig.js';
import { formatEnvValue, readHawkeyeEnv, writeHawkeyeEnv } from '../lib/service/hawkeyeEnv.js';

describe('database config', () => {
  it('knows the ten keys, seven of them for PostgreSQL', () => {
    assert.deepEqual(
      [...DB_ENV_KEYS].sort(),
      [
        'DB_CLIENT',
        'DB_PREVIOUS_CLIENT',
        'PG_DATABASE',
        'PG_HOST',
        'PG_PASSWORD',
        'PG_PORT',
        'PG_SSLMODE',
        'PG_SSL_CA',
        'PG_USER',
        'SQLITE_DB_PATH',
      ].sort(),
    );
    assert.equal(PG_ENV_KEYS.size, 7);
    assert.equal(
      [...PG_ENV_KEYS].every((key) => key.startsWith('PG_')),
      true,
    );
  });

  it('defaultSslMode', () => {
    for (const host of ['localhost', '127.0.0.1', '::1', '/var/run/postgresql']) {
      assert.equal(isLocalHost(host), true, host);
      assert.equal(defaultSslMode(host), 'disable', host);
    }
    assert.equal(defaultSslMode('db.internal'), 'require');
  });

  it('resolves the SQLite path like config.js always did', () => {
    assert.equal(
      resolveSqlitePath(undefined),
      path.join(path.resolve(config.PUBLIC_DIR, '..'), 'data', 'pm2-hawkeye.db'),
    );
    assert.equal(resolveSqlitePath('/var/lib/hh'), '/var/lib/hh/pm2-hawkeye.db');
    assert.equal(resolveSqlitePath('/var/lib/x.db'), '/var/lib/x.db');
  });

  describe('readDbConfig', () => {
    it('defaults to SQLite', () => {
      const db = readDbConfig({});
      assert.equal(db.client, 'sqlite');
      assert.equal(db.previousClient, null);
      assert.equal(db.pg, null);
      assert.match(db.sqlitePath, /pm2-hawkeye\.db$/);
    });

    it('reads PostgreSQL with its defaults', () => {
      const db = readDbConfig({ DB_CLIENT: 'postgres', DB_PREVIOUS_CLIENT: 'sqlite', PG_HOST: 'db.internal' });
      assert.equal(db.client, 'postgres');
      assert.equal(db.previousClient, 'sqlite');
      assert.deepEqual(db.pg, {
        host: 'db.internal',
        port: 5432,
        database: '',
        user: '',
        password: '',
        sslMode: 'require',
        caFile: null,
      });
      assert.equal(readDbConfig({ DB_CLIENT: 'postgres', PG_HOST: 'localhost' }).pg.sslMode, 'disable');
    });

    it('takes every value as given', () => {
      const pg = {
        host: 'h',
        port: 6543,
        database: 'hawkeye',
        user: 'u',
        password: 'p',
        sslMode: 'verify-full',
        caFile: '/ca.pem',
      };
      const env = { DB_CLIENT: 'postgres', ...pgEnvValues(pg) };
      assert.deepEqual(readDbConfig(env).pg, pg);
    });

    it('refuses what could silently turn TLS off or point nowhere', () => {
      assert.throws(() => readDbConfig({ DB_CLIENT: 'mysql' }), /DB_CLIENT/);
      assert.throws(
        () => readDbConfig({ DB_CLIENT: 'postgres', PG_HOST: 'h', PG_SSLMODE: 'verify_full' }),
        /PG_SSLMODE must be disable, require or verify-full\./,
      );
      for (const port of ['abc', '0', '70000', '5432.5', '-1']) {
        assert.throws(
          () => readDbConfig({ DB_CLIENT: 'postgres', PG_HOST: 'h', PG_PORT: port }),
          /PG_PORT must be a port number\./,
          port,
        );
      }
    });

    it('ignores leftover PostgreSQL keys while neither client is PostgreSQL', () => {
      const leftover = { PG_HOST: 'h', PG_PORT: 'not-a-port', PG_SSLMODE: 'verify_full' };
      const db = readDbConfig(leftover);
      assert.equal(db.client, 'sqlite');
      assert.equal(db.pg, null);
      assert.throws(() => readDbConfig({ ...leftover, DB_PREVIOUS_CLIENT: 'postgres' }), /PG_SSLMODE/);
      assert.equal(readDbConfig({ DB_PREVIOUS_CLIENT: 'postgres', PG_HOST: 'h' }).pg.host, 'h');
    });

    it('reads the .env file by default', () => {
      const before = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
      try {
        fs.writeFileSync(config.ENV_FILE_PATH, 'DB_PREVIOUS_CLIENT=postgres\n', 'utf8');
        assert.equal(readDbConfig().previousClient, 'postgres');
      } finally {
        fs.writeFileSync(config.ENV_FILE_PATH, before, 'utf8');
      }
    });
  });
});

describe('hawkeyeEnv quoting', () => {
  let before;

  beforeEach(() => {
    before = fs.readFileSync(config.ENV_FILE_PATH, 'utf8');
  });

  afterEach(() => {
    fs.writeFileSync(config.ENV_FILE_PATH, before, 'utf8');
  });

  for (const value of ['p@ss:w/rd%', 'has#hash', "it's", 'say "hi"', ' lead space', 'mix\'"#', '', 'back\\slash']) {
    it(`formatEnvValue round-trips through dotenv: ${JSON.stringify(value)}`, () => {
      assert.equal(dotenv.parse(`K=${formatEnvValue(value)}`).K, value);
    });
  }

  it('refuses a value no quoting can hold', () => {
    assert.throws(() => formatEnvValue('a\'b"c`d'), /cannot be stored/);
    assert.throws(
      () => formatEnvValue("a'b\\c`d", 'PG_PASSWORD'),
      /The value of PG_PASSWORD cannot be stored in \.env\./,
    );
  });

  it('writes .env with mode 0600 and removes keys set to null', () => {
    fs.writeFileSync(config.ENV_FILE_PATH, '# keep\nPORT=3030\nPG_PASSWORD=old\nHOST=0.0.0.0\n', { mode: 0o644 });
    writeHawkeyeEnv({ PG_PASSWORD: null, PG_USER: "it's me", PORT: '4000' });
    assert.equal(fs.statSync(config.ENV_FILE_PATH).mode & 0o777, 0o600);
    assert.equal(
      fs.readFileSync(config.ENV_FILE_PATH, 'utf8'),
      '# keep\nPORT=4000\nHOST=0.0.0.0\n\nPG_USER="it\'s me"',
    );
    assert.deepEqual(readHawkeyeEnv(), { PORT: '4000', HOST: '0.0.0.0', PG_USER: "it's me" });
  });

  it('leaves .env byte for byte as it was when the write fails', function () {
    if (process.getuid?.() === 0) return this.skip();
    const original = '# keep\nPORT=3030\nAUTH_PASSWORD_HASH=abc\n';
    fs.writeFileSync(config.ENV_FILE_PATH, original, { mode: 0o600 });
    const folder = path.dirname(config.ENV_FILE_PATH);
    const before = fs.readdirSync(folder).sort();
    fs.chmodSync(folder, 0o500);
    try {
      assert.throws(() => writeHawkeyeEnv({ PORT: '4000' }));
    } finally {
      fs.chmodSync(folder, 0o700);
    }
    assert.equal(fs.readFileSync(config.ENV_FILE_PATH, 'utf8'), original);
    assert.equal(fs.statSync(config.ENV_FILE_PATH).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(folder).sort(), before, 'no temp file is left behind');
  });

  it('reads quoted values without their quotes', () => {
    fs.writeFileSync(config.ENV_FILE_PATH, 'A=\'x y\'\nB="z # w"\nC=plain # note\n', 'utf8');
    assert.deepEqual(readHawkeyeEnv(), { A: 'x y', B: 'z # w', C: 'plain' });
  });
});
