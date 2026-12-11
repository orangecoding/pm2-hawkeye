---
title: Hawkeye gives deleted space back after every purge and stores each log line once
author: Christian
date: 2026-11-15
branch: master
cost: { minutes: 7, tokens: 109281 }
id: l-6534ebd6
scope: repo
status: active
replaces: l-68007d78
src: agent
touches:
  - lib/storage/db.js
  - lib/service/metricsScheduler.js
  - lib/storage/migrations/009.log-entries-plain-text.js
  - lib/storage/migrations/010.retention-indexes.js
  - lib/service/logBackfill.js
  - lib/service/logBus.js
  - lib/storage/logStorage.js
  - lib/transport/mcpTools.js
  - src/services/logs.js
  - lib/service/alertingService.js
---

## Decided
- The database runs with incremental auto-vacuum and a 64 MB WAL size limit. Every hourly purge ends with an incremental vacuum and a TRUNCATE checkpoint. Before this, the database file and its WAL only ever grew (one install: 6.3 GiB database, 4.4 GiB WAL).
- An existing database is switched by one VACUUM at startup, after the migrations, so it compacts data that is already rewritten. If the VACUUM fails (disk full), Hawkeye logs a warning, starts anyway and tries again at the next start.
- The log column holds plain text, lines joined with \n. The old JSON { lines, raw } stored every line twice. A migration converts old rows. Rows that were plain text already, including JSON an app logged itself, stay untouched, because the migration only converts rows with both a text raw and an array lines.
- Lines carrying Hawkeye's own [ALERTING] tag never raise an alert. Otherwise a failing reporter feeds itself when Hawkeye monitors its own process, because throttling only starts after a successful send.

## Tried and ruled out
- VACUUM inside a migration. The migration runner wraps every migration in a transaction, and SQLite refuses VACUUM inside one.
- Keeping JSON and teaching readers both formats. That would mean two formats forever, so the data is migrated once instead.

## Watch out
- The first start after the update rewrites the whole log table and then the whole file. On a GB-sized database this takes minutes, the dashboard is not reachable during that time, and it needs free disk space of about the database size.
- PRAGMA auto_vacuum only takes effect on a database without tables, so it is set before journal_mode and the migrations.

In the code:
- lib/storage/db.js: initDb, enableIncrementalVacuum, compactDb, WAL_SIZE_LIMIT_BYTES
- lib/service/metricsScheduler.js purgeExpired calls compactDb
- lib/storage/migrations/009.log-entries-plain-text.js, 010.retention-indexes.js (log_entries_time, metrics_history_time)
- lib/service/alertingService.js ALERTING_LOG_TAG
