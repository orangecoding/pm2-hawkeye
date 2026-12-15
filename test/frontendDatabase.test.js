/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it } from 'mocha';
import assert from 'node:assert/strict';
import {
  ASSISTANT_STEPS,
  canContinue,
  copyEstimate,
  defaultSslMode,
  describeSeconds,
  fieldsFromUrl,
  forgetMigration,
  formatCount,
  formatWhen,
  mergeMigrationState,
  migrateLabel,
  migrationActive,
  progressPercent,
  recallMigration,
  rememberMigration,
  rememberDismissedRun,
  recallDismissedRun,
  remainingSeconds,
  roleNameProblem,
  serverVersionLabel,
  tablesOf,
  targetLabel,
  targetRequest,
  tlsNote,
} from '../src/services/database.js';

/**
 * A storage like sessionStorage, kept in a Map.
 *
 * @returns {{ getItem: (key: string) => string | null, setItem: (key: string, value: string) => void, removeItem: (key: string) => void, map: Map<string, string> }}
 */
function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

/**
 * A migration state with the given phase and progress.
 *
 * @param {string} id
 * @param {string} phase
 * @param {number} [copiedRows]
 * @returns {object}
 */
const migration = (id, phase, copiedRows = 0) => ({
  id,
  direction: 'to-postgres',
  phase,
  tables: [],
  copiedRows,
  totalRows: 100,
  startedAt: 1,
});

