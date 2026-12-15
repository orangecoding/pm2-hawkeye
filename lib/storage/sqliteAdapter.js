/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * SQLite implementation of the `DbAdapter` interface.
 *
 * better-sqlite3 runs every statement synchronously on one connection. The
 * adapter wraps the results in promises so storage code can be written once
 * for SQLite and PostgreSQL. Queries use `?` placeholders.
 *
 * @typedef {{ changes: number, rows: object[] }} RunResult
 *
 * @typedef {object} DbAdapter
 * @property {'sqlite'|'postgres'} dialect
 * @property {(sql: string, params?: any[]) => Promise<object|undefined>} get - First row or undefined.
 * @property {(sql: string, params?: any[]) => Promise<object[]>} all - Every row.
 * @property {(sql: string, params?: any[]) => Promise<RunResult>} run - Changed rows and RETURNING rows.
 * @property {(sql: string) => Promise<void>} exec - Several statements, DDL.
 * @property {<T>(fn: (tx: DbAdapter) => Promise<T>) => Promise<T>} transaction
 * @property {() => Promise<void>} close
 */

/**
 * Wrap an open better-sqlite3 handle in the `DbAdapter` interface.
 *
 * A promise chain serialises `transaction` against every other call: there
 * is one connection, so a statement from outside must not run between the
 * BEGIN and the COMMIT of a transaction. The `tx` handed to the transaction
 * callback bypasses that lock. A failed transaction rejects with the error of
 * its callback or of the COMMIT, never with one of the ROLLBACK after it.
 *
 * @param {import('better-sqlite3').Database} handle
 * @returns {DbAdapter}
 */
export function createSqliteAdapter(handle) {
  /** Resolves when the running or queued transactions are done, never rejects. */
  let tail = Promise.resolve();

  /**
   * Build the query methods on top of the handle.
   *
   * @param {() => Promise<void>} gate - Resolves when a statement may run.
   * @param {() => Promise<*>} transaction - Implementation of `transaction`.
   * @returns {DbAdapter}
   */
  function build(gate, transaction) {
    return {
      dialect: 'sqlite',
      async get(sql, params = []) {
        await gate();
        return handle.prepare(sql).get(...params);
      },
      async all(sql, params = []) {
        await gate();
        return handle.prepare(sql).all(...params);
      },
      async run(sql, params = []) {
        await gate();
        const stmt = handle.prepare(sql);
        if (stmt.reader) {
          const rows = stmt.all(...params);
          return { changes: rows.length, rows };
        }
        return { changes: stmt.run(...params).changes, rows: [] };
      },
      async exec(sql) {
        await gate();
        handle.exec(sql);
      },
      transaction,
      async close() {
        await gate();
        handle.close();
      },
    };
  }

  /** The handle passed to a transaction callback: no lock, no nesting. */
  const tx = build(
    async () => {},
    async () => {
      throw new Error('Nested transactions are not supported');
    },
  );

  return build(
    () => tail,
    (fn) => {
      const result = tail.then(async () => {
        handle.exec('BEGIN IMMEDIATE');
        try {
          const value = await fn(tx);
          handle.exec('COMMIT');
          return value;
        } catch (err) {
          // A failed COMMIT may have ended the transaction already; the
          // error of fn or of the COMMIT is the one worth keeping.
          try {
            if (handle.inTransaction) handle.exec('ROLLBACK');
          } catch {
            // Nothing left to roll back.
          }
          throw err;
        }
      });
      tail = result.then(
        () => {},
        () => {},
      );
      return result;
    },
  );
}
