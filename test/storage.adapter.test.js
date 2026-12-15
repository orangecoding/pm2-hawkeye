/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { describe, it, beforeEach, afterEach } from 'mocha';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createSqliteAdapter } from '../lib/storage/sqliteAdapter.js';

describe('sqlite adapter', () => {
  let handle;
  let db;

  beforeEach(() => {
    handle = new Database(':memory:');
    handle.exec('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT)');
    db = createSqliteAdapter(handle);
  });

  afterEach(async () => {
    await db.close();
  });

  it('reports its dialect', () => {
    assert.equal(db.dialect, 'sqlite');
  });

  it('get returns undefined when no row matches', async () => {
    assert.equal(await db.get('SELECT * FROM t WHERE id = ?', [99]), undefined);
  });

  it('get and all return rows', async () => {
    await db.exec("INSERT INTO t (name) VALUES ('a'); INSERT INTO t (name) VALUES ('b');");
    assert.deepEqual(await db.get('SELECT name FROM t WHERE id = ?', [2]), { name: 'b' });
    assert.deepEqual(await db.all('SELECT name FROM t ORDER BY id'), [{ name: 'a' }, { name: 'b' }]);
  });

  it('run returns changes and RETURNING rows', async () => {
    const result = await db.run('INSERT INTO t (name) VALUES (?) RETURNING id', ['a']);
    assert.equal(result.changes, 1);
    assert.deepEqual(result.rows, [{ id: 1 }]);
  });

  it('run without RETURNING returns no rows', async () => {
    const result = await db.run('INSERT INTO t (name) VALUES (?)', ['a']);
    assert.equal(result.changes, 1);
    assert.deepEqual(result.rows, []);
  });

  it('transaction commits and returns the result of fn', async () => {
    const value = await db.transaction(async (tx) => {
      await tx.run('INSERT INTO t (name) VALUES (?)', ['x']);
      return 42;
    });
    assert.equal(value, 42);
    assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 1);
  });

  it('transaction rolls back when fn throws', async () => {
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.run('INSERT INTO t (name) VALUES (?)', ['x']);
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 0);
  });

  it('a call outside a running transaction waits for its commit', async () => {
    const tx = db.transaction(async (t) => {
      await t.run('INSERT INTO t (name) VALUES (?)', ['1']);
      await new Promise((r) => setTimeout(r, 20));
      await t.run('INSERT INTO t (name) VALUES (?)', ['2']);
    });
    const seen = await db.all('SELECT name FROM t');
    await tx;
    assert.equal(seen.length, 2);
  });

  it('refuses a nested transaction', async () => {
    await assert.rejects(
      db.transaction((tx) => tx.transaction(async () => {})),
      /Nested transactions are not supported/,
    );
  });

  it('keeps working after a failed transaction', async () => {
    await assert.rejects(
      db.transaction(async () => {
        throw new Error('boom');
      }),
    );
    await db.run('INSERT INTO t (name) VALUES (?)', ['ok']);
    assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 1);
  });

  it('keeps the error of a failed COMMIT', async () => {
    handle.pragma('foreign_keys = ON');
    handle.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER, parent_id INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED);
    `);
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.run('INSERT INTO child (id, parent_id) VALUES (?, ?)', [1, 99]);
      }),
      /FOREIGN KEY constraint failed/,
    );
    assert.equal((await db.get('SELECT count(*) AS n FROM child')).n, 0);
  });

  it('keeps the error of a failed COMMIT when the ROLLBACK fails too', async () => {
    await assert.rejects(
      db.transaction(async (tx) => {
        // Ends the transaction early, so COMMIT and ROLLBACK both find none.
        await tx.exec('COMMIT');
      }),
      /cannot commit/,
    );
    await db.run('INSERT INTO t (name) VALUES (?)', ['ok']);
    assert.equal((await db.get('SELECT count(*) AS n FROM t')).n, 1);
  });
});
