# Hawkeye on SQLite or PostgreSQL, with a migration assistant

Status: approved 2026-12-15.

UI design: canvas "Hawkeye database migration assistant"
(https://claude.ai/artifact/4fkt5KoF5dNaAanUUFHJWv): Database page,
steps Target, Check, Overview, Copy, Done, the way back, the first-run card.

## Why

Chriz is moving all his services to PostgreSQL and wants Hawkeye's data there
as well, all of it, history included. SQLite stays the default because a
fresh install needs nothing for it. The move must work in both directions
through one assistant in the UI, and an install can pick PostgreSQL from the
start.

## Goals

- Hawkeye runs on SQLite (default) or PostgreSQL. `DB_CLIENT` in `.env`
  says which.
- A new Settings page **Database** shows the database in use and opens the
  migration assistant: "Migrate to PostgreSQL", or back with "Migrate to
  SQLite". The UI says "migrate" and "migration" throughout, never "move".
- Hawkeye creates the PostgreSQL database itself (and a dedicated role when
  the login may) and runs every migration on it.
- Everything moves: every table, every row, logs and metrics included. Row
  counts are compared before the switch.
- The source is removed only after Hawkeye has started on the target once:
  the SQLite file with its side files and `SQLITE_DB_PATH`, or Hawkeye's
  tables in PostgreSQL and the `PG_*` keys.
- A fresh install asks once, after the first sign-in, where the data should
  live (first-run card).
- An install can be pointed at PostgreSQL through `.env` alone.
- Backups restore into either database.

## Non-goals

- Switching the database without a restart.
- PostgreSQL to PostgreSQL or SQLite to SQLite moves. A new PostgreSQL host
  is reached through SQLite and back.
- A PostgreSQL schema other than `public` of Hawkeye's own database.
- Several Hawkeye servers on one database.
- MCP tools for the database or the move.
- Secure erasure of the SQLite file (plain unlink, the UI says so).
- A setup page before the first sign-in, and a terminal setup
  (`npm run setup`). The terminal setup is worth it once the whole install is
  reworked.
- Dropping the PostgreSQL database or role on the way back. Hawkeye drops
  only its own tables; the empty database and the role stay.

## Anti-goals (a failure even if it works)

- Data lost: a source removed before the target started, or Hawkeye left on
  a half-filled target.
- A PostgreSQL password in the UI, in a backup, in a log line, or picked up
  by the SQL Explorer.
- Hawkeye keeping an admin login after it created a dedicated role for
  itself.
- A restore that switches the database or moves the SQLite path.
- The two databases behaving differently in a way the UI shows: sort order,
  case, numbers arriving as strings.
- Hawkeye starting on an empty PostgreSQL while its data still sits in an
  SQLite file, so that everything looks lost.

## Decided with Chriz

- Everything moves, history included (2026-12-15).
- Hawkeye creates the database and runs all migrations, the first one
  included. The admin may enter a superuser login for that (overrides the
  earlier proposal to have the admin create the database by hand).
- Both directions, through one assistant.
- Choice at install: first-run card in the browser (A) plus `.env` alone
  (C). Ruled out: terminal setup (B, see Non-goals) and a setup page before
  sign-in (whoever reaches the port first would configure it, and the
  sign-in itself already reads the database).
- The source is deleted, with a warning in the assistant. Refinement
  proposed and not objected to: only after the first successful start on the
  target.

## Current state

- `lib/storage/db.js`: better-sqlite3 singleton with a synchronous API, WAL,
  incremental auto-vacuum, `compactDb()` after the hourly purge.
- 9 storage modules with 83 `getDb()` call sites, imported by about 20 files
  (`router.js`, `ws.js`, `mcpTools.js`, services). Synchronous transactions
  in `alertingSettingsStorage.setSettings`, `monitoringStorage`,
  `metricsStorage.insertCustomMetrics`, `processOperations.changeAlertPrefs`,
  `logBackfill.groupAndInsert`.
- 15 migrations in SQLite dialect (`AUTOINCREMENT`, `json_extract` in 009),
  run by `migrate.js`: synchronous `up(db)` in a transaction, tracked by
  filename and checksum in `schema_migrations`.
- Tables: `monitored_processes`, `metrics_history`, `log_entries`,
  `custom_metrics_history`, `host_metrics_history`, `alerting_settings`,
  `deployments`, `deployment_history`, `sql_connections`, `passkeys`,
  `schema_migrations`. History tables reference `monitored_processes` or
  `deployments` with `ON DELETE CASCADE`.
- Types: times in ms as INTEGER, booleans as 0/1, JSON as TEXT, metrics as
  REAL, `passkeys.public_key` as BLOB.
- `sqlConnectionStorage` sorts with `COLLATE NOCASE`, which PostgreSQL lacks.
- Backups are logical JSON, no database file. `stageSettings` writes every
  `.env` key and `restoreSettings` writes every one back, `SQLITE_DB_PATH`
  included (a latent bug today: a restore from another server can move the
  database path).
- The default backup folder is `dirname(SQLITE_DB_PATH)/backups`
  (`backupSettings.js`).
- The General page shows every `.env` key but `AUTH_PASSWORD_SALT` and
  `AUTH_PASSWORD_HASH` (`HIDDEN_ENV_KEYS` in `router.js`).
- `writeHawkeyeEnv` writes with the default umask (0644 on Chriz's machine).
- `pg` 8 is already a dependency (SQL Explorer). `sqlPostgres.js` sets
  `types` per query, not globally.
- `GET /api/auth/session` returns `sqliteDbPath`; the SQL Explorer's SQLite
  picker lists Hawkeye's own file (`sqlExplorer.js`).

## Approaches

### Storage layer (Claude's call)

1. **Own thin async adapter over both drivers (chosen).** `get`, `all`,
   `run`, `iterate`, `transaction`; queries keep `?` placeholders, which the
   PostgreSQL side turns into `$1..$n`. Hawkeye's SQL is almost entirely in
   the subset both dialects share (`ON CONFLICT ... excluded`, `RETURNING`,
   `LIMIT`). The few differences get a `db.dialect` branch.
2. Kysely, a maintained query builder for both: every one of the 83 queries
   rewritten into builder calls plus a new dependency, far more churn than the
   few dialect differences need.
3. SQLite stays synchronous, PostgreSQL gets a second code path: two
   implementations of every query. Ruled out.

Either way every storage function and its callers become async, on SQLite
too. That is the bulk of the work.

### Migrations (Claude's call)

- 001 to 015 stay untouched (their checksums are recorded) and run only on
  SQLite, synchronously, as today.
- PostgreSQL gets one baseline that creates the schema as of 015 and records
  001 to 015 as applied.
- From 016 on every migration is async, written against the adapter, and
  runs on both. Where the DDL differs (identity columns, BYTEA, SQLite's
  limited ALTER TABLE) the migration branches on `db.dialect` and carries
  both variants; the adapter translates placeholders only, never DDL.
- Ruled out: translating 001 to 015 for PostgreSQL. 009 converts JSON log
  rows that cannot exist in a fresh PostgreSQL database.

## Design

### Configuration

| Key              | Meaning                                                    |
|------------------|------------------------------------------------------------|
| `DB_CLIENT`      | `sqlite` (default) or `postgres`                           |
| `SQLITE_DB_PATH` | as today, used with `sqlite`                               |
| `PG_HOST`        | host name, IP, or socket directory                         |
| `PG_PORT`        | default 5432                                               |
| `PG_DATABASE`    | database name                                              |
| `PG_USER`        | login                                                      |
| `PG_PASSWORD`    | password, may be empty for socket peer auth                |
| `PG_SSLMODE`     | `disable`, `require`, `verify-full`                        |
| `PG_SSL_CA`      | path of a CA file for `verify-full`, optional              |

The names deliberately differ from libpq's `PGHOST`, `PGPASSWORD`: `pg` reads
those from the environment, and the SQL Explorer's connections would then
default to Hawkeye's own credentials.

- `.env` is written with mode 0600, and an existing file is set to 0600 on
  every write.
- `PG_PASSWORD` joins `HIDDEN_ENV_KEYS`.
- The database keys are shown read only on the General page (the password as
  "set") and are changed only by the assistant. `POST /api/settings/general`
  ignores them, since the page sends every key on save.
- Backups never contain them and restores never write them: filtered in
  `stageSettings` and in `restoreSettings`, so older backups that hold
  `SQLITE_DB_PATH` are covered too.

### Storage adapter

`lib/storage/db.js` keeps `initDb` and `getDb`; `getDb()` returns the
adapter:

- `dialect`: `'sqlite'` or `'postgres'`.
- `get(sql, params)`, `all(sql, params)`, `run(sql, params)` returning
  `{ changes, rows }` (rows from `RETURNING`).
- `iterate(sql, params, batchSize)`: async generator for the copy.
- `transaction(async (tx) => ...)`: commit on return, rollback on throw. No
  awaits on anything but `tx` inside one (no network, no PM2).
- SQLite: better-sqlite3 behind promises. Transactions run `BEGIN` and
  `COMMIT` on the one connection and hold an async lock, so no other call
  slips into an open transaction.
- PostgreSQL: a `pg.Pool` with `types` set on the pool (int8 as Number;
  Hawkeye's ints are ms timestamps and row ids, far below 2^53), never the
  global `setTypeParser`, which would change the SQL Explorer's results.
  Transactions take one client from the pool.
- Inserts that need the new id use `RETURNING id`.
- Booleans stay 0/1 integers and JSON stays TEXT, so rows look the same on
  both.
- The SQL connection list (`COLLATE NOCASE` today) is sorted in JS with
  `localeCompare(…, { sensitivity: 'base' })`, so both databases give the
  same order; PostgreSQL's collation follows the server locale. (Claude's
  call.)
- Log and metric inserts go through one serial queue each, so ids follow
  arrival order on the PostgreSQL pool too.
- `compactDb()` runs on SQLite only. PostgreSQL's autovacuum covers it.

Type mapping for the PostgreSQL baseline: INTEGER to BIGINT,
`INTEGER PRIMARY KEY AUTOINCREMENT` to `BIGINT GENERATED BY DEFAULT AS
IDENTITY`, REAL to DOUBLE PRECISION, TEXT to TEXT, BLOB to BYTEA. Indexes and
foreign keys stay the same.

### Startup

The HTTP server always starts. Until the database is ready it answers every
page and API request with one plain status page (503 for the API): "Hawkeye
is waiting for its database" or "Hawkeye cannot start, see its log". It shows
no host, no user, no error text, needs no sign-in and offers no action; the
details go to the log. Recovery from a database that stays away is a hand
edit of `.env` (documented in the README), never a page without sign-in.
(Claude's call, from the builder check.)

1. `DB_CLIENT=postgres`: connect. While the server is unreachable, retry
   every 10 s and log the reason each time.
2. The database is missing: create it when the login has CREATEDB (or is
   superuser), otherwise stay on the status page and log the missing right.
3. Run the migrations.
4. Finish a pending move (below). This runs before any other startup write
   (`resetAllDeployingFlags`, `backfillDeployHistory`, log backfill).
5. Stay on the status page, with a log message that explains the
   assistant, when `DB_CLIENT=postgres` points at a database without
   Hawkeye's tables while the SQLite file at `SQLITE_DB_PATH` (or its default)
   holds data and no move is pending.

### The Database page

**At rest.** A card for the database in use. SQLite: path, size. PostgreSQL:
host:port/database, user, TLS mode, server version, size. Below it the last
move (when, direction, rows, what was removed, or the error), and one button:
"Migrate to PostgreSQL" or "Migrate to SQLite". The assistant replaces the page
content while it runs, like the restore views of the Backup page.

**Step 1, Target.**

- PostgreSQL: host, port, database (default `hawkeye`), user, password, TLS
  (`disable`, `require`, `verify-full` plus CA path). "Paste a URL" fills the
  fields, using the URL helpers of `src/services/sql.js`. TLS defaults to
  `disable` for a local host or socket, else `require`.
- SQLite: file path, default `<project>/data/pm2-hawkeye.db`.

**Step 2, Check.** `POST /api/database/check` answers a checklist; each item
is ok, warning, or error:

- reachable, login accepted
- TLS in use; a warning when the host is not local and TLS is off
- server version 14 or newer
- database: exists and empty (ok), exists with tables (error, names a few),
  missing and the login may create it (ok), missing and it may not (error)
- login is superuser or has CREATEROLE: offer "Create a dedicated user"
  (checked, name `hawkeye`, editable). Hawkeye then creates that role with a
  generated password (32 random bytes, base64url) and the database owned by
  it, and stores only that role. Left unchecked, a superuser login is a
  warning.
- SQLite target: folder writable, file missing or empty, free disk at least
  the source size

"Continue" stays disabled while an error is left. Warnings need no action.

**Step 3, Overview.** Rows per table and size, a rough duration, and what
happens, in plain words:

- writes pause during the copy; log lines arriving meanwhile stay in PM2's
  log files but not in Hawkeye
- Hawkeye restarts by itself (under PM2), or the page shows the command to
  restart it
- after the first successful start on the target these are deleted: the
  exact file paths, or the table list in the source database; the `.env`
  keys that go
- the way back is this assistant in the other direction

Then the identity check (`IdentityCheck`, `requireConfirmation` on the
route) and "Start migration" through `ConfirmButton`.

**Step 4, Copy.** Progress per table over the WS (`db_migration_progress`),
then "Comparing row counts", then "Restarting". "Cancel" works until the
counts are compared: it drops what this run created on the target (tables,
and database plus role when it made them) and resumes writes.

**Step 5, Done.** The client's WebSocket reconnects after the restart and the
page shows "Hawkeye runs on PostgreSQL" with what was removed. If the target
failed to start, it shows that Hawkeye is back on the source, with the error.

### The move on the server

`POST /api/database/migrate`:

1. 409 while a deploy runs, the backup lock is held, or a move runs.
2. Hold the backup lock for the whole run and switch the adapter to
   maintenance until the process exits: reads go on against the source; a
   write from a route (a settings save, a deploy, a backup) is refused at
   once with 503 "Database migration in progress", which the UI shows like any
   error; background writes (metric and host samples, log lines, watcher
   state) are skipped and counted, one log line at the end. Nothing is held
   in a queue, so nothing is lost silently. (Claude's call.)
3. Create role and database when chosen. The admin login lives only in the
   memory of this run; never written, never logged.
4. Connect as the login that will be stored, run all migrations on the
   target.
5. Copy table by table, parents first, in batches through `iterate`, keeping
   ids. On PostgreSQL set every identity to `max(id)` afterwards.
6. Compare `count(*)` per table.
7. Before leaving SQLite with no `backup.folder` set, store the resolved
   default folder in `backup.folder` on the target, so backups stay where they
   are.
8. Write the row counts per table to `<dir of .env>/.db-migration.json`
   (mode 0600). Write `.env`: the target keys, `DB_CLIENT=<target>`,
   `DB_PREVIOUS_CLIENT=<source>`. The source keys stay for now. The two
   directions use separate keys, so they never collide.
9. Answer, send the last progress event, exit with 0 when running under PM2
   (`pm_id` in the environment). Without PM2 Hawkeye stays up in maintenance
   on the source, and the page says "Restart Hawkeye to finish the migration";
   the switch happens at that restart. (Claude's call.)

At the next start, with `DB_PREVIOUS_CLIENT` set, before any other startup
write:

- Target fine (connected within 60 s, migrated, every count equal to
  `.db-migration.json`):
  remove the source. SQLite: unlink the `.db`, `-wal`, `-shm` files, never the
  folder (the backups may live in it), and drop `SQLITE_DB_PATH`. PostgreSQL:
  drop Hawkeye's tables and `schema_migrations` in the source database, drop
  the `PG_*` keys. Then drop `DB_PREVIOUS_CLIENT` and `.db-migration.json` and
  record the move under `database.lastMigration` on the target.
- Target fails (not reachable within 60 s, a migration fails, a count
  differs): in the same process, set `DB_CLIENT` back, drop the target keys
  and `.db-migration.json`, start on the source and record the error there. The
  check runs early in startup, so a PM2 restart loop reaches it on every
  try. The target keeps a stale copy; the page says so. (Claude's call.)
- Removing the source fails (PostgreSQL down, say): run on the target, the
  page shows "Old data could not be removed" with "Try again".

### First-run card

- Shown at the top of the Host page while `database.choiceMade` is unset and
  Hawkeye runs on SQLite.
- Migration 016 sets `database.choiceMade` on installs that already have a
  deployment or a monitored process, so only fresh installs see the card.
- Text: Hawkeye keeps its data in SQLite at `<path>`. Buttons "Keep SQLite"
  (sets the key) and "Use PostgreSQL" (opens Settings, Database, step 1). The
  move is the same run as above, with few rows.
- `database.*` keys live in `alerting_settings`, are left out of backups like
  `backup.*`, and `GET /api/alerting/settings` already filters to the known
  keys.

### `.env` alone

`DB_CLIENT=postgres` plus `PG_*`: Hawkeye creates the database when missing
and allowed, and runs the migrations. No role is created this way. Startup
rule 5 keeps it from starting empty next to an SQLite file with data. README
and `.env.example` document the keys.

### Security

- Passwords travel only in POST bodies, never in URLs, never in logs, never
  in an answer (`passwordSet: true` instead).
- `check` needs sign-in and CSRF. `migrate` also needs a recent confirmation.
- pg errors are shown to the signed-in admin; they never echo the password.
- No MCP tool reaches any of this.
- `GET /api/auth/session` returns `database: { client, path | host, database }`
  instead of `sqliteDbPath`. The SQL Explorer picker lists Hawkeye's file only
  on SQLite.
- The page warns that the database now holds Hawkeye's secrets in plain text
  (MCP key, backup password, SQL Explorer passwords, webhook tokens) and that
  everyone with access to that database or its dumps can read them.

### Availability on PostgreSQL

- Start: the status page while retrying (Startup).
- Running: the pool reconnects. A route whose query fails answers 503
  "Database not reachable"; schedulers log and skip their tick; the log bus
  drops lines with one warning per minute.
- Sign-in reads the password switch and the passkeys from the database. When
  that read fails, sign-in answers 503 and names `AUTH_FORCE_PASSWORD_LOGIN=1`
  as the way in; with it, the password check needs no database. Sessions live
  in memory and stay valid.

### Backups

Already logical. Added: the key filter above, `database.*` left out, and
tests that a backup made on SQLite restores on PostgreSQL and the other way
round.

### Tests

- Storage tests run against SQLite in memory as today, and against
  PostgreSQL when `TEST_PG_URL` is set. CI gets a `postgres:16` service and
  runs the suite once per `DB_CLIENT`.
- Move: SQLite to PostgreSQL to SQLite, every table equal (BLOB, REAL, large
  ints included); cancel; target failing at start falls back; source removed
  only after a good start; restore leaves the database keys alone; startup
  rule 5.

### Docs

README (database section, `.env` keys, the assistant), `.env.example`,
CLAUDE.md architecture notes.

## Left to the builder

- Batch size, pool size, retry intervals, the duration estimate.
- `iterate` through `pg-cursor` or keyset paging by id.
- UI wording, in English like the rest of the UI.
- The order of the refactor (adapter first, then module by module, tests
  green on SQLite after each).
