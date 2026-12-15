# CLAUDE.md - pm2-hawkeye

## Project Overview

pm2-hawkeye is a modern, real-time web dashboard for PM2 processes. It provides live process monitoring (CPU, memory, uptime, restart count), real-time log streaming (stdout + stderr merged and sorted chronologically), one-click process restart with confirmation, and support for triggering PM2 custom actions (`axm_actions`). All real-time data (process list, live stats, log lines, deploy progress, the system process table) flows over one WebSocket, no SSE; stored history (metrics, host metrics, deployments) is refreshed over HTTP on a timer.

The app must run on the same server as the PM2 daemon. It communicates with PM2 via its local API. Remote connections are not supported.

---

## Tech Stack

| Layer      | Technology                                     |
|------------|------------------------------------------------|
| Runtime    | Node.js                                        |
| Frontend   | React 19, bundled with esbuild                 |
| Transport  | WebSockets (ws library)                        |
| Auth       | scrypt password hashing, CSRF tokens, sessions |
| Testing    | Mocha                                          |
| Linting    | ESLint                                         |
| Formatting | Prettier                                       |
| Package mgr| Yarn                                           |

---

## Common Commands

```bash
# Install dependencies
yarn install

# Build frontend and start the server
npm start

# Build frontend assets only
npm run build

# Start backend with Node.js debugger (dev mode)
node --inspect lib/transport/server.js

# Start esbuild dev server (HMR, port 3042, proxies to backend on 3030)
npm run dev

# Run test suite
npm test

# Lint
npm run lint

# Format (write)
npm run format

# Format (check only)
npm run format:check
```

---

## Development Setup

The dev environment uses a two-process setup:

1. **Backend** runs on port `3030` via `node --inspect lib/transport/server.js`.
2. **Frontend dev server** runs on port `3042` via `npm run dev`.

The esbuild dev server (`esbuild.dev.mjs`) instantly rebuilds JSX/JS bundles on every change, serves source maps, and proxies `/api/*`, `/ws/*`, and HTML routes through to the backend on port 3030.

During development, always open `http://localhost:3042`.

---

## Configuration (`.env`)

Copy `.env.example` to `.env` and populate all values before starting the server.

| Variable                | Default       | Description                                     |
|-------------------------|---------------|-------------------------------------------------|
| `HOST`                  | `0.0.0.0`     | Bind address                                    |
| `PORT`                  | `3030`        | HTTP and WebSocket port                         |
| `AUTH_USERNAME`         | `admin`       | Login username (case-insensitive)               |
| `AUTH_PASSWORD_SALT`    | -             | Hex-encoded salt                                |
| `AUTH_PASSWORD_HASH`    | -             | Hex-encoded scrypt hash (64 bytes)              |
| `AUTH_FORCE_PASSWORD_LOGIN` | -         | `1` keeps the password sign-in on (emergency)   |
| `SESSION_TTL_MS`        | `28800000`    | Session lifetime in ms (default: 8 h)           |
| `COOKIE_SECURE`         | `auto`        | `auto` / `always` / `never`                     |
| `TRUST_PROXY`           | `0`           | Set to `1` when running behind a reverse proxy  |
| `MAX_LOG_BYTES_PER_FILE`| `5242880`     | Maximum bytes read per PM2 log file             |
| `DB_CLIENT`             | `sqlite`      | `sqlite` or `postgres`                          |
| `DB_PREVIOUS_CLIENT`    | -             | Set by the migration assistant                  |
| `SQLITE_DB_PATH`        | `./data`      | SQLite folder or `.db` file                     |
| `PG_HOST`, `PG_PORT`    | -, `5432`     | PostgreSQL host (or socket dir) and port        |
| `PG_DATABASE`, `PG_USER`| -             | PostgreSQL database and login                   |
| `PG_PASSWORD`           | -             | PostgreSQL password, hidden from the browser    |
| `PG_SSLMODE`, `PG_SSL_CA`| local: `disable`, else `require` | `disable`, `require`, `verify-full`; CA file |

To generate a password hash and salt:

