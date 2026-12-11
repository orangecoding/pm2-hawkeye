---
title: "Hawkeye's SQLite file and its WAL only ever grow, and every log line is stored twice"
author: Christian
date: 2026-11-15
branch: master
cost: { minutes: 3, tokens: 114168 }
id: l-68007d78
scope: repo
status: active
src: agent
touches:
  - lib/storage/db.js
  - lib/service/metricsScheduler.js
  - lib/storage/logStorage.js
  - lib/service/logBackfill.js
  - lib/service/alertingService.js
---

## Decided
Nothing changed yet. This is the diagnosis of a 6.3 GiB database with a 4.4 GiB WAL file, written down so the next session starts from it.

- The WAL never shrinks. WAL mode is on, but no journal_size_limit is set and no TRUNCATE checkpoint ever runs, so the -wal file stays at the largest size it ever reached. A huge WAL means one big write once happened without a checkpoint: a backfill when monitoring is turned on, the cascade delete when a big process is unmonitored, the first purge after long downtime, or another program (a DB browser) keeping a read open.
- The database file never shrinks. The retention purge only runs DELETE. There is no VACUUM and no auto_vacuum, so the file size is the highest the data ever reached, and part of it can be free pages.
- Every log entry is stored twice. The log column is JSON { lines, raw } and raw is just lines joined with newlines, so each line costs a bit more than twice its size.
- The hourly purge scans the whole table. There is no index on log_entries.logged_at or metrics_history.sampled_at alone.

## Tried and ruled out
- A self-feeding alert loop on the live server. Its stored warn and error lines contain only 2 "[ALERTING] Reporter" warnings, so that is not where the size came from there.

## Watch out
- The loop is still possible by design. When a reporter fails, a WARN line is logged. If Hawkeye monitors itself with alerts on and warn is in the alert threshold, that line triggers another dispatch. Throttling only starts after a successful send, so a dead reporter (for example alerta running under the same PM2) keeps the loop going.
- To reclaim space: stop Hawkeye, back up the file, then run PRAGMA wal_checkpoint(TRUNCATE) and VACUUM. VACUUM needs about as much free disk as the database.

In the code:
- lib/storage/db.js initDb: pragma journal_mode = WAL, no journal_size_limit
- lib/service/metricsScheduler.js: hourly purgeOldMetrics, purgeOldLogs, purgeOldHostMetrics
- lib/storage/logStorage.js purgeOldLogs: DELETE FROM log_entries WHERE logged_at < ?, LOGS_RETENTION_MS default 14 days
- lib/service/logBackfill.js groupLogLines: log = JSON.stringify({ lines: lineTexts, raw })
- lib/service/alertingService.js dispatchAll logs a warn on failure; evaluateAndDispatch sets lastAlertAt only when delivered
- Diagnose: PRAGMA page_count; PRAGMA freelist_count; and SUM(LENGTH(log)) per monitored process
