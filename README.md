<p align="center">
  <h1 align="center">PM2-Hawkeye</h1>
<p align="center">

<a href="https://orange-coding.net/">
<picture>
  <img alt="Jetbrains Open Source" src="https://github.com/orangecoding/pm2-hawkeye/blob/master/media/logo.png" width="200">
</picture>
</a>
</p>
  
  <p align="center"><strong>A modern, real-time web dashboard for your PM2 processes.</strong></p>
  <p align="center">Monitor, restart, and tail logs - all from a sleek dark-mode UI.</p>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D24.0.0-brightgreen?logo=node.js" alt="Node.js" />
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License" />
  <img src="https://img.shields.io/badge/frontend-React%2019-61dafb?logo=react" alt="React" />
  <img src="https://img.shields.io/badge/transport-WebSockets-blueviolet" alt="WebSockets" />
  <img src="https://github.com/orangecoding/pm2-hawkeye/actions/workflows/test.yml/badge.svg" alt="Tests" />
</p>

---

## Features

- **Live process overview** - CPU, memory, uptime, and restart count at a glance
- **Real-time log streaming** - stdout & stderr tailed directly in the browser
- **Persistent monitoring** - CPU/memory history and logs stored in SQLite, survives page reloads
- **One-click restart** - restart any process with an inline confirmation
- **PM2 custom actions** - trigger any `axm_actions` your processes expose
- **Application metrics** - chart any value your app reports through tx2 or @pm2/io, with history for monitored processes
- **Runtime log level** - switch a running process to `debug` without restarting it, reverts on restart
- **Secure by default** - passkey sign-in (the password can be turned off), scrypt password hashing, CSRF protection, rate limiting, CSP headers
- **Single WebSocket connection** - process list, live stats, log lines and deploy progress share one multiplexed stream; only stored history is refreshed over HTTP
- **Alerting** - webhook and ntfy notifications when monitored processes log errors, with per-process mute and throttle support
- **MCP server** - let Claude Code and other AI agents read logs and metrics, query your databases, restart processes and deploy apps, with a rotatable key and a switch per tool
- **Backup and restore** - encrypted backups of deployments (configuration, env file, shared data) and of PM2-Hawkeye's own settings, by hand, on a schedule or over MCP
- **Host processes** - a live, htop-like table of every process on the machine, with SIGTERM / SIGKILL for the ones PM2-Hawkeye's user owns
- **SQL Explorer** - browse, query and edit PostgreSQL and SQLite databases right on the server: double-click a cell to change it, type-checked before it is written. Read only by default, query tabs kept in the browser, and open to AI agents over MCP
- **Dark-mode UI** - clean, responsive dashboard that works on desktop and mobile

### How the dashboard is laid out