```bash
node -e "
  const crypto = require('crypto');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('YOUR_PASSWORD', Buffer.from(salt,'hex'), 64).toString('hex');
  console.log('AUTH_PASSWORD_SALT=' + salt);
  console.log('AUTH_PASSWORD_HASH=' + hash);
"
```

---

## Running in Production

The recommended way is to run pm2-hawkeye as a PM2 process itself:

```bash
npm run build
pm2 start lib/transport/server.js --name pm2-hawkeye
pm2 save
```

This ensures the dashboard is supervised and auto-restarted, and is included in `pm2 startup`.

---

## PM2 Requirements

PM2 7 or newer must be installed globally and the running daemon must be on it too (`pm2 update` after upgrading). The server refuses to start otherwise.

All managed PM2 processes should be started with the `--time` flag so that log lines include timestamps. pm2-hawkeye merges stdout and stderr and sorts lines chronologically - without timestamps, this sort is undefined and error lines will always appear after info lines.

```bash
pm2 start app.js --name my-app --time
```

Or via `ecosystem.config.js`:

```js
module.exports = {
  apps: [{ name: 'my-app', script: 'app.js', time: true }]
};
```

---

## Code Style

- JavaScript only (no TypeScript).
- ESLint for linting, Prettier for formatting, both are enforced. Run `npm run lint` and `npm run format:check` before committing.
- Frontend is React with JSX; no class components, use functional components and hooks.
- Backend uses ESM as configured in `package.json`, check before adding new files.
- Single quotes, do not use double quotes
- All comments and documentation must be written in English.
- All code changes must be documented using jsdoc
- If something is too complicated to do manually, use a lib, but make sure it is still maintained
- If code was changed, check if documentation or readme must be adapted as well
- Never use em dash
---

## Testing

Tests live in `test/` and are run with Mocha (configured in `.mocharc.yml`).

```bash
npm test
```

The suite runs on an in-memory SQLite database by default. `TEST_DB_CLIENT=postgres` with `TEST_PG_URL` (a superuser URL such as `postgres://postgres:postgres@localhost:5432/postgres`) runs all of it on a fresh PostgreSQL database that `test/setup.mjs` creates and drops after the run. A test that checks a SQLite-only mechanism of the shared database (auto-vacuum, freelist pages) skips itself on PostgreSQL; every other test runs on both.

When adding new backend functionality, add corresponding tests. The CI pipeline runs the test suite on every push via GitHub Actions (`.github/workflows/test.yml`), once per database (matrix `sqlite`, `postgres`).

---

## Architecture Notes

