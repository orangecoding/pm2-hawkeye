/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Migration runner.
 *
 * Discovers all `.js` files in `lib/storage/migrations/`, sorts them
 * lexicographically, and applies any that have not yet been recorded in the
 * `schema_migrations` table. Applied migrations are tracked by filename and
 * SHA-256 checksum; a checksum mismatch on an already-applied migration is
 * logged as a warning (the migration is skipped, not re-run).
 *
 * Files up to `LEGACY_LAST_MIGRATION` export a synchronous `up(handle)` for
 * better-sqlite3 and only run on SQLite. Later files export `async up(db)`
 * and run on both databases. A fresh PostgreSQL database gets the schema of
 * the legacy files from `migrations-pg/baseline.js` in one step and records
 * them as applied.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import logger from '../service/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const BASELINE_FILE = path.join(__dirname, 'migrations-pg', 'baseline.js');

/** Last migration that is a synchronous SQLite-only file. */
export const LEGACY_LAST_MIGRATION = '015.passkeys.js';

/** Checksum recorded for the legacy files a PostgreSQL baseline stands in for. */
const BASELINE_CHECKSUM = 'pg-baseline';

/** Raised when a migration fails; the message names the file. */
export class MigrationError extends Error {
  /**
   * @param {string} file - Migration file name.
   * @param {Error} cause - The original failure.
   */
  constructor(file, cause) {
    super(`Migration ${file} failed: ${cause.message}`, { cause });
    this.name = 'MigrationError';
    this.file = file;
  }
}

/**
 * SHA-256 of a file's source.
 *
 * @param {string} filePath
 * @returns {string} Hex digest.
 */
function checksumOf(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath, 'utf8'), 'utf8').digest('hex');
}

/**
 * Create the `schema_migrations` tracking table if it is missing.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} db
 * @returns {Promise<void>}
 */
async function ensureTrackingTable(db) {
  const intType = db.dialect === 'postgres' ? 'BIGINT' : 'INTEGER';
  await db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename   TEXT PRIMARY KEY,
      checksum   TEXT NOT NULL,
      applied_at ${intType} NOT NULL
    )
  `);
}

/**
 * Build the PostgreSQL schema of migrations 001 to 015 on an empty database
 * and record those files as applied.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} db
 * @param {string[]} legacyFiles - The legacy migration file names.
 * @returns {Promise<void>}
 * @throws {MigrationError} If the baseline fails.
 */
async function applyBaseline(db, legacyFiles) {
  logger.info('[MIGRATE] Building the PostgreSQL baseline');
  try {
    const { up } = await import(pathToFileURL(BASELINE_FILE).href);
    await db.transaction(async (tx) => {
      await up(tx);
      for (const file of legacyFiles) {
        await tx.run('INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES (?, ?, ?)', [
          file,
          BASELINE_CHECKSUM,
          Date.now(),
        ]);
      }
    });
  } catch (err) {
    logger.error(`[MIGRATE] Failed to build the PostgreSQL baseline: ${err.message}`);
    throw new MigrationError('migrations-pg/baseline.js', err);
  }
}

/**
 * Run all pending migrations against `db`.
 *
 * @param {import('./sqliteAdapter.js').DbAdapter} db
 * @param {{ sqliteHandle?: import('better-sqlite3').Database }} [options] -
 *   The raw handle behind a SQLite adapter, which the legacy files need.
 * @returns {Promise<void>}
 * @throws {MigrationError} If a migration fails.
 */
export async function runMigrations(db, { sqliteHandle } = {}) {
  await ensureTrackingTable(db);

  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.js'))
    .sort();
  const legacyFiles = files.filter((f) => f <= LEGACY_LAST_MIGRATION);

  if (db.dialect === 'postgres') {
    const recorded = await db.get('SELECT count(*) AS n FROM schema_migrations');
    if (Number(recorded.n) === 0) await applyBaseline(db, legacyFiles);
  }

  for (const file of files) {
    const legacy = file <= LEGACY_LAST_MIGRATION;
    if (legacy && db.dialect !== 'sqlite') continue;

    const filePath = path.join(MIGRATIONS_DIR, file);
    const checksum = checksumOf(filePath);
    const row = await db.get('SELECT filename, checksum FROM schema_migrations WHERE filename = ?', [file]);

    if (row) {
      if (row.checksum !== checksum) {
        logger.warn(`[MIGRATE] Checksum mismatch for already-applied migration: ${file}. Skipping.`);
      }
      continue;
    }

    logger.info(`[MIGRATE] Applying migration: ${file}`);
    try {
      const { up } = await import(pathToFileURL(filePath).href);
      await db.transaction(async (tx) => {
        if (legacy) up(sqliteHandle);
        else await up(tx);
        await tx.run('INSERT INTO schema_migrations (filename, checksum, applied_at) VALUES (?, ?, ?)', [
          file,
          checksum,
          Date.now(),
        ]);
      });
      logger.info(`[MIGRATE] Applied: ${file}`);
    } catch (err) {
      logger.error(`[MIGRATE] Failed to apply migration ${file}: ${err.message}`);
      throw new MigrationError(file, err);
    }
  }
}
