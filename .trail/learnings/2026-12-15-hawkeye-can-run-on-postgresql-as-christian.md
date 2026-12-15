---
title: "Hawkeye can run on PostgreSQL as well as SQLite, and its own assistant migrates all data both ways"
author: Christian
date: 2026-12-15
branch: master
cost: { minutes: 305, tokens: 1014918 }
id: l-7daf32e8
scope: repo
status: active
src: agent
touches:
  - docs/superpowers/specs/2026-12-15-postgres-design.md
  - lib/storage/db.js
  - lib/storage/migrate.js
  - lib/service/restoreService.js
  - lib/service/backupSettings.js
  - lib/transport/router.js
  - lib/service/hawkeyeEnv.js
  - docs/superpowers/plans/2026-12-15-postgres.md
  - ".superpowers/sdd/2026-12-15-postgres/progress.md"
  - ".superpowers/sdd/2026-12-15-postgres/fix-wave-a.md"
---

## Decided
- SQLite stays the default. PostgreSQL is optional, chosen at first start (a card on the Host page after the first sign-in) or through .env alone.
- Hawkeye creates the PostgreSQL database itself and runs every migration on it. Given a superuser login, it offers to create its own role with a generated password and stores only that role; the admin login is never stored.
- Everything is migrated, logs and metrics included, and the way back to SQLite uses the same assistant. The source is removed only after Hawkeye has started once on the target; on the way back only Hawkeye's tables are dropped, the PG database and role stay.
- The UI says "migrate"/"migration", never "move" (Chriz's wording).
- Storage becomes one async adapter over better-sqlite3 and pg, not Kysely: the SQL is nearly all in the shared subset, a builder would rewrite every query.
- Every launcher of runDeploy (UI starters, startDeployment, branch watcher, restore) claims the deploying flag with claimDeploying (one conditional UPDATE) before the launch. A read-then-write leaves a gap on both clients now that storage is async.
- Log text is stripped of U+0000 before it is stored and when it is copied: PostgreSQL TEXT refuses NUL, SQLite stores it, and one such line would stop a migration.
- The .env file is written through a temp file (0600) and a rename, because the migration switch writes DB and AUTH keys in one go.

## Tried and ruled out
- Admin creates the database by hand (least privilege): Chriz wants Hawkeye to create it, so the dedicated-role offer covers least privilege instead.
- A setup page before sign-in: whoever reaches the port first would configure it, and sign-in already reads the database.
- A terminal setup (npm run setup): second UI for the same checks; only worth it when the whole install is reworked.
- Translating migrations 001-015 to PostgreSQL: PG gets one baseline instead, 016+ run on both.

## Watch out
- restoreSettings writes every .env key back, SQLITE_DB_PATH included, so a restore from another server can point Hawkeye at a new empty database. DB keys must be filtered on backup and restore.
- The default backup folder is dirname(SQLITE_DB_PATH)/backups: dropping the SQLite path moves it unless backup.folder is pinned first. Delete only the .db/-wal/-shm files, never the folder.
- Name the env keys PG_*, not PGHOST/PGPASSWORD: pg reads libpq variables from the environment, so the SQL Explorer would default to Hawkeye's own credentials.
- Set pg types per pool, never pg.types.setTypeParser globally: the SQL Explorer relies on raw values.

In the code: spec docs/superpowers/specs/2026-12-15-postgres-design.md; lib/storage/db.js, lib/storage/migrate.js, lib/service/restoreService.js (restoreSettings), lib/service/backupSettings.js (defaultFolder), lib/transport/router.js (HIDDEN_ENV_KEYS), lib/service/hawkeyeEnv.js.
- Maintenance mode must drain writes already running (drainWrites in db.js) before the migration counts rows, or a long backfill transaction commits rows only into the source that is removed later.
- getDb() returns a new tracking view on every call, so never compare it by identity with an adapter; use isSharedAdapter.
- The write middleware lowercases the path: Express routes match case-insensitively, so /API/... would slip past a case-sensitive check.
- Tests need headroom in the unauthenticated rate limiter (UNAUTH_MAX_REQUESTS in test/setup.mjs); without it a full run trips [AUTH_BLOCKED] and an unrelated 401 test times out.

In the code: lib/storage/db.js (trackWrites, drainWrites, isSharedAdapter), lib/storage/sanitize.js (stripNul), lib/service/hawkeyeEnv.js (writeFileAtomic), lib/storage/deploymentStorage.js (claimDeploying), lib/transport/router.js (write middleware).