- The WebSocket connection is the single channel for all real-time data: the process list, live stats of the selected process (`details`), its log lines and deploy progress all flow through it. Process-scoped messages carry the `processId` the client selected, so the client drops messages still in flight for a previous selection. Action results come back in the HTTP response of the trigger request.
- Before anything else starts, `lib/service/pm2Requirement.js` runs `pm2 --version` and asks the daemon for its version; startup aborts with instructions unless both are PM2 >= 7 (skipped in tests). The `pm2 --version` call comes first so a missing daemon is started by the installed PM2 rather than by the client bundled in node_modules. The backend then connects to the local PM2 daemon using the PM2 programmatic API. All RPC calls share one connection (`withConnection` in `lib/service/pm2Service.js`), reset only on transport errors. If no daemon is running, `pm2.connect` starts one for the current user, so Hawkeye must run as the user that owns the PM2 processes.
- Live log lines arrive through the PM2 log bus (`lib/service/logBus.js`). For a process that is not monitored, the WS first sends a snapshot read from its PM2 log files, up to `MAX_LOG_BYTES_PER_FILE` bytes per file, with stdout and stderr merged and sorted by timestamp prefix. Monitored processes load their history from SQLite over HTTP instead. Live lines go out before they are stored: storage runs through one chain in packet order, and a packet that arrives while 1000 are still waiting is emitted but not stored, with one `[LOG_BUS]` warning per minute naming how many were dropped (`createDropWarning`; the lines of a database that is away are counted the same way).
- A stored log entry (`log_entries.log`) is plain text: one log event, its lines (a stack trace keeps its frames) joined with `\n`. Readers split at `\n`. Lines that carry Hawkeye's own `[ALERTING]` tag never raise an alert, or a failing reporter would feed itself through Hawkeye's own log. Neither does an entry that matches one of the process's ignore patterns (`monitored_processes.alert_ignore_patterns`, a JSON array set in the Manage tab): `%` stands for any text, `\%` for a percent sign, the rest is literal and case-insensitive, matched with ordered `indexOf` in `matchesIgnorePattern` (`alertingService.js`) rather than a regex, so many wildcards cannot backtrack on a long stack trace. Clients change the list one pattern at a time (`addAlertIgnorePattern` / `removeAlertIgnorePattern` on `POST /api/notification-prefs`, applied by `changeAlertPrefs` in `processOperations.js` to the stored list in one transaction), never by sending a whole list, so two tabs cannot drop each other's patterns. Entries are grouped by `isContinuationLine` (`logBackfill.js`): only an indented line continues the entry before it, stamped or not, so the events of one write of a process without `--time` stay separate entries and a pattern cannot silence a neighbour. A primary line from stderr without a level label counts as `error`.
- SQLite never shrinks a file on DELETE. `lib/storage/db.js` therefore opens the database with `auto_vacuum = INCREMENTAL` and a 64 MB `journal_size_limit`, and the hourly retention purge in `metricsScheduler.js` ends with `compactDb()` (`incremental_vacuum` plus a TRUNCATE checkpoint). A database created without auto-vacuum is converted by one VACUUM at startup, after the migrations.
- Startup (`server.js`): the server listens first with `statusGate` (`lib/transport/statusGate.js`) in front of everything; until `getStartupStatus()` is `ready` every request gets 503 with one sentence (JSON for `/api/*` and `/mcp`, a bare page otherwise) and the WS upgrade is refused. Then `openDatabase` (`lib/service/databaseStartup.js`) connects (retry every 10 s while PostgreSQL is unreachable: `DatabaseUnavailableError`, which only `postgresAdapter.js` creates, so callers test `isDatabaseUnavailable` and a PM2 `ECONNREFUSED` never counts), creates a missing PostgreSQL database when the login may, migrates, finishes a pending migration (`DB_PREVIOUS_CLIENT` plus `.db-migration.json`: counts equal, then `DB_PREVIOUS_CLIENT` leaves .env, then `removeSource` and `database.lastMigration`; otherwise .env goes back to the source within 60 s, unless the source holds no Hawkeye tables any more), and refuses an empty PostgreSQL next to an SQLite file with data. Only then the startup writes run (`prepare`) and `startRuntime`. `getActiveDbConfig()` is what was opened, which `GET /api/auth/session` reports. Reasons go to the log, never to the page. `POST /api/database/check` (`lib/service/databaseCheck.js`, behind sign-in and CSRF, refuses the dialect in use with 400) answers the checklist of a migration target as 200 whatever is wrong with it, builds details from the SQLSTATE and never echoes the password, and creates nothing on the target.
- The migration run (`startMigration` in `lib/service/databaseMigration.js`, `POST /api/database/migrate` behind sign-in, CSRF and `requireConfirmation`; no MCP tool reaches it) answers 409 while a migration, a deploy (`countDeploying`), the backup lock or an old removal that failed (`cleanupFailed`, Try again first) is open, holds that lock for the whole run, stores the backup folder in use as `backup.folder` before leaving SQLite, then turns maintenance on (`setMaintenance` in `db.js`) and waits for the write calls already running (`drainWrites`, counted by the view `getDb()` returns): `getDb()` refuses `run`, `exec` and `transaction` with `MaintenanceError` while reads go on; every non-GET under `/api/` except `/api/database/*` and `/api/auth/*` answers 503 `Database migration in progress` before its route runs, and `sendFailure` maps the error the same way. Background writers (samples, purge, log bus, branch watcher, `markPasskeyUsed`) skip and count with `noteSkippedWrite`, one log line when maintenance ends or before the exit. On PostgreSQL `provisionPostgres` creates the database, and with a dedicated user the role (LOGIN, generated password sent as a SCRAM verifier) and a new database it owns; the admin login lives only in the run's memory. The target must be empty, is migrated, must reach the same `schema_migrations`, gets every table through `copyAllTables` (`lib/storage/copyTables.js`: keyset pages, one target transaction per page, explicit keys, identities continue at `max(id) + 1`), and the counts are compared. Then `.db-migration.json` (0600) and one `writeHawkeyeEnv` with the target keys, `DB_CLIENT` and `DB_PREVIOUS_CLIENT`; the source keys stay for the next start. Under PM2 it exits 0 500 ms after the answer, otherwise it waits in `waiting-restart` with maintenance and the lock held. A failure or cancel (`POST /api/database/cancel`, until the comparison) drops exactly what the run created on the target, takes the pinned folder back and leaves .env untouched. Progress goes out as WS `db_migration_progress` (`MigrationState`, never a password; error texts come from SQLSTATEs and own wording), at most every 250 ms while copying. `GET /api/settings/database` describes the database in use, with `sourceRemoval` (what the first good start on the target removes: the files and tables of `removeSource`, from the same helpers in `describeSourceRemoval`, and the client's keys .env holds) and `defaultSqlitePath`, `POST /api/database/cleanup` (`retryCleanup`) retries a failed removal of the old data while `database.lastMigration.cleanupFailed` is set.
- Sign-in: the password (scrypt, `verifyCredentials` in `lib/security/auth.js`) or a passkey (`lib/security/passkeys.js`, `@simplewebauthn/server`, table `passkeys` from migration 015). The relying party is the host of the request (`req.hostname`, following `X-Forwarded-Host` with `TRUST_PROXY`), and a passkey only signs in on the `rp_id` it was created on. Passkeys must verify the user and be discoverable; sign-in challenges live in memory, single use, five minutes. The switch `auth.passwordLogin` in `alerting_settings` turns the password sign-in off; it stays on while no passkey exists, `AUTH_FORCE_PASSWORD_LOGIN=1` overrides it, backups leave `auth.*` out, and turning it off ends every other session. Changes to the sign-in (passkeys, the switch, `POST /api/auth/password`, a changed `AUTH_*` key in the General settings, a restore whose settings change one) need a recent confirmation (`requireConfirmation` in `router.js`, `confirmedUntil` in `session.js`): signing in counts for five minutes, `POST /api/auth/confirm` gives a new one with the password (only while it signs in; wrong ones count against the login lockout) or a passkey. Turning the password off needs a confirmation with a passkey. A refused confirmation answers 403 with `needsConfirmation` or 422, never 401, because the client sends every 401 to the login page.
- Hawkeye's unit is the app, all PM2 processes with one name: a cluster app runs one process per instance. `buildProcessList` (`ws.js`) sends one item per name, built by `summarizeApp` (`pm2Service.js`): CPU, memory and restarts summed, `status` online while any instance runs, `pid` only for a single instance, every instance under `instances`. An id resolves like the PM2 CLI does (`matchInstances`): a pm_id is that one instance, a name every instance. The client always addresses an app by name, so details (`loadProcessDetails`), Restart/Stop/Start (`runLifecycle` in `processOperations.js`, one instance after another; Start skips running ones), custom actions (`triggerAction`, every running instance), the log level (`setLevels`) and Delete reach every instance. Stored metrics are per name too: `sampleMonitoredApps` (`metricsScheduler.js`) sums CPU and memory over the instances and combines application metrics by their `agg_type` (`extractAppMetrics`, average when none is declared). A pm_id that equals another app's name wins, as in PM2.
- PM2 custom actions (`axm_actions`) are exposed dynamically based on what each running process registers with PM2.
- Application metrics come from `pm2_env.axm_monitor`, where the PM2 daemon keeps the latest value of every metric a process reports through tx2 or @pm2/io (PM2 injects @pm2/io into every Node process, so heap and event loop metrics are always there). `extractCustomMetrics` in `lib/service/pm2Service.js` turns that into `{ name, value, unit }` rows: live values ride on the WS `details` push, and `lib/service/metricsScheduler.js` stores them for monitored processes in `custom_metrics_history` next to CPU/memory. `GET /api/processes/:id/metrics` returns them under `custom`.
- The Manage tab can set the log level of a running process. Node exposes no
  log level from outside a process, so `lib/service/logLevelService.js` sends a
  `hawkeye:log-level` IPC message through `pm2.sendDataToProcessId` and waits up
  to 1.5 s for a `hawkeye:log-level:ack` answer, which arrives on the log bus
  that `lib/service/logBus.js` already has open. PM2 names the bus event after
  the packet's `type` and strips `topic` from anything a process sends back, so
  the answer travels as its own bus event. Hawkeye stores no level: every read
  asks the process again, so after a restart the UI shows whatever level the
  application booted with. Applications opt in with a ten-line
  `process.on('message')` listener, see the README.