describe('frontend database', () => {
  it('names the five steps of the assistant', () => {
    assert.deepEqual(ASSISTANT_STEPS, ['Target', 'Check', 'Overview', 'Copy', 'Done']);
  });

  it('labels the migration by the other client', () => {
    assert.equal(migrateLabel('sqlite'), 'Migrate to PostgreSQL');
    assert.equal(migrateLabel('postgres'), 'Migrate to SQLite');
  });

  it('defaults TLS like the server', () => {
    for (const host of ['localhost', '127.0.0.1', '::1', '/var/run/postgresql']) {
      assert.equal(defaultSslMode(host), 'disable', host);
    }
    assert.equal(defaultSslMode('db.internal'), 'require');
  });

  it('shows the version number of a PostgreSQL server without its build note', () => {
    assert.equal(serverVersionLabel('16.16 (Debian 16.16-1.pgdg13+1)'), '16.16');
    assert.equal(serverVersionLabel('17beta1'), '17');
    assert.equal(serverVersionLabel('14.2'), '14.2');
    assert.equal(serverVersionLabel(null), '');
  });

  it('continues while no check item is an error', () => {
    assert.equal(canContinue([{ status: 'ok' }, { status: 'warning' }]), true);
    assert.equal(canContinue([{ status: 'ok' }, { status: 'error' }]), false);
  });

  it('turns the copied rows into a percentage', () => {
    assert.equal(progressPercent({ copiedRows: 742239, totalRows: 1413252 }), 53);
    assert.equal(progressPercent({ copiedRows: 0, totalRows: 0 }), 0);
    assert.equal(progressPercent({ copiedRows: 1413251, totalRows: 1413252 }), 99, 'never 100 before the end');
    assert.equal(progressPercent({ copiedRows: 1413252, totalRows: 1413252 }), 100);
    assert.equal(progressPercent(null), 0);
  });

  it('fills the fields from a connection URL', () => {
    assert.deepEqual(fieldsFromUrl('postgres://u:p%40ss@db:5433/hawkeye?sslmode=require'), {
      host: 'db',
      port: 5433,
      user: 'u',
      password: 'p@ss',
      database: 'hawkeye',
      sslMode: 'require',
    });
  });

  it('leaves out what a URL does not name', () => {
    assert.deepEqual(fieldsFromUrl('postgresql://db.internal'), { host: 'db.internal', port: 5432 });
    assert.deepEqual(fieldsFromUrl('  postgres://admin@db.internal:6000/  '), {
      host: 'db.internal',
      port: 6000,
      user: 'admin',
    });
  });

  it('reads no URL that is not PostgreSQL', () => {
    assert.equal(fieldsFromUrl('db.internal:5432'), null);
    assert.equal(fieldsFromUrl('mysql://u:p@db/hawkeye'), null);
    assert.equal(fieldsFromUrl(''), null);
  });

  it('reads no URL with a raw % in it instead of throwing', () => {
    assert.equal(fieldsFromUrl('postgres://u:50%off@db/x'), null);
    assert.equal(fieldsFromUrl('postgres://u:p@db/sales%zz'), null);
    assert.equal(fieldsFromUrl('postgres://u:50%25off@db/x').password, '50%off');
  });

  it('checks the name of the dedicated user like the server', () => {
    assert.equal(roleNameProblem('hawkeye'), null);
    assert.equal(roleNameProblem('_hawk_2'), null);
    assert.equal(roleNameProblem(`a${'b'.repeat(62)}`), null);
    for (const name of ['', 'Hawkeye', '2hawk', 'hawk-eye', `a${'b'.repeat(63)}`]) {
      assert.match(roleNameProblem(name), /lowercase/, name);
    }
  });

  it('builds the request body of the check and the migration', () => {
    const fields = {
      host: ' db.internal ',
      port: '5433',
      database: 'hawkeye',
      user: 'postgres',
      password: 'secret',
      sslMode: 'require',
      caFile: '/etc/ca.pem',
    };
    assert.deepEqual(targetRequest('postgres', fields, ''), {
      target: 'postgres',
      host: 'db.internal',
      port: '5433',
      database: 'hawkeye',
      user: 'postgres',
      password: 'secret',
      sslMode: 'require',
      caFile: null,
    });
    assert.equal(targetRequest('postgres', { ...fields, sslMode: 'verify-full' }, '').caFile, '/etc/ca.pem');
    assert.deepEqual(targetRequest('sqlite', fields, ' /var/lib/h/pm2-hawkeye.db '), {
      target: 'sqlite',
      path: '/var/lib/h/pm2-hawkeye.db',
    });
  });

  it('names a PostgreSQL target like a connection string without its password', () => {
    assert.equal(
      targetLabel({ user: 'postgres', host: 'db.internal', port: '5432', database: 'hawkeye' }),
      'postgres@db.internal:5432/hawkeye',
    );
    assert.equal(targetLabel({ user: 'u', host: 'db', port: '', database: '' }), 'u@db:5432/hawkeye');
  });

  it('notes a TLS mode that leaves something open', () => {
    assert.deepEqual(tlsNote('require', 'db.internal'), { text: 'certificate not checked', warn: true });
    assert.deepEqual(tlsNote('disable', 'db.internal'), { text: 'not encrypted', warn: true });
    assert.equal(tlsNote('disable', 'localhost'), null);
    assert.equal(tlsNote('verify-full', 'db.internal'), null);
  });

  it('tells a running migration from a finished one', () => {
    for (const phase of ['preparing', 'copying', 'comparing', 'restarting', 'waiting-restart']) {
      assert.equal(migrationActive({ phase }), true, phase);
    }
    for (const phase of ['failed', 'cancelled']) assert.equal(migrationActive({ phase }), false, phase);
    assert.equal(migrationActive(null), false);
  });

  it('keeps the state that is further along', () => {
    const copying = migration('a', 'copying', 40);
    assert.equal(mergeMigrationState(null, copying), copying);
    assert.equal(mergeMigrationState(copying, migration('a', 'copying', 10)), copying, 'an older answer is dropped');
    const later = migration('a', 'copying', 60);
    assert.equal(mergeMigrationState(copying, later), later);
    const restarting = migration('a', 'restarting', 100);
    assert.equal(mergeMigrationState(restarting, migration('a', 'comparing', 100)), restarting);
    const next = migration('b', 'preparing');
    assert.equal(mergeMigrationState(restarting, next), next, 'another run replaces the old one');
    assert.equal(mergeMigrationState(copying, null), null, 'a process without a run has none');
  });

  it('lists the tables of a run, or of the database before the copy starts', () => {
    const tables = [{ name: 'deployments', total: 2, copied: 1, status: 'copying' }];
    assert.equal(tablesOf({ tables }, { deployments: 2 }), tables);
    assert.deepEqual(tablesOf({ tables: [] }, { deployments: 2, log_entries: 5 }), [
      { name: 'deployments', total: 2, copied: 0, status: 'waiting' },
      { name: 'log_entries', total: 5, copied: 0, status: 'waiting' },
    ]);
    assert.deepEqual(tablesOf(null, null), []);
  });

  it('writes counts with thousands separators', () => {
    assert.equal(formatCount(1413252), '1,413,252');
    assert.equal(formatCount(0), '0');
  });

  it('writes a duration in minutes and seconds', () => {
    assert.equal(describeSeconds(50), '50 s');
    assert.equal(describeSeconds(112), '1 min 52 s');
    assert.equal(describeSeconds(120), '2 min');
    assert.equal(describeSeconds(0.4), '1 s');
  });

  it('estimates how long the copy takes', () => {
    assert.equal(copyEstimate(5_000_000), 'about 2 minutes');
    assert.equal(copyEstimate(5000), 'under a minute');
    assert.equal(copyEstimate(1_413_252), 'under a minute');
    assert.equal(copyEstimate(2_400_000), 'about 1 minute');
  });

  it('works out the time left from the rate seen so far', () => {
    const first = { at: 1000, copied: 0 };
    assert.equal(remainingSeconds(first, { copiedRows: 0, totalRows: 100 }, 5000), null, 'no rate yet');
    assert.equal(remainingSeconds(first, { copiedRows: 50, totalRows: 100 }, 11000), 10);
    assert.equal(remainingSeconds(null, { copiedRows: 50, totalRows: 100 }, 11000), null);
  });

  it('says when a migration ran', () => {
    const now = new Date(2026, 11, 15, 16, 0).getTime();
    assert.equal(formatWhen(new Date(2026, 11, 15, 14, 30).getTime(), now), 'Today 14:30');
    assert.equal(formatWhen(new Date(2026, 11, 14, 9, 5).getTime(), now), 'Yesterday 09:05');
    assert.equal(formatWhen(new Date(2026, 10, 2, 9, 5).getTime(), now), '2 Nov 2026, 09:05');
  });

  it('keeps a closed run closed across visits', () => {
    const storage = memoryStorage();
    assert.equal(recallDismissedRun(storage), null);
    rememberDismissedRun('run-1', storage);
    assert.equal(recallDismissedRun(storage), 'run-1');
    rememberDismissedRun(null, storage);
    assert.equal(recallDismissedRun(storage), null);
    assert.equal(recallDismissedRun(undefined), null, 'no storage, nothing dismissed');
  });

  it('remembers a migration across the sign-in after the restart', () => {
    const storage = memoryStorage();
    assert.equal(recallMigration(storage), null);
    rememberMigration({ id: 'a', to: 'postgres', startedAt: 5 }, storage);
    assert.deepEqual(recallMigration(storage), { id: 'a', to: 'postgres', startedAt: 5 });
    forgetMigration(storage);
    assert.equal(recallMigration(storage), null);
    storage.setItem('hawkeye.databaseMigration', '{not json');
    assert.equal(recallMigration(storage), null, 'a damaged entry is no migration');
    assert.equal(recallMigration(undefined), null, 'no storage, no migration');
  });
});