With nothing selected you see the **Host** page: a "Needs attention" list
(errored processes, failed or waiting deployments, a host running out of CPU,
RAM, or disk), the host CPU, RAM, and disk charts, and a live table of the
system processes. The Host entry at the top of the sidebar, the logo, and the
host readout in the top bar all lead back to it. Below it sits the
**SQL Explorer** (see [SQL Explorer](#sql-explorer)).

The button left of the logo folds the sidebar to a narrow rail of icons. The
browser remembers that choice.

Pick a process in the sidebar, then work on it in one of its tabs. Every
per-process function lives in exactly one of them.

| Tab | What it holds |
|---|---|
| **Logs** | Merged stdout and stderr, level filters, search, pause, copy, download |
| **Metrics** | CPU and memory history for the process (with host CPU for comparison, and its deploys marked on the CPU chart), a timeline of its last three deploys if PM2-Hawkeye deployed it, and its own tx2 / @pm2/io metrics |
| **Deploy** | Only for processes PM2-Hawkeye deployed: the saved configuration, Redeploy now, Edit configuration, and the live progress of a running deploy |
| **Manage** | Monitoring, per-process alerts, log level, custom actions, delete |

An app PM2 runs in cluster mode is one entry in the sidebar, however many
instances it has: `×3` next to its name says how many, `2/3` in amber that only
some of them run. Its page treats the instances as one app. CPU, memory and
restarts are their sums, its tx2 / @pm2/io metrics are combined the way each
metric declares (`agg_type`: sum, average, min or max, the average when it
names none), the Logs tab merges the output of every instance, and the Metrics
tab lists each instance live (pid, CPU, memory, restarts, uptime) above the
charts. Restart, Stop/Start, the log level, custom actions and Delete act on
every instance; Restart goes through them one after another, so the others keep
answering.

Restart and Stop/Start sit in the process header, alongside a live strip of CPU,
memory, restart count, and uptime that stays visible on every tab. The cpu and
mem readouts there are shortcuts: clicking one opens the Metrics tab scrolled to
that chart. They never draw a chart of their own, so every chart still lives in
exactly one place. Hover a chart, or focus it and use the arrow keys, to read
the exact values at any point in time.

Process charts show the last 180 stored samples, and a sample is only stored
when its value changed, so a steady process reaches further back. The host
charts cover the full retention window (`METRICS_RETENTION_MS`, 24 hours by
default), averaged into five-minute buckets.

### System processes

The table under the host charts lists every process on the machine, like
htop: PID, user, CPU and memory, resident size, state, CPU time and the
command line. It updates every two seconds while the Host page is open and
nothing of it is stored. Pause stops the updates, the filter matches PID,
user, command and PM2 name, and a click on a column header sorts by it. PM2
apps carry a tag that opens the process, and PM2-Hawkeye itself and the PM2
daemon are marked as such.

Kill asks first and sends SIGTERM, or SIGKILL as the harder choice. It only
works for processes that belong to the user PM2-Hawkeye runs as (root may
signal every process); the others are shown but their button is disabled. A
process that ended in the meantime, or whose PID now belongs to another
process, is left alone. Every signal sent is written to PM2-Hawkeye's log.

Linux reads `/proc`, macOS and the BSDs ask `ps`. Windows is not supported.

---

## Screenshots

| Host | Process with its live log |
|---|---|
| ![The Host page with the attention list, host charts and the live table of system processes](docs/screen-host.png) | ![A process with its live log, levels colored, a stack trace kept together](docs/screen-process.png) |

| SQL Explorer | Login |
|---|---|
| ![The SQL Explorer with a table open and one cell being edited in place](docs/screen-sql.png) | ![The login page](docs/screen-login.jpg) |

The new **SQL Explorer** sits right in the sidebar: connect to a PostgreSQL
server or a SQLite file on the machine, browse its tables, run queries, and
double-click a cell to change it. See [SQL Explorer](#sql-explorer).

---

## 📡 Live vs. Monitored Processes

PM2-Hawkeye has two modes for each process.

**Live only (default)**

When you open a process without enabling monitoring, you see real-time CPU, memory, and a live log stream. None of this is saved. Navigating away or closing the tab loses the history - when you return you start fresh.

**Monitored**

Click **Turn on** next to **Store logs and metrics** in the Manage tab (or **Turn on monitoring** in the Metrics tab) to enable persistent tracking. PM2-Hawkeye will:

- Sample CPU and memory every 20 seconds and store the history (default: 24 hours)
- Sample every [application metric](#-custom-metrics-with-tx2) the process reports, on the same schedule and retention
- Persist incoming log lines to the database (default: 14 days)
- Chart CPU and memory over time in the Metrics tab
- Backfill the last log entries from the PM2 log files on first enable

Monitoring state survives server restarts. You can turn monitoring off at any time - this removes all stored history for that process.

---

## 🚀 Quick Start

### Prerequisites

- Node.js 24 or higher
- PM2 7 or newer, installed globally (`npm i -g pm2@latest`). After upgrading the global PM2, run `pm2 update` so the running daemon is replaced as well. Startup aborts with instructions when the `pm2` command is missing, older than 7, or the running daemon is still on an older version
- At least one PM2 process running

> [!IMPORTANT]
> **Node.js only** - PM2-Hawkeye must run on Node.js. Alternative runtimes such as Bun or Deno are not supported, because the native SQLite addon (`better-sqlite3`) crashes there with a segmentation fault. Keep in mind that `bun run` and `bun start` replace `node` inside `package.json` scripts with Bun itself, so `bun start` does not start the server on Node.js. Use `npm start`, or build with any package manager and start the server explicitly with `node lib/transport/server.js`. Startup aborts with an explanatory message when an unsupported runtime or a Node.js release older than 24 is detected.

### 1. Clone & install

```bash
git clone https://github.com/orangecoding/pm2-hawkeye.git
cd pm2-hawkeye
yarn install
```

### 2. Configure

Copy the example env file and open it in your editor:

```bash
cp .env.example .env
```

Generate a password hash and paste the output into `.env`:

```bash
node -e "
  const crypto = require('crypto');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('YOUR_PASSWORD', Buffer.from(salt,'hex'), 64).toString('hex');
  console.log('AUTH_PASSWORD_SALT=' + salt);
  console.log('AUTH_PASSWORD_HASH=' + hash);
"
```

### 3. Build & run

```bash
npm start
```

Open **http://localhost:3030** in your browser.

### 4. Run as a PM2 process (recommended)

The recommended production setup is to run PM2-Hawkeye as a PM2 process itself so it is supervised and auto-restarted:

```bash
npm run build
pm2 start lib/transport/server.js --name pm2-hawkeye
pm2 save
```

---

## 🔄 Updating

`update.sh` handles the full update cycle for a self-hosted installation:

```bash
./update.sh
```

It will:

1. Pull the latest commits from upstream (fast-forward only - aborts if there are local changes; the build output in `public/` is reset first, since step 3 writes it again)
2. Install or update Node.js dependencies
3. Rebuild the frontend bundle
4. Restart the `pm2-hawkeye` process under PM2 (if running)

It needs a git checkout of the repository. Make the script executable once before first use:

```bash
chmod +x update.sh
```

If PM2-Hawkeye is not running under PM2 when the script finishes, it will print the commands to start it manually.

> [!NOTE]
> **Database location** - by default the database is written to `./data/pm2-hawkeye.db` inside the project directory. If you update by replacing the project folder (e.g. re-cloning), this file will be lost. Point `SQLITE_DB_PATH` at a directory outside the project to keep your data safe across updates (`pm2-hawkeye.db` is created inside it automatically):
> ```bash
> SQLITE_DB_PATH=/var/lib/pm2-hawkeye
> ```
> Create the directory first: `mkdir -p /var/lib/pm2-hawkeye`

> [!NOTE]
> **Database size** - after every hourly retention purge PM2-Hawkeye hands the freed space back to the file system, so the database stays about as large as the data inside the retention windows. A database created by an older version is rebuilt once on the first start after the update (`[DB] Rebuilding the database once` in the log). On a large database that takes a few minutes, during which the dashboard is not reachable yet, and it needs free disk space of about the database size. If there is not enough, PM2-Hawkeye starts anyway and tries again at the next start.

> [!NOTE]
> **PM2 timestamps** - PM2-Hawkeye merges stdout and stderr and sorts log lines chronologically. This requires PM2 to prefix each line with a timestamp. Always start your processes with `--time`:
> ```bash
> pm2 start app.js --name my-app --time
> ```
> Without it, log lines from stdout and stderr cannot be sorted correctly.

---

## ⚙️ Configuration

All settings are read from a `.env` file in the project root. Copy `.env.example` to get started. Set `HAWKEYE_ENV_FILE` to read (and, from the General settings page, write) a different file instead. Real environment variables take precedence over the file.

The file's values configure PM2-Hawkeye only: they are not exported into its process environment, so processes it starts or deploys through PM2 do not inherit its port, password hash or other settings.

**Server**

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3030` | HTTP and WebSocket port |

**Authentication**

| Variable | Default | Description |
|---|---|---|
| `AUTH_USERNAME` | `admin` | Login username (case-insensitive) |
| `AUTH_PASSWORD_SALT` | - | Hex-encoded salt (generated above) |
| `AUTH_PASSWORD_HASH` | - | Hex-encoded scrypt hash (64 bytes) |
| `AUTH_FORCE_PASSWORD_LOGIN` | - | `1` keeps the password sign-in on even when it is turned off in Settings (emergency access, see [Passkeys](#passkeys)) |
| `SESSION_TTL_MS` | `28800000` | Session lifetime in ms (default: 8 h) |

**Rate limiting**

| Variable | Default | Description |
|---|---|---|
| `AUTH_MIN_RESPONSE_MS` | `900` | Minimum login response time (timing-attack mitigation) |
| `LOGIN_WINDOW_MS` | `600000` | Sliding window for login attempts (10 min) |
| `LOGIN_MAX_REQUESTS` | `12` | Max login attempts per window; a successful sign-in starts the count over |
| `LOGIN_FAILURE_WINDOW_MS` | `1800000` | Three failed logins within this window lock the client out (30 min) |
| `LOGIN_MAX_LOCKOUT_MS` | `43200000` | Lockout period after three failed logins (12 h) |
| `UNAUTH_WINDOW_MS` | `60000` | Window for unauthenticated access attempts (1 min) |
| `UNAUTH_MAX_REQUESTS` | `10` | Max unauthenticated hits before a 5 s penalty |
| `UNAUTH_PENALTY_MS` | `5000` | Delay added to rate-limited unauthenticated responses |

**Cookies & proxy**

| Variable | Default | Description |
|---|---|---|
| `COOKIE_SECURE` | `auto` | `auto` / `always` / `never` |
| `TRUST_PROXY` | `0` | Set to `1` when behind a reverse proxy |

Behind a reverse proxy, set `TRUST_PROXY=1` so the client IP (used for rate limiting), HTTPS detection (`COOKIE_SECURE=auto`) and the forwarded host come from the proxy's `X-Forwarded-*` headers. The proxy must pass WebSocket upgrades on `/ws/` through and keep the original `Host` header or send `X-Forwarded-Host`: the WebSocket handshake is refused with 403 when its `Origin` does not match the host the browser used.

**Storage**

| Variable | Default | Description |
|---|---|---|
| `SQLITE_DB_PATH` | `./data` | Directory for the SQLite database (`pm2-hawkeye.db` is created inside). Relative paths resolve against the project directory |
| `METRICS_RETENTION_MS` | `86400000` | How long metric samples are kept (24 h) |
| `LOGS_RETENTION_MS` | `1209600000` | How long log entries are kept (14 days) |
| `MAX_LOG_BYTES_PER_FILE` | `5242880` | Max bytes read per PM2 log file (5 MB) |

---

## ⚡ Custom Actions with tx2

PM2-Hawkeye can display and trigger custom actions that your app exposes to PM2 via **[tx2](https://github.com/pm2/tx2)**.

### Install tx2

```bash
npm install tx2
```

### Define actions in your app

```js
import tx2 from 'tx2';

// Simple action
tx2.action('clear cache', (done) => {
  myCache.flush();
  done({ success: true });
});

// Action with a parameter
tx2.action('set sample rate', (rate, done) => {
  sampler.rate = Number(rate);
  done({ rate: sampler.rate });
});
```

For log levels specifically there is a dedicated control that needs no tx2, see
[Runtime log level](#runtime-log-level) below.

`done()` must always be called - it signals to PM2 that the action has completed and sends the return value back to the dashboard.

### Trigger from PM2-Hawkeye

Once your process is running, open it in PM2-Hawkeye and go to the **Manage** tab. Any registered actions are listed there, each with its own **Run** button. Actions declared with `arity: 1` ask for their parameter before running.

**Available tx2 APIs**

| API | Purpose |
|---|---|
| `tx2.action(name, fn)` | Register a triggerable action |
| `tx2.action(name, { arity: 1 }, fn)` | Action that accepts a parameter |

For metrics, see the next section.

---

## 📈 Custom Metrics with tx2

Your app can hand numbers to PM2-Hawkeye and get a chart for each of them in the **Metrics** tab. There is no Hawkeye-specific API: the app reports metrics the standard PM2 way, through **[tx2](https://github.com/pm2/tx2)** or **[@pm2/io](https://github.com/keymetrics/pm2-io-apm)**, and PM2 keeps the latest value of each one in the process's `axm_monitor` data. PM2-Hawkeye reads that.

```bash
npm install tx2
```

```js
import tx2 from 'tx2';

// A value read once per second
tx2.metric('queue size', () => queue.length);

// The same, with a unit shown next to the value
tx2.metric('cache hit rate', '%', () => cache.hitRate * 100);

// A value you set yourself (pass an object: tx2.metric('name') alone is rejected)
const users = tx2.metric({ name: 'active users' });
users.set(42);

// Counter: call .inc() / .dec()
const jobs = tx2.counter('jobs processed');
jobs.inc();

// Histogram: mean (or min, max, p95, ...) of recorded values
const latency = tx2.histogram({ name: 'db latency', unit: 'ms', measurement: 'p95' });
latency.update(12);

// Meter: events per second
const requests = tx2.meter({ name: 'requests', unit: 'req/sec' });
requests.mark();
```

**How it shows up**

- The **Metrics** tab gets an **Application metrics** group with one chart per metric, sorted by name. The current value updates live every three seconds.
- History is stored only for [monitored](#-live-vs-monitored-processes) processes: every 20 seconds, kept as long as CPU and memory history (default: 24 hours). Without monitoring you see the live value only.
- Only numeric values are charted. Numeric strings (`'35.25'`) are accepted; anything else is skipped. At most 50 metrics per process are read.
- PM2 injects @pm2/io into every Node.js process it starts (unless `pmx: false`), so even an app that registers nothing shows its runtime metrics: heap usage, event loop latency, active handles and requests, and HTTP latency once it serves requests.
- PM2 clears the metrics of a process when it restarts. A metric that is no longer reported keeps its stored history until the retention window drops it.

---

## Runtime log level

The **Manage** tab can raise or lower the log level of a running process
without restarting it, for a cluster app on every running instance at once.
The level lives in the process only: as soon as an instance restarts it is back
to whatever the application boots with.

Node has no log level that can be changed from outside a process, so the
application has to listen. PM2 opens an IPC channel to every Node process it
starts, so this needs no dependency:

```js
process.on('message', (packet) => {
  if (packet?.topic !== 'hawkeye:log-level') return;
  if (packet.data?.level) logger.level = packet.data.level;
  process.send({
    type: 'hawkeye:log-level:ack',
    data: { level: logger.level },
  });
});
```

The answer is identified by its `type`, not by a topic: PM2 delivers `topic`
intact on the way in but strips it from anything a process sends back.

A message with `data.level` sets the level. A message without one only
answers, which is how the dashboard reads the current level without changing
anything. Always answer with the level the logger actually ended up on, not
the one that was requested, so the dashboard shows the truth. A process that
does not answer within 1.5 s is reported in the UI as not supporting this.

Accepted levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`.

This works with any logger that can change its level at runtime. It is tested
with pino, where three details are worth knowing:

- `logger.level = 'debug'` takes effect immediately, and child loggers without
  a level of their own follow the root, including ones created earlier.
- A child created with an explicit `{ level: 'warn' }` stays at `warn`.
- `pino-pretty` only formats and does not filter, but a transport configured
  with its own `level` is a second gate and will still drop lines.

One display note: the Logs tab detects a line's level from its text. Pretty
printed output (`DEBUG (1234): ...`) is recognised, raw pino JSON is not,
because it writes levels as numbers (`"level":20`). Those lines still show,
they just carry no level badge and are unaffected by the level filters.

Processes with no IPC channel, so anything not started as a Node process by
PM2, cannot be controlled this way and will report as unsupported.

---

## Development

PM2-Hawkeye uses a two-process dev setup: the Node.js backend runs on port 3030 and an esbuild dev server handles the frontend on port 3042 with instant rebuilds and hot module replacement.

### Start the backend

```bash
node --inspect lib/transport/server.js
```

### Start the frontend dev server

```bash
npm run dev
```

Open **http://localhost:3042**. The dev server proxies all `/api/*`, `/ws/*`, and HTML routes through to the backend.

### Tests, lint, format

```bash
npm test
npm run lint
npm run format        # write
npm run format:check  # check only
```

The PostgreSQL tests of the SQL Explorer only run against a real server. Point
them at a throwaway database (they create and drop their own tables):

```bash
HAWKEYE_TEST_POSTGRES=postgresql://user:password@localhost:5432/scratch npm test
```

---

## 🔔 Alerting

PM2-Hawkeye can send you a notification whenever a monitored process logs something that matches your configured severity threshold - for example, every time an error is written to stderr.

### How it works

Log lines captured from your PM2 processes flow through a detection pipeline:

1. **Level detection** - each line is inspected for a severity prefix (`ERROR`, `WARN`, `INFO`, `DEBUG`). Lines arriving on stderr that carry no detectable prefix are automatically treated as `error`.
2. **Threshold check** - the detected level is compared against the set of levels you selected in Settings. If the level is not in the set, the line is silently discarded.
3. **Per-process mute check** - if alerts are switched off for that process in its **Manage** tab, the alert is skipped.
4. **Ignored messages** - if the log entry matches one of the ignore patterns of that process, the alert is skipped. An ignored entry does not start a throttle window.
5. **Repeated messages** - the same message of the same process alerts at most 3 times within 10 minutes, in both modes. Numbers and hex ids are left out of the comparison, so entries that differ only in a timestamp, an IP address, a port or an id count as the same message. The copies after the third are still stored and shown under **Logs**. An alert that no reporter accepted does not count.
6. **Throttle check** - in *throttle* mode a second alert for the same process is suppressed until the configured cool-down window has elapsed. In *every match* mode all qualifying lines trigger a notification, apart from the repeated messages above.
7. **Dispatch** - all enabled reporters are called concurrently. A failure in one reporter does not block the others.

### Settings UI

Click the gear icon in the top bar to open the settings overlay.

- **General** - your `.env` values, grouped by concern (server, sign in, brute-force protection, retention, deployments) with the raw key shown under each field. Changes are written to disk; a restart of PM2-Hawkeye is required for them to take effect. Changing an `AUTH_*` key asks you to confirm it is you first.
- **Sign-in** - passkeys, the switch that turns the password sign-in off, and the password itself (see [Passkeys](#passkeys)).
- **Alerting** - configure the alert mode, log level thresholds, and reporters.

### Reporters

#### Webhook

Sends an HTTP POST request to any URL you choose. You can attach custom request headers and build a fully custom JSON body using key/value pairs with template variables:

| Variable | Replaced with |
|---|---|
| `{logLevel}` | Detected log level (`error`, `warn`, `info`, `debug`) |
| `{log_message}` | The full log line text |
| `{process_name}` | The PM2 process name |

Variable substitution is JSON-aware: inside a quoted JSON string the value is escaped (quotes, line breaks), and as an unquoted JSON value it becomes a complete JSON string, so log lines never produce malformed payloads. A value that is not JSON at all is sent as plain text. Line breaks in header values are replaced by spaces.

A live curl preview updates in real time as you fill in the form so you can verify the exact request before saving.

#### ntfy

Sends a push notification to an [ntfy](https://ntfy.sh) topic. Configure the server URL, topic, message priority, and an optional auth token. PM2-Hawkeye sets the `Title`, `Priority`, and `Tags` headers automatically.

### Per-process mute

Open a monitored process and go to its **Manage** tab. The **Alerts** switch under **History and alerts** mutes and unmutes notifications for that process alone. The preference is stored in the database and survives restarts.

### Ignored messages

Some processes log errors you already know about and do not want to be woken up for. Under **Ignored messages**, right below the **Alerts** switch, you add patterns for that process. A log entry that matches one of them never raises an alert, it is still stored and shown under **Logs**.

A pattern matches wherever it appears in the log entry, case is ignored. `%` stands for any text, including line breaks, so a pattern can reach across the lines of one entry (a pretty printed JSON error, a stack trace). `\%` matches a percent sign. Everything else is taken literally, except that spaces at the start and end of a pattern are dropped when you add it.

| Pattern | Ignores |
|---|---|
| `Registration has not yet started` | every entry that contains this text |
| `%Registration%not%started%` | `Registration has not yet started`, `registration not started`, ... |
| `ECONNRESET%payment-api` | `ECONNRESET` followed later in the entry by `payment-api` |
| `disk usage above 90\%` | `disk usage above 90%`, but not `disk usage above 95%` |

A pattern made of nothing but `%` would ignore everything and is refused, switch alerts off instead. Matching the same text in another case counts as the same pattern, so it is kept once.

The patterns belong to the monitoring record of the process: turning monitoring off deletes them together with the stored history and the alerts switch.


---

## Deploy

PM2-Hawkeye can clone, install, build, and register new Node.js applications directly from the UI -- no manual SSH required.

### How it works

Click **New deployment** in the top bar to open the deploy form. Four fields are required (repository URL, branch, app name, start script), and the app name fills itself in from the repository URL until you edit it. Everything else is folded into collapsible option groups that show their current value on the summary line. Next to the form, a preview lists the exact steps and commands the deployment will run, updated as you type. Hit **Deploy** and PM2-Hawkeye will:

1. Run an optional pre-setup shell script (e.g. install system dependencies)
2. `git clone` the repository into a new release folder, `DEPLOY_BASE_DIR/.releases/<app-name>/<time>-<commit>` (default base: `./apps`)
3. Run the install command (`npm install`, `yarn`, or `pnpm install`)
4. Run an optional build command (e.g. `npm run build`)
5. Run an optional post-setup shell script (e.g. run database migrations)
6. Point `DEPLOY_BASE_DIR/<app-name>` at the new release, then register and start the process with PM2
7. Watch the app for 30 seconds and roll back if it does not stay up

See [Releases, shared paths and rollback](#releases-shared-paths-and-rollback) for what that means for files your app writes.

The form closes once the deployment has started, and the new app's page shows each step live in its **Deploy** tab, together with the output of every command. You can switch to another process meanwhile; the deployment keeps running on the server even if you close the page.

### Deploy form fields

**Where the code comes from** (required)

| Field | Description |
|---|---|
| Repository URL | HTTPS URL of a GitHub or GitLab repository, or an SSH URL such as `git@github.com:user/repo.git`. A private repository needs a deploy key on the server. |
| Branch | Git branch to clone and deploy from. Defaults to `master`. |
| App name | Unique PM2 process name. Alphanumeric, dashes, and underscores only. It also names the deploy folder, so it cannot change after the first deploy. |

**How to build and start it**

| Field | Description |
|---|---|
| Install command | Package manager command. Select `Skip installing` to skip dependency installation entirely. |
| Extra install flags | Appended to the install command, e.g. `--omit=dev`. |
| Build command | Optional build step, e.g. `npm run build`. Leave empty to skip it. |
| Start script | Entry point relative to the repo root, e.g. `src/server.js`. Required. |

**Options** (optional, collapsed by default)

| Group | Field | Description |
|---|---|---|
| Environment | Env file | Path to a `.env` file to load at start time: relative to the repository (e.g. `.env.production`), or an absolute path on the server, which the form can edit, see below. |
| Environment | Variables | Key/value pairs passed directly to the process. These override values from the env file. |
| Auto-deploy | Deploy automatically | Poll the branch and redeploy whenever it gets new commits. Off by default. |
| Auto-deploy | Check every | Minutes between polls, 1 to 1440. Defaults to 5. |
| Local changes on redeploy | Discard local changes without asking | When a redeploy finds modified tracked files in the running release, go on with the clean clone instead of pausing to ask. The edits stay in the old release folder. Off by default. |
| Shared paths | Files and folders every release shares | One path per line, relative to the repository, e.g. `db` or `data/uploads`. Everything the app writes at runtime belongs here, see below. |
| Health check | Health URL | Optional `http(s)` address that has to answer with 2xx within 30 seconds after a deploy, e.g. `http://127.0.0.1:3000/health`. |
| Setup scripts | Pre-setup script | Shell script that runs in `DEPLOY_BASE_DIR` before cloning. Use it to check requirements or install OS packages. |
| Setup scripts | Post-setup script | Shell script that runs in the new release after the build. Use it for migrations, file permission fixes, etc. |
| How PM2 runs it | Interpreter | Node.js interpreter path. Leave as `node` for the system default. |
| How PM2 runs it | Cluster mode | Off: one process (PM2 fork mode). On: PM2 cluster mode, several instances of a Node.js app sharing its port. See [Cluster mode](#cluster-mode). |
| How PM2 runs it | Instances | Shown with cluster mode on: how many instances run, 1 to 10. |

Two further groups cover crash recovery (auto-restart, memory limits, scheduled restarts, ready signals) and logging and file watching.

### Redeploying and editing

A process that PM2-Hawkeye deployed is marked as such in two places: a git icon and the live version next to its name in the sidebar, and a chip in its header showing the repository and branch it came from. Such a process gets a **Deploy** tab, and the chip opens it.

The version is the `version` field of the app's `package.json`, or the short commit SHA when there is none. PM2-Hawkeye records every successful deploy with its commit, version, and who started it: **Manual** (from the dashboard), **Auto** (the branch watcher), **MCP** (an AI agent), or **Rollback** (an earlier release put live again). The Metrics tab marks each deploy on the CPU chart as a dashed line labelled with its version, and shows the last three on a timeline. Deploys older than the metrics retention are purged, except the last three of each deployment. Apps deployed by an older version of PM2-Hawkeye get their live version read from disk on the first start after the update; that entry reads **Earlier**, since nobody knows who started it.

The Deploy tab shows the saved configuration (repository, branch, folder on the server, shared paths, health check, last successful deploy), the release folders on disk, the steps a redeploy runs, the auto-deploy state, and the names of the configured environment variables (never their values). From there:

- **Redeploy now** runs the saved configuration straight away, after a one-click confirmation and without opening a form. It clones the configured branch into a new release folder, installs, builds, switches the app over and restarts the PM2 process. The running app is not touched before that switch.
- **Roll back** next to an earlier release in the **Releases** card puts that release live again and restarts the app.
- **Edit configuration** opens the deploy form pre-filled. **Save** only stores the configuration without touching the running process; **Save and restart** stores it and restarts the app with it, without clone and build; **Save and redeploy** stores it and redeploys at once. Changing the repository URL or the branch therefore takes effect on the next redeploy.

While a deploy runs, the Deploy tab shows its progress: each step with its state, and the live output of every command. The run stays on screen once it has finished, successful or not, until you dismiss it; a failed run offers **Try again** and a shortcut to the configuration. If the running release has uncommitted changes to tracked files, the redeploy pauses there and asks whether to leave them behind or cancel; turn on **Discard local changes without asking** under **Local changes on redeploy** to skip that question for this deployment. A second question comes up when the running release has files the new one would not have, see below. Progress is kept in the browser only, so after a page reload a running deploy shows its new output but not what came before.

### Env file

With an absolute **Env file** path, the deploy form shows the file's content below the path and lets you edit it. Saving writes it, readable by its owner only (mode 600, through a temp file and a rename); a missing file is created along with its folder (mode 700). The form only writes the file when you changed its content. PM2 only reads the environment when it starts the app, so the change takes effect with **Save and restart** (restart with the saved env file, variables and PM2 options, followed by the same health check as a deploy, without a new release) or the next deploy. The **Restart** button in the process header keeps the environment PM2 already has.

Only a path outside the app folder can be edited this way: anything inside `DEPLOY_BASE_DIR/<app-name>` belongs to a release and would be gone after the next deploy. The file name has to be `.env`, `.env.<name>` or `<name>.env`, and PM2-Hawkeye's own `.env` is refused. A relative path keeps meaning a file from the repository and is not shown.

Agents can change the file with the `update_env_file` MCP tool (off by default, like every write tool): it sets or removes single variables and keeps comments and the other lines, under the same path rules. It never returns a value, only variable names, and the audit log records only that it was called on which deployment. With `restart: true` it starts the same restart as **Save and restart**. Turn it on only for agents you would show your secrets to: an agent that can set variables can also point the app at a server of its choosing.

### Releases, shared paths and rollback

Every deploy builds a folder of its own under `DEPLOY_BASE_DIR/.releases/<app-name>/`, named after the build time (UTC) and the short commit, e.g. `20261211-171500-69bc5c5`. The app folder `DEPLOY_BASE_DIR/<app-name>` is a symlink to the live release, and PM2 runs the app from that path. Install, build and the post-setup script all run in the new folder while the old release keeps serving; only once they went through is the link switched (atomically) and the app restarted. The three newest releases are kept, the live one always.

After the restart PM2-Hawkeye watches the app for 30 seconds. It fails the check when the process errors, stops, restarts, or disappears from PM2, and, with a **Health URL** set, when that URL never answers with 2xx in the window. A failed check switches the link back to the previous release, restarts it and deletes the failed release. The branch watcher does not try that commit again, see below.

Because every release starts as a clean clone, files the app writes next to its code would stay behind in the old release. List them under **Shared paths**: each one lives once in `DEPLOY_BASE_DIR/.shared/<app-name>/` and every release gets a symlink to it. A SQLite folder, uploads, a hand-made `.env` are typical candidates. When a path is shared for the first time, the next deploy moves it out of the running release into the shared folder and leaves a link behind, so the running app keeps its data. `node_modules` cannot be shared; each release copies it from the running one and the install only adds what changed.

As a safety net, every deploy compares the running release with the new one before the switch. Untracked or git-ignored files that only the running release has (and that are no shared path, `node_modules` excepted) make a manual deploy ask whether to leave them behind or cancel. An auto-deploy stops instead, with the list of files in its error, and the app keeps running as it is.

Apps deployed by an older version of PM2-Hawkeye still have a plain folder at `DEPLOY_BASE_DIR/<app-name>`. The first deploy after the update moves that folder into `.releases` (it stays available to roll back to) and puts the link in its place. Add the app's data folders to **Shared paths** before that deploy.

**Roll back** in the Releases card (or the `rollback_deployment` MCP tool) switches the link to an earlier release, restarts the app and runs the same health check. If that release is not healthy either, the one that was live goes back. Until the branch gets a new commit, the branch watcher leaves the rolled-back commit alone.

Deleting a process together with its deployment removes the link, all its releases and its shared paths.

#### Cluster mode

With **Cluster mode** on, PM2 runs the app as 1 to 10 instances that share one port. Deploys, **Save and restart** and rollbacks then reload the app instead of restarting it: PM2 starts a new instance for each running one and stops the old one only once the new one listens (or sent `ready`, with the ready signal on; or after the listen timeout), so the app keeps answering during a deploy. A changed number of instances is applied after the reload. PM2 cannot switch a running app between fork and cluster mode, so the first deploy or restart after turning the mode on or off deletes the process and starts it again; the app is down for that moment. Every instance is a separate process: timers, in-memory state and anything else the app does on its own run once per instance. PM2-Hawkeye still shows the app as one entry, see [How the dashboard is laid out](#how-the-dashboard-is-laid-out) for how its instances add up.

Deployments without a PM2 process are listed under **Not running** in the sidebar, tagged **Deploy failed** (the first deploy never finished), **Deploying**, or **Not in PM2** (it ran before, but the process was deleted from PM2). Selecting one opens its own page with **Deploy again**, **Edit configuration**, and **Delete deployment**.

### Auto-deploy on new commits

Every deployment can watch its own branch. Enable **Auto-deploy** in the deploy form and pick a poll interval; PM2-Hawkeye then runs `git ls-remote` against the repository on that interval and compares the branch head with the commit checked out on disk. When the branch has moved ahead, it runs exactly the same sequence as a manual redeploy: clone into a new release, install, build, post-setup script, switch, PM2 restart, health check. Progress streams over the same WebSocket, so an auto-deploy is visible live if you happen to have the app open.

Three details worth knowing:

- **Local changes are left behind.** A manual redeploy asks before it goes on without uncommitted tracked changes of the running release. An auto-deploy has nobody to ask, so it goes on with the clean clone. Do not edit deployed files in place on a watched deployment. Files only the running release has stop an auto-deploy instead, see above.
- **Failed deploys are retried, broken ones are not.** A commit counts as deployed only once its deploy went through. When an auto-deploy fails (a network hiccup during the clone, a registry outage during install), PM2-Hawkeye tries the same commit again after one poll interval, then after two, four and so on, never waiting longer than an hour. It stops once the deploy works, a newer commit arrives, or a manual deploy succeeds. The error stays on the Deploy tab until then. The retry count lives in memory, so a restart of PM2-Hawkeye starts it over. A commit that failed the health check, or would have left files behind, is not retried at all: another try would only fail the same way. Push a fix or deploy by hand.
- **Results are notified.** If a webhook or ntfy reporter is enabled under **Settings - Alerting**, each auto-deploy sends a notification with its outcome. Retries of a failed commit stay quiet until one of them succeeds. Unlike log alerts, this ignores the log-level threshold, the throttle window, and the per-process alerts toggle.

The **Manage** tab shows the current state under the repository URL: the interval, when the branch was last checked, and the last error if a poll or an auto-deploy failed. Polling uses whatever git credentials the server already has (including `GIT_SSH_COMMAND` or a `core.sshCommand` pointing at a deploy key), with prompts disabled, so a private repository without a usable key fails fast and records the error instead of hanging.

### Configuration

Set `DEPLOY_BASE_DIR` in your `.env` to control where apps are cloned:

```
DEPLOY_BASE_DIR=./apps
```

The directory is created automatically on first deploy. Use an absolute path to place apps outside the project directory. Inside it, every app has its link `<app-name>`, its releases in `.releases/<app-name>/` and its shared paths in `.shared/<app-name>/`.

---

## Backup and restore

**Settings - Backup** makes encrypted backups of your deployments and of PM2-Hawkeye's own settings, and puts them back on this server.

### What a backup holds

- **Per deployment:** its whole configuration (repository, branch, scripts, PM2 options, env vars, shared paths, health URL, auto-deploy settings), its env file when it is one the deploy form can edit (see [Env file](#env-file)), everything in its shared paths, and whether it is monitored with its alert settings. SQLite databases in a shared path are copied through SQLite's backup API, so a running app cannot leave a torn copy behind.
- **Hawkeye settings** (a checkbox of its own): the alerting settings, the MCP settings and every key of PM2-Hawkeye's `.env`, the sign-in included.

Not in a backup: the code (a restore clones the branch again and deploys its head, not the commit that was live at backup time), `node_modules`, older releases, logs and metric history, SSH deploy keys, passkeys and the password sign-in switch (they belong to the address of this server), and files that pre or post-setup scripts read from elsewhere on the server. The restore overview says so as well.

### Password

Every backup is encrypted with AES-256-GCM, the key derived from the backup password with scrypt. On the first visit the Backup page asks for it before anything else. Later it sits at the bottom of the page under **Settings**, where it can be shown, copied and changed like the MCP key; keep a copy outside the server, since a backup cannot be opened without it. A new password only applies to new backups. Old backups keep the password they were made with, and a restore asks for it when the stored one does not fit.

The password is stored in the database in plain text so the page can show it. `GET /api/alerting/settings` never returns it, and neither does any MCP tool.

### Making backups

- **By hand:** **Back up now** lists the deployments (all checked) and the Hawkeye settings, **Create backup** writes the file. It is offered as a download right away.
- **Automatic backup:** daily or weekly at a set time, every deployment plus the settings, switched on under **Settings** on the same page. A failed automatic backup sends an alert through the enabled reporters.
- **Over MCP:** the `create_backup` tool, see [Tools](#tools).

Every backup is written into the backup folder, by default `backups` next to the SQLite database, as `hawkeye-backup-<date>-<time>-<manual|auto|mcp>.hkb` (mode 600). The page lists them newest first with **Download**, **Restore** and a delete button. After each backup only the newest ones are kept, 7 unless you set another number under **Keep**. The folder can live on another disk. Inside `DEPLOY_BASE_DIR` it has to be a dot folder such as `.backups`, so it is never taken for an app.

### Restoring

Click **Restore** on a backup in the list, or **Restore from file** to upload a `.hkb` file (up to 5 GB). Opening it unpacks it into `.staging` inside the backup folder and changes nothing yet. The restore opens in place of the list, with a link back to it, and shows one card per deployment of the backup, each with a checkbox and a tag:

- **New:** the app is created and deployed.
- **Replaces the running app:** its configuration is replaced by the backup and it is redeployed. When the backup brings shared data, the running app (every instance of it) is stopped right before the switch and its current data is kept as `<path>.before-restore-<time>` next to it. If that deploy fails, the app gets its previous data, configuration and env file back.
- **Replaces a PM2 process** with this name that PM2-Hawkeye did not deploy: it is stopped and removed from PM2, then the app is deployed.

Shared data that is already on disk for a new or plain PM2 app, for example after PM2-Hawkeye lost its own database, is kept as `<path>.before-restore-<time>` as well, and the overview names it. Only the shared paths the backup brings are touched. A database shared as a single file moves together with its `-wal` and `-shm` files. An env file the restore overwrites is kept next to it as `<file>.before-restore-<time>` (mode 600).

The settings card lists what changes: alerting and MCP tool switches and the `.env` keys that change (never their values). Its tag says when PM2-Hawkeye needs a restart for them. The MCP key and its on/off switch are only taken from the backup when this server has no MCP key yet, so a restore never locks out agents that already use this server's key.

After you confirm, the settings are restored first, then the deployments one after another, each through the normal deploy with health check and rollback (shown with the trigger **Restore**). A deployment that fails does not stop the next one. Progress shows in the same view and in the Deploy tab of each app. An opened backup expires after 30 minutes, and only one backup or restore runs at a time.

Restored `.env` keys such as `PORT` or the `AUTH_*` sign-in take effect after a restart of PM2-Hawkeye (`pm2 restart pm2-hawkeye`).

A large upload takes a while. PM2-Hawkeye gives a request up to four hours. Behind nginx, raise `client_max_body_size` (for example to `5g`, the default of 1 MB refuses every real backup) and `proxy_read_timeout`, and consider `proxy_request_buffering off` so the upload streams through instead of filling the proxy's disk first.

---

## SQL Explorer

A small database client in the sidebar, below Host. Connections sit on the
left with their schemas, tables, views and columns; queries run in tabs on the
right. The tabs and their SQL stay in the browser, not on the server.

### Connections

**PostgreSQL** takes host, port, user, password and database, or a
`postgresql://` URL that fills them in, plus an SSL mode (`disable`,
`require`, `verify-full`). The database is only where it starts: the tree
lists every database on the server the user may connect to, and each query
tab picks its own in the toolbar. The password can be remembered always (stored in
PM2-Hawkeye's database in plain text, like the MCP key), until PM2-Hawkeye
restarts (kept in memory), or never (you are asked for it when needed). Use a
database user with only the rights you need.

**SQLite** points at a database file on the server. The dialog suggests the
SQLite files in the shared paths of your deployments and lets you browse the
server's folders, showing only folders and SQLite files.

### Running queries

Run (`Ctrl`/`⌘` + `Enter`) sends the statement under the cursor, or the
selection, one statement at a time. Results show up to the row limit picked in
the toolbar (500 by default, at most 10 000) and can be copied for a
spreadsheet or saved as CSV. A query stops after 30 seconds. SQLite queries run
in a worker thread, so a slow one never blocks PM2-Hawkeye.

New connections are **read only**. A statement that changes data is refused
until you turn that off in the connection's settings, and even then
PM2-Hawkeye asks before it runs one. PostgreSQL runs reads in a read only
transaction, so the database itself enforces it. Every confirmed write is
written to PM2-Hawkeye's log.

### Editing cells

Double-click a cell to change it in place. **Enter** writes it to the
database, **Shift+Enter** adds a line, **Esc** cancels. That works when the
result comes from one table and holds its primary key, as the
`SELECT * FROM ...` behind a click on a table in the tree always does.
Computed columns, joins and views stay read only, and so does every cell of a
read only connection; a double-click there says why.

Nothing is written before the new value passed a check. PostgreSQL parses it
as the column's type and refuses what does not fit. SQLite stores almost
anything in any column, so PM2-Hawkeye checks the declared type itself: whole
numbers for `INTEGER`, numbers for `REAL` and `NUMERIC`, `true`, `false`, `1`
or `0` for `BOOLEAN`, valid JSON for `JSON`. A cell that held a JSON object or
array has to stay valid JSON, whatever its column type, which covers the
settings tables that keep JSON in a `TEXT` column. The new value is written
only while the cell still holds the value the grid shows, so an edit never
overwrites a change someone made after the query ran. Every edit is written
to PM2-Hawkeye's log.

### For AI agents

The MCP server reaches the same connections. `list_databases` lists them and
shows what one holds (databases, tables, columns), `query_database` runs a
statement that only reads. Both are on by default, like every read tool.
`write_database` runs statements that change data and is off until you turn it
on. Agents only use connections saved here and never see a password, so a
connection whose password PM2-Hawkeye does not keep is out of their reach, and
a read only connection refuses their writes as well. See [Tools](#tools).

SQL connections are not part of a backup.

## MCP server

PM2-Hawkeye has a built-in [MCP](https://modelcontextprotocol.io) server, so an AI agent such as Claude Code can look at your processes, read their logs and metrics, and, if you allow it, restart processes and deploy apps. It is off until you turn it on.

### Turning it on

Open **Settings - MCP server** and switch the server on. The first time, PM2-Hawkeye creates an access key (`hk_...`). The page shows:

- **Endpoint** - `<the address you opened Hawkeye at>/mcp`
- **Access key** - masked, with a button to show it and one to copy it. **Rotate key** replaces it; clients using the old key are refused from their next request on.
- **Connect Claude Code** - a ready-to-copy command, or a `.mcp.json` entry for a single project
- **Tools** - one switch per tool. A tool that is off is not listed to agents and cannot be called. Changes apply to the next request.

The command to register Hawkeye for every project looks like this:

```bash
claude mcp add --transport http --scope user pm2-hawkeye https://hawkeye.example.com/mcp --header "Authorization: Bearer hk_..."
```

For a project, put this in `.mcp.json` and set `HAWKEYE_MCP_KEY` in the shell that starts Claude Code, so the key stays out of the repository:

```json
{
  "mcpServers": {
    "pm2-hawkeye": {
      "type": "http",
      "url": "https://hawkeye.example.com/mcp",
      "headers": { "Authorization": "Bearer ${HAWKEYE_MCP_KEY}" }
    }
  }
}
```

Check the connection with `claude mcp list`.

### Tools

Read tools are on by default. Write and destructive tools are off until you turn them on one by one.

| Tool | Kind | What it does |
|---|---|---|
| `list_processes` | read | Every PM2 app with status, CPU, memory, uptime, restarts (a cluster app once, its instances listed in it), plus host CPU/RAM/disk |
| `get_process` | read | Details and live application metrics of one process |
| `get_logs` | read | Recent log lines, filterable by level. Stored history (paged) for monitored processes, the PM2 log files otherwise |
| `get_metrics` | read | CPU, memory and application metric history of a monitored process |
| `get_host_metrics` | read | Host CPU, RAM and disk, current and history |
| `list_deployments` | read | Deployments with repo, branch, shared paths, health URL, watch state, last run, recent deploys (commit, version, trigger) and release folders. Environment variable values are never returned, only their names |
| `get_deployment_status` | read | Kind, status, stage, output tail and open question of the latest deploy, rollback or restart run |
| `list_actions` | read | Custom actions a process registered |
| `get_log_level` | read | Current log level of a process that supports it |
| `list_databases` | read | The SQL Explorer connections (never their passwords), or the databases, tables and columns of one |
| `query_database` | read | Run a statement that only reads on a SQL Explorer connection. PostgreSQL runs it in a read only transaction |
| `restart_process`, `stop_process`, `start_process` | write | PM2 lifecycle; a name acts on every instance of the app, a pm_id on that one |
| `set_monitoring` | write | Turn stored logs and metrics on or off |
| `set_log_level` | write | Change the log level of a running process |
| `trigger_action` | write | Run a custom action |
| `create_deployment` | write | Clone, install, build and start a new app (runs code) |
| `update_deployment` | write | Change fields of a deployment; env vars are merged, not replaced |
| `update_env_file` | write | Set or remove variables in the deployment's env file on the server (created if missing). Answers with variable names only, never values. `restart` applies the change right away with the health check |
| `redeploy` | write | Build a new release, switch to it and restart, with health check and rollback (runs code). `discardLocalChanges` skips the local-changes question |
| `rollback_deployment` | write | Put an earlier release live again, with the same health check |
| `confirm_deployment` | write | Answer the question of a running deploy (local changes, or files that would be left behind) |
| `create_backup` | write | Make an encrypted backup in the backup folder: everything, named deployments, or only the Hawkeye settings. Answers with file name, size and contents. Agents can create backups, never read, download or restore them |
| `delete_process` | destructive | Remove a process, optionally with its deployment and directory |
| `delete_deployment` | destructive | Delete a deployment record |
| `write_database` | destructive | Run a statement that changes data or the schema on a SQL Explorer connection that is not read only. Cannot be undone |

Deploys run in the background. The agent starts one, then follows it with `get_deployment_status`, which reads a run log the server keeps in memory for the latest run of every deployment.

### Security

The key is stored in the database in plain text so the settings page can always show it. Treat it like your password: an agent with the key can do everything the enabled tools allow, and with the deploy tools on that includes running code on the server. Over plain HTTP the key travels unencrypted, so put PM2-Hawkeye behind a reverse proxy with TLS before you connect from another machine. While the server is off, `/mcp` answers 404. Every request without a valid key is refused with 401 and logged as an error with the reason (no key, malformed header, invalid key) and the client identity, never with the key it sent. Those requests count against the same per-client rate limit as unauthenticated dashboard requests; a client over the limit gets 429, and only the moment it crosses the limit is logged, so a client that keeps guessing cannot flood the log. Every call of a write or destructive tool is logged with the client identity.

---

## Passkeys

A passkey signs in with the fingerprint, face or PIN of your device, or with your phone. Nothing can be guessed, and a fake login page cannot catch it, because the browser hands a passkey only to the site it was made for.

1. Open **Settings - Sign-in**. Every change there needs a fresh confirmation that it is you (your password, or a passkey you already have). Signing in counts as one for five minutes.
2. Click **Add a passkey** and follow the prompt of your browser or password manager.
3. Sign out and use **Sign in with a passkey** once, so you know it works.
4. Optional: turn **Password sign-in** off. Only passkeys sign in from then on, and every other session is ended. Turning it off needs a confirmation with a passkey, which proves one works on this address, and the last passkey cannot be removed while the password is off.

Browsers offer passkeys only over HTTPS (or on `localhost`), and a passkey belongs to the host name it was added on: one added at `https://hawkeye.example.com` does not work at `https://203.0.113.5`. Behind a reverse proxy, pass the original `Host` header through, or set `TRUST_PROXY=1` and send `X-Forwarded-Host` and `X-Forwarded-Proto`.

If no passkey works any more (new domain, lost device), put `AUTH_FORCE_PASSWORD_LOGIN=1` into the `.env` file on the server and restart PM2-Hawkeye. The password signs in again until you remove the line. Only someone with access to the server can do that.

The password is changed on the same page. It needs at least 12 characters and, like every `.env` change, takes effect after a restart. Restoring backup settings that would change an `AUTH_*` key asks for the same confirmation.

---

## Security

- **Passkeys** - WebAuthn sign-in with user verification; the password sign-in can be turned off, with an emergency key in `.env`
- **Fresh confirmation** - adding or removing a passkey, the password switch, a new password, any changed `AUTH_*` key and a restore that changes one need a confirmation from the last five minutes, so a stolen session cookie alone cannot take over the sign-in
- **CSRF tokens** - one-time-use tokens rotated after every state-changing request
- **Rate limiting** - sliding window plus a lockout after three failed logins; separate rate limit for unauthenticated access
- **CSP headers** - strict Content-Security-Policy including `ws:`/`wss:` for WebSockets
- **Timing-attack mitigation** - constant-time credential comparison with a minimum response delay
- **Secure cookies** - `HttpOnly`, `SameSite=Strict`, optional `Secure` flag
- **MCP access** - off by default, bearer key compared in constant time, write and destructive tools off until enabled one by one
- **Process signals** - only to processes of PM2-Hawkeye's own user, guarded against a reused PID, and logged
- **SQL Explorer** - connections are read only until you turn that off, a statement that writes still asks first, and a cell edit is written only while the cell still holds the value shown

---

## Sponsorship [![](https://img.shields.io/static/v1?label=Sponsor&message=❤&logo=GitHub&color=%23fe8e86)](https://github.com/sponsors/orangecoding)

I maintain this and other open-source projects in my free time.
If you find it useful, consider supporting the project.

---

## License

[Apache-2.0](LICENSE) - © Christian Kellner