- A redeploy updates the clone with `git remote set-url` (the stored repo URL), `git fetch --depth 1 origin <branch>` and `git checkout -B <branch> FETCH_HEAD`, so edits to the repo URL or branch take effect and local commits are dropped; untracked files such as `.env` stay. A redeploy that finds tracked local changes in the deploy directory pauses on `waitForConfirmation` until the user discards or cancels. A deployment with `discard_local_changes` set, and every watcher-triggered deploy, skips that question and resets the working copy directly.
- `activateDeployment` (`deployRunner.js`) puts a deployment live through PM2. `startProcess` in `pm2Service.js` calls `pm2._startJson(options, {}, 'reloadProcessId')`, the CLI's `startOrReload` (no public API takes an options object): cluster instances are reloaded one by one (each old worker stops once its new one listens), a fork process restarts as with `pm2.start`. A reload keeps the execution mode and the instance count, so a switch between fork and cluster deletes the app and starts it again (`replacesProcess`, the run log says so), and a different count is applied with `pm2.scale` afterwards; the number of running instances is then checked. The deploy form offers cluster mode as a toggle with 1 to 10 instances; `parseDeploymentFields` allows fork with one instance or cluster with `MAX_CLUSTER_INSTANCES` at most.
- The starters (`startDeployment`, `startRedeploy`, `startRestart`, `startRollback`) and every other launcher of `runDeploy` (the branch watcher, restore) take the `deploying` flag atomically with `claimDeploying` before they launch; a lost claim answers 409, skips the watcher tick or fails the restore item.
- Every successful deploy writes a row to `deployment_history` (`recordDeploy` in `deploymentStorage.js`, called by `runDeploy` before it broadcasts `done`): the head commit and the `version` of the app's package.json read from the deploy directory (`readDeployedRevision` in `deployRunner.js`), and `triggered_by` (`manual` UI, `watcher`, `mcp`, or NULL for a row that `backfillDeployHistory` recorded from disk at startup for a deploy older than the table). `getAllDeployments` attaches the rows newest first as `deploys`, which feeds the version in the sidebar, the deploy markers on the CPU chart and the timeline tile in the Metrics tab. The hourly purge drops rows past the metrics retention but keeps the newest three per deployment.
- Deployments can opt into branch watching. `lib/service/branchWatcher.js` ticks once a minute, polls `git ls-remote` for every deployment whose own interval has elapsed, and runs the normal redeploy pipeline when the branch head differs from both the local `HEAD` and the last SHA it deployed successfully (`watch_last_commit` is written only after a deploy went through). A failed watcher deploy is retried with doubling pauses (one interval, two, four, capped at 60 min), tracked in memory in `failedDeploys`, until it works, a newer commit arrives or another deploy succeeds (`last_deployed_at` moves past the failure). The retry happens even when the commit is already checked out, since install and build run after the checkout. Its error stays in `watch_last_error` while the retries go on, and only the first failure of a commit sends an alert. Watcher-triggered deploys pass `autoConfirm` so `runDeploy` discards local changes instead of waiting for a confirmation nobody will give, and the outcome is sent through the alerting reporters.

