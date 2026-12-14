/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import app from '../lib/transport/server.js';
import { getDb } from '../lib/storage/db.js';
import { errorMessage, firstKeyword, toCell, MAX_CELL_LENGTH } from '../lib/service/sqlValues.js';
import { sslOption } from '../lib/service/sqlPostgres.js';
import {
  browseDirectory,
  createConnection,
  listConnections,
  loadSchema,
  removeConnection,
  runQuery,
  testConnection,
  updateConnection,
  validateConnection,
} from '../lib/service/sqlExplorer.js';

const ACTOR = { name: 'User: test', identity: 'test' };

/** Fields of a PostgreSQL connection that pass validation. */
const PG_FIELDS = { name: 'Local PG', type: 'postgres', host: 'localhost', port: 5432, user: 'app', database: 'app' };

describe('SQL Explorer', function () {
  this.timeout(20_000);

  let dir;
  let dbFile;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-sql-'));
    dbFile = path.join(dir, 'app.db');
    const db = new Database(dbFile);
    db.exec(`
      CREATE TABLE jobs (id INTEGER PRIMARY KEY, queue TEXT NOT NULL, attempts INTEGER, payload BLOB);
      CREATE VIEW failed AS SELECT queue FROM jobs WHERE attempts > 2;
      INSERT INTO jobs (queue, attempts, payload) VALUES ('email', 3, x'0102ff'), ('email', 9007199254740993, NULL),
        ('webhooks', 1, NULL);
    `);
    db.close();
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a database');
    fs.mkdirSync(path.join(dir, 'sub'));
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  beforeEach(() => getDb().prepare('DELETE FROM sql_connections').run());

  describe('values', () => {
    it('keeps big integers and binary data intact as text', () => {
      assert.equal(toCell(42n), 42);
      assert.equal(toCell(9007199254740993n), '9007199254740993');
      assert.equal(toCell(Buffer.from([1, 2, 255])), '\\x0102ff');
      assert.equal(toCell(null), null);
      assert.equal(toCell('x'.repeat(MAX_CELL_LENGTH + 5)).length, MAX_CELL_LENGTH + 1);
    });

    it('spells out an AggregateError, which has no message of its own', () => {
      const refused = (address) =>
        Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: 'ECONNREFUSED' });
      const aggregate = new AggregateError([refused('::1:15432'), refused('127.0.0.1:15432')]);
      assert.equal(errorMessage(aggregate), 'connect ECONNREFUSED ::1:15432; connect ECONNREFUSED 127.0.0.1:15432');
      assert.equal(errorMessage(new Error('boom')), 'boom');
      assert.equal(errorMessage('plain'), 'plain');
    });

    it('names a statement by its first keyword after comments', () => {
      assert.equal(firstKeyword('-- clean up\n/* old rows */ delete from jobs'), 'DELETE');
      assert.equal(firstKeyword('  with x as (select 1) update t set a = 1'), 'WITH');
      assert.equal(firstKeyword(''), '');
    });

    it('maps the SSL modes of the dialog to node-postgres', () => {
      assert.equal(sslOption('disable'), false);
      assert.deepEqual(sslOption('require'), { rejectUnauthorized: false });
      assert.deepEqual(sslOption('verify-full'), { rejectUnauthorized: true });
    });
  });

  describe('validation', () => {
    it('fills the PostgreSQL defaults', async () => {
      const result = await validateConnection({ name: ' PG ', type: 'postgres', host: 'db', user: 'app' });
      assert.equal(result.ok, true);
      assert.deepEqual(result.value, {
        name: 'PG',
        type: 'postgres',
        settings: { host: 'db', port: 5432, user: 'app', database: 'postgres', ssl: 'disable' },
        readOnly: true,
        rememberPassword: 'always',
      });
    });

    it('refuses incomplete or invalid fields', async () => {
      assert.equal((await validateConnection({ ...PG_FIELDS, name: '' })).status, 400);
      assert.equal((await validateConnection({ ...PG_FIELDS, type: 'mysql' })).status, 400);
      assert.equal((await validateConnection({ ...PG_FIELDS, port: 70000 })).status, 400);
      assert.equal((await validateConnection({ ...PG_FIELDS, host: 'a b' })).status, 400);
      assert.equal((await validateConnection({ ...PG_FIELDS, ssl: 'prefer' })).status, 400);
      assert.equal((await validateConnection({ ...PG_FIELDS, readOnly: 'yes' })).status, 400);
    });

    it('accepts only an absolute path to a SQLite file', async () => {
      const sqlite = (file) => validateConnection({ name: 'Lite', type: 'sqlite', path: file });
      assert.equal((await sqlite(dbFile)).ok, true);
      assert.match((await sqlite('app.db')).error, /absolute path/);
      assert.match((await sqlite(path.join(dir, 'missing.db'))).error, /no file/);
      assert.match((await sqlite(path.join(dir, 'notes.txt'))).error, /not a SQLite database/);
      assert.match((await sqlite(path.join(dir, 'sub'))).error, /not a file/);
    });
  });

  describe('passwords', () => {
    it('stores an "always" password but never hands it out', async () => {
      const { connection } = await createConnection({ ...PG_FIELDS, password: 'secret' });
      assert.equal(connection.hasPassword, true);
      assert.equal(connection.password, undefined);
      const row = getDb().prepare('SELECT password FROM sql_connections WHERE id = ?').get(connection.id);
      assert.equal(row.password, 'secret');
      assert.ok(!JSON.stringify(listConnections()).includes('secret'));
    });

    it('keeps a "restart" password in memory only', async () => {
      const { connection } = await createConnection({ ...PG_FIELDS, rememberPassword: 'restart', password: 'secret' });
      assert.equal(connection.hasPassword, true);
      const row = getDb().prepare('SELECT password FROM sql_connections WHERE id = ?').get(connection.id);
      assert.equal(row.password, null);
    });

    it('keeps no "never" password and asks for it', async () => {
      const { connection } = await createConnection({ ...PG_FIELDS, rememberPassword: 'never', password: 'secret' });
      assert.equal(connection.hasPassword, false);
      const answer = await runQuery(connection.id, { sql: 'select 1' }, ACTOR);
      assert.deepEqual(answer.result, { status: 'password' });
    });

    it('keeps the password when an update leaves it out, and drops it on null', async () => {
      const { connection } = await createConnection({ ...PG_FIELDS, password: 'secret' });
      const kept = await updateConnection(connection.id, { ...PG_FIELDS, name: 'Renamed' });
      assert.equal(kept.connection.name, 'Renamed');
      assert.equal(kept.connection.hasPassword, true);
      const moved = await updateConnection(connection.id, { ...PG_FIELDS, rememberPassword: 'restart' });
      assert.equal(moved.connection.hasPassword, true);
      assert.equal(getDb().prepare('SELECT password FROM sql_connections').get().password, null);
      const back = await updateConnection(connection.id, { ...PG_FIELDS, rememberPassword: 'always' });
      assert.equal(getDb().prepare('SELECT password FROM sql_connections').get().password, 'secret');
      assert.equal(back.connection.hasPassword, true);
      const cleared = await updateConnection(connection.id, { ...PG_FIELDS, password: null });
      assert.equal(cleared.connection.hasPassword, false);
    });
  });

  describe('SQLite', () => {
    /** Create a SQLite connection to the test file. */
    const sqliteConnection = async (readOnly = true) =>
      (await createConnection({ name: 'App', type: 'sqlite', path: dbFile, readOnly })).connection;

    it('tests the file before it is saved', async () => {
      const { result } = await testConnection({ type: 'sqlite', path: dbFile });
      assert.equal(result.status, 'ok');
      assert.match(result.version, /^SQLite 3\./);
      assert.match(result.detail, /1 table,/);
    });

    it('lists tables and views with their columns', async () => {
      const connection = await sqliteConnection();
      const { result } = await loadSchema(connection.id);
      assert.equal(result.status, 'ok');
      const [main] = result.schemas;
      assert.equal(main.name, 'main');
      assert.deepEqual(
        main.tables.map((t) => [t.name, t.columns.map((c) => c.name)]),
        [['jobs', ['id', 'queue', 'attempts', 'payload']]],
      );
      assert.deepEqual(
        main.views.map((v) => v.name),
        ['failed'],
      );
    });

    it('returns typed columns and stops at the row limit', async () => {
      const connection = await sqliteConnection();
      const { result } = await runQuery(connection.id, { sql: 'SELECT * FROM jobs ORDER BY id', limit: 2 }, ACTOR);
      assert.equal(result.status, 'ok');
      assert.deepEqual(result.columns, [
        { name: 'id', type: 'INTEGER' },
        { name: 'queue', type: 'TEXT' },
        { name: 'attempts', type: 'INTEGER' },
        { name: 'payload', type: 'BLOB' },
      ]);
      assert.deepEqual(result.rows, [
        [1, 'email', 3, '\\x0102ff'],
        [2, 'email', '9007199254740993', null],
      ]);
      assert.equal(result.truncated, true);
      assert.equal(result.command, 'SELECT');
    });

    it('asks before a statement that changes data, and runs it once confirmed', async () => {
      const connection = await sqliteConnection(false);
      const sql = "UPDATE jobs SET queue = 'mail' WHERE queue = 'email'";
      const asked = await runQuery(connection.id, { sql }, ACTOR);
      assert.deepEqual(asked.result, { status: 'confirm', command: 'UPDATE' });
      const done = await runQuery(connection.id, { sql, confirmWrite: true }, ACTOR);
      assert.equal(done.result.status, 'ok');
      assert.equal(done.result.affected, 2);
      const back = await runQuery(
        connection.id,
        { sql: "UPDATE jobs SET queue = 'email' WHERE queue = 'mail'", confirmWrite: true },
        ACTOR,
      );
      assert.equal(back.result.affected, 2);
    });

    it('refuses to change data over a read-only connection', async () => {
      const connection = await sqliteConnection(true);
      const { result } = await runQuery(connection.id, { sql: 'DELETE FROM jobs', confirmWrite: true }, ACTOR);
      assert.equal(result.status, 'error');
      assert.match(result.error, /read only/);
    });

    it('reports SQL errors as a result', async () => {
      const connection = await sqliteConnection();
      const { result } = await runQuery(connection.id, { sql: 'SELECT nope FROM jobs' }, ACTOR);
      assert.equal(result.status, 'error');
      assert.match(result.error, /no such column/);
    });

    it('refuses an empty statement and a bad row limit', async () => {
      const connection = await sqliteConnection();
      assert.equal((await runQuery(connection.id, { sql: '  ' }, ACTOR)).status, 400);
      assert.equal((await runQuery(connection.id, { sql: 'select 1', limit: 0 }, ACTOR)).status, 400);
      assert.equal((await runQuery('00000000-0000-0000-0000-000000000000', { sql: 'select 1' }, ACTOR)).status, 404);
    });

    it('has no other databases to switch to', async () => {
      const connection = await sqliteConnection();
      const query = await runQuery(connection.id, { sql: 'select 1', database: 'other' }, ACTOR);
      assert.equal(query.status, 400);
      assert.match(query.error, /Only a PostgreSQL connection/);
      assert.equal((await loadSchema(connection.id, undefined, 'other')).status, 400);
      // An empty name means the connection's own database.
      assert.equal((await runQuery(connection.id, { sql: 'select 1', database: '' }, ACTOR)).result.status, 'ok');
    });

    it('deletes a connection', async () => {
      const connection = await sqliteConnection();
      assert.deepEqual(removeConnection(connection.id), { ok: true });
      assert.equal(removeConnection(connection.id).status, 404);
    });
  });

  describe('file picker', () => {
    it('lists folders and SQLite files only', async () => {
      const listing = await browseDirectory(dir);
      assert.equal(listing.ok, true);
      assert.equal(listing.parent, path.dirname(dir));
      assert.deepEqual(
        listing.entries.map((e) => [e.name, e.kind]),
        [
          ['sub', 'dir'],
          ['app.db', 'sqlite'],
        ],
      );
    });

    it('refuses relative and missing folders', async () => {
      assert.equal((await browseDirectory('relative/dir')).status, 400);
      assert.equal((await browseDirectory(path.join(dir, 'missing'))).status, 404);
    });
  });

  describe('HTTP routes', () => {
    let cookie;

    before(async () => {
      const res = await request(app).post('/api/auth/login').send({ username: 'admin', password: 'admin' });
      cookie = res.headers['set-cookie'][0];
    });

    /** A fresh single-use CSRF token. */
    const csrf = async () => (await request(app).get('/api/auth/session').set('Cookie', cookie)).body.csrfToken;

    it('needs a CSRF token to change connections or run a query', async () => {
      const res = await request(app).post('/api/sql/connections').set('Cookie', cookie).send(PG_FIELDS);
      assert.equal(res.status, 403);
    });

    it('creates a connection, runs a query and deletes it again', async () => {
      const created = await request(app)
        .post('/api/sql/connections')
        .set('Cookie', cookie)
        .set('X-CSRF-Token', await csrf())
        .send({ name: 'App', type: 'sqlite', path: dbFile });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      const { id } = created.body.connection;

      const list = await request(app).get('/api/sql/connections').set('Cookie', cookie);
      assert.deepEqual(
        list.body.connections.map((c) => c.id),
        [id],
      );

      const queried = await request(app)
        .post(`/api/sql/connections/${id}/query`)
        .set('Cookie', cookie)
        .set('X-CSRF-Token', await csrf())
        .send({ sql: 'SELECT count(*) AS n FROM jobs' });
      assert.equal(queried.status, 200);
      assert.deepEqual(queried.body.result.rows, [[3]]);

      const schema = await request(app).get(`/api/sql/connections/${id}/schema`).set('Cookie', cookie);
      assert.equal(schema.body.result.schemas[0].tables[0].name, 'jobs');

      const deleted = await request(app)
        .delete(`/api/sql/connections/${id}`)
        .set('Cookie', cookie)
        .set('X-CSRF-Token', await csrf());
      assert.equal(deleted.status, 200);
    });

    it('refuses a connection id that is not a UUID', async () => {
      const res = await request(app).get('/api/sql/connections/abc/schema').set('Cookie', cookie);
      assert.equal(res.status, 400);
    });

    it('browses folders', async () => {
      const res = await request(app).get('/api/sql/browse').query({ dir }).set('Cookie', cookie);
      assert.equal(res.status, 200);
      assert.equal(res.body.entries.length, 2);
    });
  });

  // Runs only against a server named in HAWKEYE_TEST_POSTGRES, e.g.
  // postgres://user:password@localhost:5432/db; nothing in CI provides one.
  const pgUrl = process.env.HAWKEYE_TEST_POSTGRES;
  (pgUrl ? describe : describe.skip)('PostgreSQL', () => {
    /** A connection to the test server. */
    const pgConnection = async (readOnly) => {
      const url = new URL(pgUrl);
      const { connection } = await createConnection({
        name: 'PG',
        type: 'postgres',
        host: url.hostname,
        port: Number(url.port || 5432),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        database: url.pathname.slice(1) || 'postgres',
        readOnly,
      });
      return connection;
    };

    it('queries, asks before writes and reads the schema', async () => {
      const connection = await pgConnection(false);
      const select = await runQuery(
        connection.id,
        { sql: 'SELECT 1::int8 AS one, now() AS t, NULL AS nothing' },
        ACTOR,
      );
      assert.equal(select.result.status, 'ok');
      assert.deepEqual(
        select.result.columns.map((c) => c.type),
        ['int8', 'timestamptz', 'text'],
      );
      assert.equal(select.result.rows[0][0], '1');

      await runQuery(
        connection.id,
        { sql: 'CREATE TABLE IF NOT EXISTS hawkeye_test (id int)', confirmWrite: true },
        ACTOR,
      );
      const asked = await runQuery(connection.id, { sql: 'INSERT INTO hawkeye_test VALUES (1)' }, ACTOR);
      assert.deepEqual(asked.result, { status: 'confirm', command: 'INSERT' });
      const inserted = await runQuery(
        connection.id,
        { sql: 'INSERT INTO hawkeye_test VALUES (1), (2)', confirmWrite: true },
        ACTOR,
      );
      assert.equal(inserted.result.affected, 2);

      const { result } = await loadSchema(connection.id);
      assert.ok(result.schemas.some((s) => s.tables.some((t) => t.name === 'hawkeye_test')));
      assert.ok(result.databases.includes(result.database));
      await runQuery(connection.id, { sql: 'DROP TABLE hawkeye_test', confirmWrite: true }, ACTOR);
    });

    it('reads and queries another database of the same server', async () => {
      const connection = await pgConnection(true);
      const { result } = await loadSchema(connection.id);
      const other = result.databases.find((name) => name !== result.database) ?? result.database;
      const schema = await loadSchema(connection.id, undefined, other);
      assert.equal(schema.result.database, other);
      const query = await runQuery(connection.id, { sql: 'SELECT current_database() AS db', database: other }, ACTOR);
      assert.equal(query.result.rows[0][0], other);
      const tooLong = await runQuery(connection.id, { sql: 'select 1', database: 'x'.repeat(64) }, ACTOR);
      assert.equal(tooLong.status, 400);
    });
  });
});
