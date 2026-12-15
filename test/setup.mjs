/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Mocha setup file - runs before any spec files are loaded.
 *
 * Injects known test credentials so that integration tests can log in with
 * a predictable password without depending on the .env file's actual hash.
 * Because dotenv does not overwrite already-set environment variables, these
 * values take precedence over whatever is in .env.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb } from '../lib/storage/db.js';
import { createTestDatabase } from './helpers/pg.js';

// Point config at a throwaway .env so tests of the General settings routes
// read and rewrite a temp file, never the developer's real .env.
const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pm2-hawkeye-test-'));
process.env.HAWKEYE_ENV_FILE = path.join(tmpEnvDir, '.env');
fs.writeFileSync(process.env.HAWKEYE_ENV_FILE, '', 'utf8');

// Deploy runs started by tests (setup scripts that fail on purpose) work in a
// temp directory, never in the repository's apps/ folder.
process.env.DEPLOY_BASE_DIR = path.join(tmpEnvDir, 'apps');

const TEST_PASSWORD = 'admin';
const salt = crypto.randomBytes(16);
const hash = crypto.scryptSync(TEST_PASSWORD, salt, 64);

process.env.AUTH_USERNAME = 'admin';
process.env.AUTH_PASSWORD_SALT = salt.toString('hex');
process.env.AUTH_PASSWORD_HASH = hash.toString('hex');

// Raise the login rate limit so that the full test suite can run without
// triggering the sliding-window lockout.
process.env.LOGIN_MAX_REQUESTS = '1000';
// The same for the window of unauthenticated requests that requireAuth counts
// per client: a full run sends many 401 checks from one address.
process.env.UNAUTH_MAX_REQUESTS = '100000';

// Allow integration tests to assign isolated client IPs through
// X-Forwarded-For when exercising the IP-based login lockout.
process.env.TRUST_PROXY = '1';

// Skip the artificial minimum auth response delay so the suite runs fast
// (mirrors the CI workflow's AUTH_MIN_RESPONSE_MS=0).
process.env.AUTH_MIN_RESPONSE_MS = '0';

/** Drops the throwaway PostgreSQL database after the run, when there is one. */
let dropTestDatabase = null;

/** @type {import('../lib/service/databaseConfig.js').DbConfig} */
let suiteConfig;
if (process.env.TEST_DB_CLIENT === 'postgres') {
  // The whole suite runs on a fresh PostgreSQL database, dropped after the run.
  if (!process.env.TEST_PG_URL) {
    throw new Error(
      'TEST_DB_CLIENT=postgres needs TEST_PG_URL, e.g. postgres://postgres:postgres@localhost:5432/postgres',
    );
  }
  const { settings, drop } = await createTestDatabase();
  dropTestDatabase = drop;
  suiteConfig = {
    client: 'postgres',
    previousClient: null,
    sqlitePath: path.join(tmpEnvDir, 'none.db'),
    pg: settings,
  };
} else {
  // An in-memory SQLite database for the test suite.
  suiteConfig = { client: 'sqlite', previousClient: null, sqlitePath: ':memory:', pg: null };
}

// Open it the way the server does, so the startup status is 'ready' and the
// status gate lets the requests of the suite through. Imported here, after
// HAWKEYE_ENV_FILE is set: it loads config.js, which reads .env once.
const { openDatabase } = await import('../lib/service/databaseStartup.js');
if (!(await openDatabase({ readConfig: () => suiteConfig }))) {
  throw new Error('The test database did not open, see the log above.');
}

/**
 * Root hooks: close the shared pool, then drop the throwaway PostgreSQL
 * database (a pool still connected would block the drop).
 */
export const mochaHooks = {
  /**
   * Close the shared database and drop the test database.
   *
   * @returns {Promise<void>}
   */
  async afterAll() {
    try {
      await closeDb();
    } finally {
      if (dropTestDatabase) await dropTestDatabase();
    }
  },
};