- The MCP server answers `POST /mcp` (`lib/transport/mcp.js`), Streamable HTTP
  in stateless mode: every request builds its own `McpServer` holding only the
  tools that are switched on, so a tool turned off disappears with the next
  request. Clients send `Authorization: Bearer <key>`; while the server is off
  the endpoint answers 404. Tools are defined once in `lib/transport/mcpTools.js`
  (`access` read/write/destructive sets the default: read on, the rest off) and
  call the same service functions as the HTTP routes,
  `lib/service/processOperations.js`, `lib/service/deploymentOperations.js`
  and `lib/service/sqlExplorer.js`, so validation lives in one place. The MCP settings (`mcp.enabled`, `mcp.key`
  in plain text, `mcp.tools` with only the tools that differ from their
  default) share the `alerting_settings` key-value table, so
  `GET /api/alerting/settings` must keep filtering to the known alerting keys.
  Deploy progress goes through `report()` in `deployRunner.js`, which feeds the
  WS broadcast and an in-memory run log (`getDeployRun`) that
  `get_deployment_status` reads.

- Backups (`lib/service/backup*.js`, `restoreService.js`) are one encrypted
  file each: `backupArchive.js` writes a plaintext but authenticated summary
  header, then a gzip'd tar under AES-256-GCM with a scrypt key from the
  backup password; nothing is unpacked before the GCM tag of the whole file
  is verified. `backupContent.js` stages per deployment its record
  (`deploymentToFields`), env file, shared paths (SQLite files through
  `db.backup()`, never `-wal`/`-shm`) and monitoring, plus optionally the
  alerting/MCP keys and every key of Hawkeye's `.env` (`hawkeyeEnv.js`, shared
  with the General settings route). Every backup, by hand, auto (croner job in
  `backupService.js`) or MCP (`create_backup`, write, off by default), lands in
  the backup folder and the newest `backup.keep` stay. Backup and restore share
  one lock (`withBackupLock`, 409 when held). A restore unpacks into
  `<folder>/.staging/restore-<id>` (expires after 30 min), plans each item as
  `new`, `existing` or `plain-pm2`, then restores the settings and runs the
  deployments one after another through `runDeploy` with trigger `restore`; an
  existing app's shared data is swapped in by the `beforeActivate` hook right
  before the release switch, the old data kept as `.before-restore-<stamp>`.
  The hook stops the app by name (every cluster instance) and its undo stops
  it again before the data goes back; `runDeploy` starts the running release
  again when it fails after the hook but before the switch. Every move of a
  shared path takes the SQLite side files (`-wal`, `-shm`, `-journal`) along,
  or the WAL of one database gets replayed onto another. A failed deploy of an
  existing app also puts its record and env file back; an overwritten env
  file is kept as `<file>.before-restore-<stamp>`. For new and plain-PM2 items
  only the shared paths the backup brings are set aside, and the plan names
  them (`sharedDataNow`).
  Progress goes out as WS `restore_progress`. The `backup.*` keys (folder,
  keep, schedule, the password in plain text) live in `alerting_settings` too:
  they are never backed up, never restored and never returned by
  `GET /api/alerting/settings`, which filters to `KNOWN_ALERTING_KEYS`. A
  wrong backup password answers 422, not 401, because the client sends every
  401 to the login page; a file system error while decrypting is no password
  error. `server.requestTimeout` is four hours for large uploads. The MCP key is only taken from a backup when the
  server has none.

