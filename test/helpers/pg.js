/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import crypto from 'node:crypto';
import pg from 'pg';

/** Superuser URL of a throwaway PostgreSQL server, or undefined to skip the PostgreSQL tests. */
export const TEST_PG_URL = process.env.TEST_PG_URL;

/**
 * Connection settings of the superuser in `TEST_PG_URL`.
 *
 * @returns {import('../../lib/storage/postgresAdapter.js').PgSettings}
 */
export function adminSettings() {
  const url = new URL(TEST_PG_URL);
  return {
    host: url.hostname,
    port: Number(url.port) || 5432,
    database: decodeURIComponent(url.pathname.slice(1)) || 'postgres',
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    sslMode: 'disable',
    caFile: null,
  };
}

/**
 * Create an empty database `hawkeye_test_<8 hex>` on the test server.
 *
 * @returns {Promise<{ settings: import('../../lib/storage/postgresAdapter.js').PgSettings, drop: () => Promise<void> }>}
 */
export async function createTestDatabase() {
  const admin = adminSettings();
  const name = `hawkeye_test_${crypto.randomBytes(4).toString('hex')}`;

  /**
   * Run one statement on the admin database.
   *
   * @param {string} sql
   * @returns {Promise<void>}
   */
  async function adminRun(sql) {
    const client = new pg.Client({ ...admin, ssl: false });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  }

  await adminRun(`CREATE DATABASE ${name}`);
  return {
    settings: { ...admin, database: name },
    drop: () => adminRun(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`),
  };
}