- The Host page lists every OS process (`lib/service/systemProcesses.js`):
  Linux reads `/proc` and computes CPU % from the delta between two samples,
  other Unix systems run `ps` with `LC_ALL=C`, Windows answers
  `supported: false`. The list is pushed over the WS as `system_processes`
  every 2 s, only while a client has sent `watch_system` (the Host page is
  open and not paused); the feed stops with the last watcher. Nothing is
  stored. `annotateSystemProcesses` marks PM2 apps, the PM2 daemon and
  Hawkeye itself, and `canSignal` is true only for processes of Hawkeye's
  user (root: all). `POST /api/system/processes/:pid/signal` takes SIGTERM or
  SIGKILL and the `startedAt` the client saw, and refuses when the PID now
  belongs to a process started at another time (PID reuse).

- The SQL Explorer (`lib/service/sqlExplorer.js`) keeps its connections in
  `sql_connections` (migration 014). A password is stored in plain text
  (`always`), held in memory until restart (`restart`), or sent by the client
  with each request (`never`, `X-Db-Password` header for the schema). DB
  outcomes come back as HTTP 200 with `result.status` (`ok`, `error`,
  `confirm`, `password`, `readonly`); only malformed requests get 4xx, since
  a 401 would send the client to the login page. Connections are read only by
  default; a statement that writes answers `confirm` until the client repeats
  it with `confirmWrite`, and a read only connection answers `readonly`.
  PostgreSQL (`sqlPostgres.js`) opens one `pg` client per request. The schema
  of the connection's own database also lists the server's databases; the
  schema route (`?database=`) and the query route (`database`) take another
  one, which only replaces the database in the connection parameters. It runs reads
  inside `BEGIN READ ONLY` (SQLSTATE 25006 means the statement writes) and
  reads rows with `pg-cursor` up to the limit. SQLite (`sqlSqlite.js`) runs
  every task in a worker thread (`sqlSqliteWorker.js`, started with
  `execArgv: []`) that is terminated on timeout, and tells reads from writes
  by `stmt.readonly`. SQL connections are not part of backups.
  A query result carries `editable` (`editTarget` in `sqlValues.js`): set
  only when every table column comes from one table and the result holds its
  whole primary key, read from the pg field's `tableID`/`columnID` or
  better-sqlite3's `stmt.columns()`. A double-click in the grid edits a cell,
  Enter sends `POST /api/sql/connections/:id/cell` (`updateCell`) with the
  key values and the value shown; in one transaction the driver reads the
  row (`FOR UPDATE` in PostgreSQL), refuses when the value changed, was cut
  for display or is binary (`staleCellProblem`), then writes with
  `RETURNING`. PostgreSQL checks the type itself; SQLite would store anything,
  so `sqliteValue` checks the declared type by SQLite's affinity rules. A cell
  that held a JSON object or array takes valid JSON only (`jsonProblem`).
  The MCP tools `list_databases`, `query_database` (read) and
  `write_database` (destructive, off) call `listConnections`, `loadSchema`
  and `runQuery`; they find a connection by id or name (`findConnection`) and
  can only use one whose password Hawkeye keeps.

### Frontend structure

The UI follows one path: **pick an object, then act on it.**

```
App.jsx                 shell, all state and API calls, selection and tab routing
├── HostMetrics.jsx     host CPU/RAM/disk readout in the top bar, links to the Host page
├── ProcessList.jsx     sidebar: Host and SQL Explorer entries, running / not running groups, rail when folded
├── Overview.jsx        Host page (nothing selected): attention list, host charts, system processes
│   └── SystemProcesses.jsx  live htop-like table, Kill through ConfirmButton
├── sql/SqlExplorer.jsx SQL Explorer page: connection tree, query tabs, editor, result
│   ├── ConnectionTree.jsx   connections with schemas, tables, views, columns
│   ├── ConnectionModal.jsx  new / edit connection (PostgreSQL fields or URL, SQLite file picker)
│   ├── SqlEditor.jsx        CodeMirror 6 editor with schema completion
│   └── ResultPanel.jsx      result grid with cell editor, messages, write confirmation, password prompt
├── ProcessHeader.jsx   name, status, live stat strip, Restart + Stop/Start
│   └── (tabs)
├── LogStream.jsx       Logs tab
├── MetricsPanel.jsx    Metrics tab - instances of a cluster app, process and application (tx2) charts, deploy timeline
├── DeployPanel.jsx     Deploy tab, run panel, and the page of a deployment without a process
├── ManagePanel.jsx     Manage tab - monitoring, alerts, log level, actions, delete
│   └── Actions.jsx     PM2 axm_actions, one row per action
├── TimeSeriesChart.jsx the only chart: step lines, axes, crosshair, tooltip, keyboard
├── Settings.jsx        overlay, General + Sign-in + Alerting + MCP server + Backup + Database pages
├── DeployModal.jsx     deploy form only (new and edit), with a live step preview
├── ConfirmButton.jsx   the app's only confirmation idiom
├── KeyValueList.jsx    key/value row editor (env vars, webhook headers and body)
└── Icon.jsx            re-exports Phosphor icons plus shared defaults
```

The selection is `null` (the Host page), the PM2 name of an app or orphan
(a name, not a pm_id: one app covers every instance of a cluster app, and the
page stays put when PM2 replaces the processes),
`deployment:<id>` for a deployment that has no PM2 process, or a page key
from `src/services/views.js` (`view:sql` for the SQL Explorer). A process has the
tabs Logs, Metrics, Deploy (only when Hawkeye deployed it) and Manage; a
deployment without a process only has Deploy. Deploy progress from the
WebSocket is kept per deployment id in `deployRuns` (helpers in
`src/services/deployment.js`, bounded to the five most recent deployments), so
a run keeps going in the background while another process is open. The
instance counts of a cluster app (sidebar badge, header readout, attention
list) come from `src/services/instances.js`. The
attention list of the Host page comes from `src/services/attention.js`, the
chart math from `src/services/chart.js`, the MCP snippets from
`src/services/mcp.js`, the wording of the Backup page and its restore overview
from `src/services/backup.js`. The Backup page opens a restore in place of the
list (password, overview, progress); those views live in
`settings/BackupRestore.jsx`, the state and requests stay in `BackupSettings.jsx`.
The Database page works the same way: the migration assistant (Target, Check,
Overview, Copy) replaces the page, its steps live in
`settings/DatabaseAssistant.jsx`, the state and requests in
`DatabaseSettings.jsx`, the helpers without DOM in `src/services/database.js`.
The run's state merges `db_migration_progress`, `GET /api/settings/database`
and the migrate answer (`mergeMigrationState`), since a proxy may cut the
migrate request while the run goes on. The restart at the end ends every
session (they live in memory), so the page leaves a note in sessionStorage
(`rememberMigration`, no password) and App opens Settings on the Database page
after the next sign-in, which shows the outcome from `database.lastMigration`.
The SQL helpers that need no DOM (statement at the cursor, PostgreSQL URLs,
CSV) live in `src/services/sql.js`, the process table's in
`src/services/systemProcesses.js`. Preferences that stay in the browser
(folded sidebar, SQL query tabs) go through `src/services/preferences.js`. The Settings pages share `CopyButton` and
`Toggle` from `settings/SettingsControls.jsx`, and `settings/IdentityCheck.jsx`
(the "confirm it is you" panel) is used by the Sign-in, General, Backup and
Database pages. The browser side of passkeys (support check, error wording) lives in
`src/services/passkeys.js`, shared with the login page. Copy buttons go through `copyText` in
`src/services/clipboard.js`, which falls back to a selected textarea on plain
HTTP, where the Clipboard API is missing.

Conventions worth keeping:

- **Every per-process function belongs to exactly one tab.** Do not add a
  second entry point for something that already has a home.
- **Confirmations go through `ConfirmButton`.** No `window.confirm`, no
  bespoke inline yes/no markup. The only exceptions are prompts a button
  cannot open: questions the app raises on its own (unsaved Settings changes
  on close, and the server's local-changes question during a deploy, shown in
  the run panel of the Deploy tab).
- **Icons come from `Icon.jsx` only.** One family, one weight, set through
  `IconContext` in `App.jsx`. Never hand-roll SVG paths.
- **Styling uses the tokens in `src/styles/variables.less`.** Two radii
  (`--r-1` controls, `--r-2` surfaces), a 4px spacing scale (`--s-*`), and one
  accent. Status colours are semantic, never decorative.
- **Numbers use `--font-mono` with `tabular-nums`** so metric columns line up
  and values do not jitter as they tick.
