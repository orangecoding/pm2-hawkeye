<p align="center">
  <img src="media/readme-banner.svg" alt="pm2-hawkeye: live logs, metrics and git deploys for the PM2 apps on your server" width="100%">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D24-brightgreen?logo=node.js" alt="Node.js 24 or newer">
  <img src="https://img.shields.io/badge/pm2-%3E%3D7-2b037a" alt="PM2 7 or newer">
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="License: Apache-2.0">
  <a href="https://github.com/orangecoding/pm2-hawkeye/actions/workflows/test.yml"><img src="https://github.com/orangecoding/pm2-hawkeye/actions/workflows/test.yml/badge.svg" alt="Tests"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#what-it-does">What it does</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#guide">Guide</a> ·
  <a href="#configuration">Configuration</a>
</p>

<p align="center">
  <img src="docs/screen-process.png" alt="A process in PM2-Hawkeye: every PM2 app in the sidebar, the live log with colored levels and a stack trace kept together" width="100%">
</p>

## What it does

PM2-Hawkeye is a web dashboard that runs on the same server as PM2 and talks to its local API. Pick an app in the sidebar and you see what it's doing right now: CPU, memory, restarts, and its log as it's being written. Turn on monitoring for that app and Hawkeye keeps the history, so last night's error is still there in the morning.

| Watch | Act |
|---|---|
| A live process list with CPU, memory, uptime and restarts. stdout and stderr merged into one log, stack traces kept together. Charts for CPU, memory and every metric your app reports through tx2 or @pm2/io. An htop-like table of every process on the host. | Restart, stop and start (cluster apps one instance at a time). Run the custom actions your app registers. Switch a running app to `debug` without restarting it. Browse, query and edit PostgreSQL and SQLite databases in the SQL Explorer. |
| **Ship** | **Keep it safe** |
| Deploy a Node.js app straight from git: clone, install, build, start. Every deploy gets its own release folder, a health check and an automatic rollback, and Hawkeye can redeploy on every new commit. | Alerts through a webhook or ntfy when an app logs errors. Encrypted backups of your deployments and settings. Passkey sign-in, CSRF tokens, rate limits. An MCP server so Claude Code and other agents can help out, with only the tools you switch on. |

Hawkeye's own data (settings, deployments, stored logs and metrics) sits in SQLite, so there's nothing to set up. If your other services already live in PostgreSQL, Hawkeye can go there too: an assistant in the settings migrates every row over, and back again if you change your mind.

Everything live (the process list, stats, log lines, deploy progress) arrives over one WebSocket; only stored history is fetched over HTTP. The UI is dark and works on a phone as well.

What it doesn't do is watch other machines. Hawkeye has to run on the server it shows, as the user that owns the PM2 processes. Three servers means three Hawkeyes.

## Quick start

You need:

- Node.js 24 or newer
- PM2 7 or newer, installed globally (`npm i -g pm2@latest`). After an upgrade run `pm2 update`, so the running daemon gets replaced as well. Hawkeye won't start while the `pm2` command is missing or older than 7, or while the daemon still runs an older version, and it tells you what to do about it.
- At least one app running under PM2

> [!IMPORTANT]
> Hawkeye runs on Node.js only. Bun and Deno crash with a segmentation fault in the native SQLite addon (`better-sqlite3`). Watch out for `bun run` and `bun start`: they replace `node` in the `package.json` scripts with Bun itself, so `bun start` does not start the server on Node.js. Use `npm start`, or build with any package manager and start the server with `node lib/transport/server.js`. On an unsupported runtime, or a Node.js older than 24, startup stops with a message that says why.

### 1. Clone and install

```bash
git clone https://github.com/orangecoding/pm2-hawkeye.git
cd pm2-hawkeye
yarn install
```

### 2. Set a password

```bash
cp .env.example .env
```

Generate a salt and a hash for your password, then paste the two lines this prints into `.env`:

```bash
node -e "
  const crypto = require('crypto');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync('YOUR_PASSWORD', Buffer.from(salt,'hex'), 64).toString('hex');
  console.log('AUTH_PASSWORD_SALT=' + salt);
  console.log('AUTH_PASSWORD_HASH=' + hash);
"
```

The username is `admin` unless you set `AUTH_USERNAME`. Once you're in you can add a passkey and turn the password off, see [Passkeys](#passkeys).

### 3. Start it

```bash
npm start
```

That builds the frontend and starts the server. Open http://localhost:3030.

### 4. Keep it running under PM2

On a real server, let PM2 look after Hawkeye too. It gets restarted when it crashes and comes back after a reboot along with everything else in `pm2 startup`:

```bash
npm run build
pm2 start lib/transport/server.js --name pm2-hawkeye
pm2 save
```

> [!TIP]
> Start your own apps with `--time`. Hawkeye merges stdout and stderr and sorts the lines by the timestamp PM2 puts in front of each one. Without it there's nothing to sort by, and error lines always end up after info lines.
> ```bash
> pm2 start app.js --name my-app --time
> ```
> In an `ecosystem.config.js` that's `time: true`.

## Screenshots

| Host | A process with its live log |
|---|---|
| ![The Host page with the attention list, host charts and the live table of system processes](docs/screen-host.png) | ![A process with its live log, levels colored, a stack trace kept together](docs/screen-process.png) |

| SQL Explorer | Sign-in |
|---|---|
| ![The SQL Explorer with a table open and one cell being edited in place](docs/screen-sql.png) | ![The sign-in page](docs/screen-login.jpg) |

| Migrating to PostgreSQL | Checking the target |
|---|---|
| ![The migration assistant copying 1.5 million rows to PostgreSQL, table by table](docs/screen-migration.png) | ![The check step: server reachable, PostgreSQL 17, and the offer to create a dedicated user](docs/screen-migration-check.png) |

## Guide

The rest of this file is reference. Jump to what you need:

- [The dashboard](#the-dashboard): pages, tabs, cluster apps, settings, the host process table
- [Live or monitored](#live-or-monitored): what Hawkeye stores, and for how long
- [Alerts](#alerts): webhook and ntfy, muting, ignore patterns
- [Deploy](#deploy): releases, shared paths, rollback, cluster mode, auto-deploy
- [Backup and restore](#backup-and-restore): encrypted `.hkb` files
- [SQL Explorer](#sql-explorer): PostgreSQL and SQLite in the browser
- [MCP server](#mcp-server): tools for Claude Code and other agents
- [Passkeys](#passkeys): signing in without a password
- [Talking to your app](#talking-to-your-app): custom actions, custom metrics, the log level
- [Database](#database): SQLite or PostgreSQL, and migrating between them
- [Configuration](#configuration): every `.env` key
- [Updating](#updating), [Development](#development), [Security](#security)

## The dashboard

One idea runs through the UI: pick something, then act on it.

With nothing selected you're on the **Host** page. At the top is a "Needs attention" list (errored processes, failed or waiting deployments, a host running low on CPU, RAM or disk), below it the host's CPU, RAM and disk charts, then a live table of every process on the machine. The Host entry at the top of the sidebar, the logo and the host readout in the top bar all bring you back here. The [SQL Explorer](#sql-explorer) sits right below Host in the sidebar.

The button left of the logo folds the sidebar into a narrow rail of icons. The browser remembers that.

Pick a process in the sidebar and work on it in its tabs. Every per-process function lives in exactly one of them:

| Tab | What's in it |
|---|---|
| **Logs** | stdout and stderr merged, level filters, search, pause, copy, download |
| **Metrics** | CPU and memory history (host CPU next to it for comparison, deploys marked on the CPU chart), a timeline of the last three deploys if Hawkeye deployed the app, and the app's own tx2 / @pm2/io metrics |
| **Deploy** | Only for apps Hawkeye deployed: the saved configuration, **Redeploy now**, **Edit configuration**, and the live progress of a running deploy |
| **Manage** | Monitoring, alerts for this process, log level, custom actions, delete |

**Restart** and **Stop**/**Start** sit in the process header (Restart and Stop ask once before they act), next to a live strip of CPU, memory, restarts and uptime that stays visible on every tab. The cpu and mem readouts in that strip are shortcuts: a click opens the Metrics tab, scrolled to that chart. They never draw a chart themselves, so each chart still lives in one place only. Hover a chart, or focus it and use the arrow keys, to read the exact values at any point in time.

Process charts show the last 180 stored samples. A sample is only stored when its value changed, so a quiet process reaches further back. Host charts cover the whole retention window (`METRICS_RETENTION_MS`, 24 hours by default), averaged into five-minute buckets.

### Cluster apps

An app PM2 runs in cluster mode is one entry in the sidebar, however many instances it has. `×3` next to the name says how many; `2/3` in amber means only some of them are running. Its page treats the instances as one app:

- CPU, memory and restarts are added up.
- tx2 / @pm2/io metrics are combined the way each metric declares (`agg_type`: sum, average, min or max, and the average when it names none).
- The Logs tab merges the output of every instance.
- The Metrics tab lists each instance live (pid, CPU, memory, restarts, uptime) above the charts.

Restart, Stop/Start, the log level, custom actions and Delete act on every instance. Restart goes through them one after another, so the others keep answering meanwhile.

### Settings

The gear icon in the top bar opens the settings. Six pages:

| Page | What you set there |
|---|---|
| **General** | Your `.env` values, grouped by concern (server, sign-in, brute-force protection, retention, deployments), with the raw key under each field. Changes are written to disk and take effect after a restart of Hawkeye. Changing an `AUTH_*` key asks you to confirm it's you first. |
| **Sign-in** | Passkeys, the switch that turns the password sign-in off, and the password itself. See [Passkeys](#passkeys). |
| **Alerting** | Alert mode, log levels and reporters. See [Alerts](#alerts). |
| **MCP server** | The switch, the access key and one switch per tool. See [MCP server](#mcp-server). |
| **Backup** | Backups, restores and the backup schedule. See [Backup and restore](#backup-and-restore). |
| **Database** | Which database Hawkeye runs on, and the assistant that migrates everything to the other one. See [Database](#database). |

### System processes

The table under the host charts lists every process on the machine, the way htop does: PID, user, CPU and memory, resident size, state, CPU time and the command line. It updates every two seconds while the Host page is open, and none of it is stored. **Pause** stops the updates, the filter matches PID, user, command and PM2 name, and clicking a column header sorts by it. PM2 apps carry a tag that opens them, and Hawkeye itself and the PM2 daemon are marked as such.

**Kill** asks first and sends SIGTERM, or SIGKILL as the harder choice. That only works for processes of the user Hawkeye runs as (root may signal all of them); for the rest the button is disabled. A process that ended in the meantime, or whose PID now belongs to a different process, is left alone. Every signal sent is written to Hawkeye's log.

Linux reads `/proc`, macOS and the BSDs ask `ps`. Windows isn't supported.

## Live or monitored

Each process is in one of two modes.

Live only is the default. You see CPU, memory and the log stream in real time, but nothing is saved. Leave the page and the history is gone; come back and it starts from scratch.

Monitored keeps it. Click **Turn on** next to **Store logs and metrics** in the Manage tab (or **Turn on monitoring** in the Metrics tab). From then on Hawkeye

- samples CPU and memory every 20 seconds and keeps that history (24 hours by default),
- samples every [custom metric](#custom-metrics) the process reports, on the same schedule and retention,
- stores incoming log lines (14 days by default),
- charts CPU and memory over time in the Metrics tab,
- and backfills the last log entries from the PM2 log files when you turn it on.

Monitoring survives restarts of Hawkeye. You can turn it off any time, which deletes all stored history of that process.

## Alerts

Hawkeye can send you a notification whenever a monitored process logs something at a level you picked, for example every time an error is written to stderr. Set it up under **Settings › Alerting**: choose the levels, the mode and at least one reporter. The same message won't alert you more than three times in ten minutes.

<details>
<summary>How Hawkeye decides whether a log line sends an alert</summary>

Every line from a monitored process goes through these steps, in order:

1. Hawkeye looks for a severity prefix (`ERROR`, `WARN`, `INFO`, `DEBUG`). A line on stderr without one counts as `error`.
2. If that level isn't one you selected in Settings, the line is dropped without a word.
3. If alerts are switched off for that process in its Manage tab, nothing is sent.
4. If the log entry matches one of the process's [ignore patterns](#ignored-messages), nothing is sent. An ignored entry doesn't start a throttle window either.
5. The same message from the same process alerts at most 3 times within 10 minutes, in both modes. Numbers and hex ids are left out of the comparison, so entries that only differ in a timestamp, an IP address, a port or an id count as the same message. The copies after the third are still stored and shown under Logs. An alert no reporter accepted doesn't count.
6. In throttle mode, a second alert for the same process waits until the cool-down window you set has passed. In every-match mode each qualifying line sends one, apart from the repeats above.
7. All enabled reporters are called at the same time. One that fails doesn't hold up the others.

</details>

### Reporters

#### Webhook

An HTTP POST to any URL you choose. You can add request headers and build a JSON body from key/value pairs, with these placeholders:

| Placeholder | Replaced with |
|---|---|
| `{logLevel}` | The detected level (`error`, `warn`, `info`, `debug`) |
| `{log_message}` | The full log line |
| `{process_name}` | The PM2 process name |

The substitution knows about JSON. Inside a quoted JSON string the value gets escaped (quotes, line breaks); as an unquoted JSON value it becomes a complete JSON string. A log line can't break the payload that way. A value that isn't JSON at all goes out as plain text, and line breaks in header values turn into spaces.

While you fill in the form, a curl preview shows the exact request before you save.

#### ntfy

A push notification to an [ntfy](https://ntfy.sh) topic. You set the server URL, the topic, the priority and an optional auth token; Hawkeye fills in the `Title`, `Priority` and `Tags` headers.

### Muting one process

Open a monitored process and go to its Manage tab. The **Alerts** switch under **History and alerts** mutes and unmutes notifications for that process alone. The setting is stored in the database and survives restarts.

### Ignored messages

Some processes log errors you already know about and don't want to be woken up for. Under **Ignored messages**, right below the **Alerts** switch, you add patterns for that process. An entry that matches one of them never raises an alert, but it's still stored and shown under Logs.

A pattern matches wherever it appears in the log entry, and case doesn't matter. `%` stands for any text, line breaks included, so one pattern can reach across the lines of an entry (a pretty printed JSON error, a stack trace). `\%` matches a percent sign. Everything else is taken literally, except that spaces at the start and end are dropped when you add the pattern.

| Pattern | Ignores |
|---|---|
| `Registration has not yet started` | every entry that contains this text |
| `%Registration%not%started%` | `Registration has not yet started`, `registration not started`, ... |
| `ECONNRESET%payment-api` | `ECONNRESET` followed later in the entry by `payment-api` |
| `disk usage above 90\%` | `disk usage above 90%`, but not `disk usage above 95%` |

A pattern made of nothing but `%` would ignore everything, so it's refused; switch alerts off instead. The same text in another case counts as the same pattern and is kept once.

Patterns belong to the monitoring record of the process. Turning monitoring off deletes them, together with the stored history and the alerts switch.

## Deploy

Hawkeye can clone, install, build and start Node.js apps right from the UI. No SSH session needed.

### A first deploy

Click **New deployment** in the top bar. Four fields are required: repository URL, branch, app name and start script. The app name fills itself in from the repository URL until you edit it. Everything else is folded into option groups that show their current value in the summary line. Next to the form, a preview lists the exact steps and commands the deploy will run, and it updates as you type.

Hit **Deploy** and Hawkeye

1. runs the optional pre-setup script (to install system packages, say),
2. clones the repository into a new release folder, `DEPLOY_BASE_DIR/.releases/<app-name>/<time>-<commit>` (the base is `./apps` by default),
3. runs the install command (`npm install`, `yarn` or `pnpm install`),
4. runs the optional build command, e.g. `npm run build`,
5. runs the optional post-setup script (database migrations, for example),
6. points `DEPLOY_BASE_DIR/<app-name>` at the new release, then registers and starts the process in PM2,
7. and watches the app for 30 seconds, rolling back if it doesn't stay up.

What this means for files your app writes is explained in [Releases, shared paths and rollback](#releases-shared-paths-and-rollback).

The form closes once the deploy has started. The new app's page shows every step live in its Deploy tab, with the output of each command. You can switch to another process in the meantime; the deploy keeps running on the server even if you close the page.

<details>
<summary>All fields of the deploy form</summary>

**Where the code comes from** (required)

| Field | Description |
|---|---|
| Repository URL | HTTPS URL of a GitHub or GitLab repository, or an SSH URL such as `git@github.com:user/repo.git`. A private repository needs a deploy key on the server. |
| Branch | The git branch to clone and deploy. Defaults to `master`. |
| App name | Unique PM2 process name. Letters, digits, dashes and underscores only. It also names the deploy folder, so it can't change after the first deploy. |

**How to build and start it**

| Field | Description |
|---|---|
| Install command | The package manager command. `Skip installing` skips installing dependencies entirely. |
| Extra install flags | Appended to the install command, e.g. `--omit=dev`. |
| Build command | Optional build step, e.g. `npm run build`. Leave it empty to skip it. |
| Start script | Entry point relative to the repository root, e.g. `src/server.js`. Required. |

**Options** (optional, folded by default)

| Group | Field | Description |
|---|---|---|
| Environment | Env file | Path to a `.env` file loaded at start: relative to the repository (e.g. `.env.production`), or an absolute path on the server, which the form can edit (see [Env file](#env-file)). |
| Environment | Variables | Key/value pairs passed straight to the process. They override values from the env file. |
| Auto-deploy | Deploy automatically | Poll the branch and redeploy whenever it gets new commits. Off by default. |
| Auto-deploy | Check every | Minutes between polls, 1 to 1440. Defaults to 5. |
| Local changes on redeploy | Discard local changes without asking | When a redeploy finds modified tracked files in the running release, go on with the clean clone instead of stopping to ask. The edits stay behind in the old release folder. Off by default. |
| Shared paths | Files and folders every release shares | One path per line, relative to the repository, e.g. `db` or `data/uploads`. Everything the app writes at runtime belongs here, see below. |
| Health check | Health URL | Optional `http(s)` address that has to answer with 2xx within 30 seconds after a deploy, e.g. `http://127.0.0.1:3000/health`. |
| Setup scripts | Pre-setup script | Shell script that runs in `DEPLOY_BASE_DIR` before cloning. Use it to check requirements or install OS packages. |
| Setup scripts | Post-setup script | Shell script that runs in the new release after the build. Use it for migrations, file permissions and the like. |
| How PM2 runs it | Interpreter | Path of the Node.js interpreter. Leave it at `node` for the system default. |
| How PM2 runs it | Cluster mode | Off: one process (PM2 fork mode). On: PM2 cluster mode, several instances of a Node.js app sharing its port. See [Cluster mode](#cluster-mode). |
| How PM2 runs it | Instances | Shown with cluster mode on: how many instances run, 1 to 10. |

Two more groups cover crash recovery (auto-restart, memory limits, scheduled restarts, ready signals) and logging and file watching.

</details>

### Redeploying and editing

A process Hawkeye deployed is marked in two places: a git icon and the live version next to its name in the sidebar, and a chip in its header with the repository and branch it came from. Such a process has a Deploy tab, and the chip opens it.

The version is the `version` field of the app's `package.json`, or the short commit SHA when there's none. Hawkeye records every successful deploy with its commit, its version and who started it: **Manual** (from the dashboard), **Auto** (the branch watcher), **MCP** (an AI agent) or **Rollback** (an earlier release put live again). The Metrics tab marks each deploy on the CPU chart as a dashed line labelled with its version, and shows the last three on a timeline. Deploys older than the metrics retention are purged, except the last three of each deployment. Apps deployed by an older version of Hawkeye get their live version read from disk on the first start after the update; that entry says **Earlier**, since nobody knows who started it.

The Deploy tab shows the saved configuration (repository, branch, folder on the server, shared paths, health check, last successful deploy), the release folders on disk, the steps a redeploy runs, the auto-deploy state, and the names of the configured environment variables, never their values. From there:

- **Redeploy now** runs the saved configuration straight away, after a one-click confirmation and without opening a form. It clones the configured branch into a new release folder, installs, builds, switches the app over and restarts the PM2 process. The running app isn't touched before that switch.
- **Roll back**, next to an earlier release in the **Releases** card, puts that release live again and restarts the app.
- **Edit configuration** opens the deploy form filled in. **Save** only stores the configuration and leaves the running process alone. **Save and restart** stores it and restarts the app with it, without clone and build. **Save and redeploy** stores it and redeploys right away. A changed repository URL or branch therefore takes effect with the next redeploy.

While a deploy runs, the Deploy tab shows its progress: each step with its state, and the live output of every command. The run stays on screen after it finished, successful or not, until you dismiss it. A failed run offers **Try again** and a shortcut to the configuration.

If the running release has uncommitted changes to tracked files, the redeploy stops there and asks whether to leave them behind or cancel. Turn on **Discard local changes without asking** under **Local changes on redeploy** to skip that question for this deployment. A second question comes up when the running release has files the new one wouldn't have, see [Releases, shared paths and rollback](#releases-shared-paths-and-rollback). Progress is only kept in the browser, so after a page reload a running deploy shows its new output but not what came before.

Deployments without a PM2 process are listed under **Not running** in the sidebar, tagged **Deploy failed** (the first deploy never finished), **Deploying**, or **Not in PM2** (it ran once, but the process was deleted from PM2). Selecting one opens its own page with **Deploy again**, **Edit configuration** and **Delete deployment**.

### Env file

With an absolute **Env file** path, the deploy form shows the file's content under the path and lets you edit it. Saving writes it readable by its owner only (mode 600, through a temp file and a rename); a missing file is created together with its folder (mode 700). The form only writes the file when you actually changed it.

PM2 reads the environment only when it starts the app, so a change takes effect with **Save and restart** or with the next deploy. **Save and restart** restarts with the saved env file, variables and PM2 options and runs the same health check as a deploy, without building a new release. The **Restart** button in the process header keeps the environment PM2 already has.

After a restart of the server or of PM2 itself, PM2 doesn't read the env file either. It brings the apps back from its last saved process list. Hawkeye therefore saves that list (like `pm2 save`) after every successful deploy, **Save and restart** and rollback. The list covers all apps PM2 runs at that moment, not only the deployed one.

Only a path outside the app folder can be edited this way. Anything inside `DEPLOY_BASE_DIR/<app-name>` belongs to a release and would be gone after the next deploy. The file has to be named `.env`, `.env.<name>` or `<name>.env`, and Hawkeye's own `.env` is refused. A relative path still means a file from the repository and isn't shown.

Agents can change the file with the `update_env_file` MCP tool (off by default, like every write tool). It sets or removes single variables and keeps comments and all other lines, under the same path rules. It never returns a value, only variable names, and the audit log only records that it was called and on which deployment. With `restart: true` it starts the same restart as **Save and restart**. Only turn it on for agents you'd show your secrets to: an agent that can set variables can also point the app at a server of its choosing.

### Releases, shared paths and rollback

Every deploy builds its own folder under `DEPLOY_BASE_DIR/.releases/<app-name>/`, named after the build time (UTC) and the short commit, e.g. `20261211-171500-69bc5c5`. The app folder `DEPLOY_BASE_DIR/<app-name>` is a symlink to the live release, and PM2 runs the app from that path. Install, build and the post-setup script all run in the new folder while the old release keeps serving. Only once they went through is the link switched (atomically) and the app restarted. The three newest releases are kept, the live one always.

After the restart Hawkeye watches the app for 30 seconds. The check fails when the process errors, stops, restarts or disappears from PM2, and, with a **Health URL** set, when that URL never answers with 2xx in that window. A failed check switches the link back to the previous release, restarts it and deletes the failed release. The branch watcher won't try that commit again, see [Auto-deploy](#auto-deploy-on-new-commits).

Because every release starts as a clean clone, files the app writes next to its code would stay behind in the old release. List them under **Shared paths**. Each one then lives once in `DEPLOY_BASE_DIR/.shared/<app-name>/`, and every release gets a symlink to it. A SQLite folder, uploads or a hand-made `.env` are typical candidates. When a path is shared for the first time, the next deploy moves it out of the running release into the shared folder and leaves a link behind, so the running app keeps its data. `node_modules` can't be shared; each release copies it from the running one, and the install only adds what changed.

As a safety net, every deploy compares the running release with the new one before the switch. Untracked or git-ignored files that only the running release has (and that aren't a shared path, `node_modules` excepted) make a manual deploy ask whether to leave them behind or cancel. An auto-deploy stops instead, with the list of files in its error, and the app keeps running as it is.

Apps deployed by an older version of Hawkeye still have a plain folder at `DEPLOY_BASE_DIR/<app-name>`. The first deploy after the update moves that folder into `.releases` (it stays there to roll back to) and puts the link in its place. Add the app's data folders to **Shared paths** before that deploy.

**Roll back** in the Releases card (or the `rollback_deployment` MCP tool) switches the link to an earlier release, restarts the app and runs the same health check. If that release isn't healthy either, the one that was live goes back. Until the branch gets a new commit, the branch watcher leaves the rolled-back commit alone.

Deleting a process together with its deployment removes the link, all its releases and its shared paths.

### Cluster mode

With **Cluster mode** on, PM2 runs the app as 1 to 10 instances sharing one port. Deploys, **Save and restart** and rollbacks then reload the app instead of restarting it. PM2 starts a new instance for each running one and stops the old one only once the new one listens (or sent `ready`, with the ready signal on; or after the listen timeout), so the app keeps answering during a deploy. A changed number of instances is applied after the reload.

PM2 can't switch a running app between fork and cluster mode. So the first deploy or restart after you turn the mode on or off deletes the process and starts it again, and the app is down for that moment. Keep in mind that every instance is a separate process: timers, in-memory state and anything else the app does on its own runs once per instance. Hawkeye still shows the app as one entry, see [Cluster apps](#cluster-apps) for how its instances add up.

### Auto-deploy on new commits

Every deployment can watch its own branch. Turn on **Auto-deploy** in the deploy form and pick a poll interval. Hawkeye then runs `git ls-remote` against the repository on that interval and compares the branch head with the commit checked out on disk. When the branch has moved on, it runs exactly what a manual redeploy runs: clone into a new release, install, build, post-setup script, switch, PM2 restart, health check. Progress streams over the same WebSocket, so if you happen to have the app open you can watch it.

Three things worth knowing:

- Local changes are left behind. A manual redeploy asks before it goes on without uncommitted tracked changes of the running release. An auto-deploy has nobody to ask, so it just goes on with the clean clone. Don't edit deployed files in place on a watched deployment. Files that only the running release has stop an auto-deploy instead, see above.
- Failed deploys are retried, broken ones aren't. A commit only counts as deployed once its deploy went through. When an auto-deploy fails (a network hiccup during the clone, a registry outage during install), Hawkeye tries the same commit again after one poll interval, then after two, four and so on, never waiting longer than an hour. It stops when the deploy works, a newer commit arrives or a manual deploy succeeds, and the error stays on the Deploy tab until then. The retry count lives in memory, so a restart of Hawkeye starts it over. A commit that failed the health check, or would have left files behind, isn't retried at all; it would only fail the same way again. Push a fix or deploy by hand.
- You hear about the result. With a webhook or ntfy reporter enabled under **Settings › Alerting**, each auto-deploy sends a notification with its outcome. Retries of a failed commit stay quiet until one succeeds. Unlike log alerts, this ignores the log-level threshold, the throttle window and the per-process alerts switch.

The Manage tab shows the current state under the repository URL: the interval, when the branch was last checked, and the last error if a poll or an auto-deploy failed. Polling uses whatever git credentials the server already has (`GIT_SSH_COMMAND` or a `core.sshCommand` pointing at a deploy key included), with prompts turned off. A private repository without a usable key fails fast and records the error instead of hanging.

### Where apps live on disk

`DEPLOY_BASE_DIR` in your `.env` decides where apps are cloned:

```
DEPLOY_BASE_DIR=./apps
```

The folder is created on the first deploy. Use an absolute path to keep apps outside the project directory. Inside it, every app has its link `<app-name>`, its releases in `.releases/<app-name>/` and its shared paths in `.shared/<app-name>/`.

## Backup and restore

**Settings › Backup** makes encrypted backups of your deployments and of Hawkeye's own settings, and puts them back on this server.

### What a backup holds

For each deployment: its whole configuration (repository, branch, scripts, PM2 options, env vars, shared paths, health URL, auto-deploy settings), its env file if it's one the deploy form can edit (see [Env file](#env-file)), everything in its shared paths, and whether it's monitored, with its alert settings. SQLite databases in a shared path are copied through SQLite's backup API, so a running app can't leave a torn copy behind.

The Hawkeye settings have a checkbox of their own. They cover the alerting settings, the MCP settings and every key of Hawkeye's `.env`, the sign-in included.

Not in a backup: the code (a restore clones the branch again and deploys its head, not the commit that was live at backup time), `node_modules`, older releases, logs and metric history, SSH deploy keys, passkeys and the password sign-in switch (both belong to this server's address), and files that pre or post-setup scripts read from elsewhere on the server. The restore overview says so too.

### Password

Every backup is encrypted with AES-256-GCM, with a key derived from the backup password through scrypt. On your first visit the Backup page asks for that password before anything else. After that it sits at the bottom of the page under **Settings**, where you can show, copy and change it like the MCP key. Keep a copy somewhere other than this server: without it a backup can't be opened. A new password only applies to new backups. Old ones keep the password they were made with, and a restore asks for it when the stored one doesn't fit.

The password is stored in the database in plain text so the page can show it. `GET /api/alerting/settings` never returns it, and no MCP tool does either.

### Making backups

There are three ways. By hand: **Back up now** lists the deployments (all checked) and the Hawkeye settings, and **Create backup** writes the file and offers it as a download right away. Automatically: daily or weekly at a set time, all deployments plus the settings, switched on under **Settings** on the same page; a failed automatic backup sends an alert through the enabled reporters. Or by an agent, with the `create_backup` MCP tool (see [Tools](#tools)).

Every backup goes into the backup folder, by default `backups` next to the SQLite database, as `hawkeye-backup-<date>-<time>-<manual|auto|mcp>.hkb` (mode 600). The page lists them newest first with **Download**, **Restore** and a delete button. After each backup only the newest ones are kept: 7, unless you set another number under **Keep**. The folder can live on another disk. Inside `DEPLOY_BASE_DIR` it has to be a dot folder such as `.backups`, so it's never mistaken for an app.

### Restoring

Click **Restore** on a backup in the list, or **Restore from file** to upload a `.hkb` file (up to 5 GB). Opening it unpacks it into `.staging` inside the backup folder and changes nothing yet. The restore view replaces the list (with a link back) and shows one card per deployment in the backup, each with a checkbox and a tag:

| Tag | What happens |
|---|---|
| **New** | The app is created and deployed. |
| **Replaces the running app** | Its configuration is replaced by the one in the backup and it's redeployed. When the backup brings shared data, the running app (every instance of it) is stopped right before the switch, and its current data is kept next to it as `<path>.before-restore-<time>`. If that deploy fails, the app gets its previous data, configuration and env file back. |
| **Replaces a PM2 process** | A PM2 process with this name exists that Hawkeye didn't deploy. It's stopped and removed from PM2, then the app is deployed. |

Shared data already on disk for a new or plain PM2 app (after Hawkeye lost its own database, for example) is kept as `<path>.before-restore-<time>` as well, and the overview names it. Only the shared paths the backup brings are touched. A database shared as a single file moves together with its `-wal` and `-shm` files. An env file the restore overwrites is kept next to it as `<file>.before-restore-<time>` (mode 600).

The settings card lists what changes: alerting and MCP tool switches, and the `.env` keys that change (never their values). Its tag says when Hawkeye needs a restart for them. The MCP key and its on/off switch are only taken from the backup when this server has no MCP key yet, so a restore never locks out agents that already use this server's key.

Once you confirm, the settings are restored first, then the deployments one after another. Each goes through the normal deploy, with health check and rollback, and shows up with the trigger **Restore**. A deployment that fails doesn't stop the next one. Progress shows in the same view and in the Deploy tab of each app. An opened backup expires after 30 minutes, and only one backup or restore runs at a time.

Restored `.env` keys such as `PORT` or the `AUTH_*` sign-in take effect after a restart of Hawkeye (`pm2 restart pm2-hawkeye`).

A big upload takes a while; Hawkeye gives a request up to four hours. Behind nginx, raise `client_max_body_size` (to `5g`, for example; the default of 1 MB refuses every real backup) and `proxy_read_timeout`, and think about `proxy_request_buffering off`, so the upload streams through instead of filling the proxy's disk first.

## SQL Explorer

A small database client in the sidebar, right below Host. Connections are on the left with their schemas, tables, views and columns; queries run in tabs on the right. The tabs and their SQL stay in your browser, not on the server.

### Connections

PostgreSQL takes host, port, user, password and database, or a `postgresql://` URL that fills those in, plus an SSL mode (`disable`, `require`, `verify-full`). The database is just where it starts: the tree lists every database on the server the user may connect to, and each query tab picks its own in the toolbar. The password can be remembered always (stored in Hawkeye's database in plain text, like the MCP key), until Hawkeye restarts (kept in memory), or never (you're asked for it when it's needed). Use a database user with only the rights you need.

SQLite points at a database file on the server. The dialog suggests the SQLite files in the shared paths of your deployments and lets you browse the server's folders, showing only folders and SQLite files.

### Running queries

Run (`Ctrl`/`⌘` + `Enter`) sends the statement under the cursor, or the selection, one statement at a time. Results show up to the row limit set in the toolbar (500 by default, at most 10 000), and you can copy them into a spreadsheet or save them as CSV. A query stops after 30 seconds. SQLite queries run in a worker thread, so a slow one never blocks Hawkeye.

New connections are read only. A statement that changes data is refused until you turn that off in the connection's settings, and even then Hawkeye asks before it runs one. PostgreSQL runs reads in a read only transaction, so the database itself enforces it. Every confirmed write goes into Hawkeye's log.

### Editing cells

Double-click a cell to change it in place. **Enter** writes it to the database, **Shift+Enter** adds a line, **Esc** cancels. This works when the result comes from one table and includes its primary key, which the `SELECT * FROM ...` behind a click on a table in the tree always does. Computed columns, joins and views stay read only, and so does every cell of a read only connection; a double-click there tells you why.

Nothing is written before the new value passed a check. PostgreSQL parses it as the column's type and refuses what doesn't fit. SQLite stores almost anything in any column, so Hawkeye checks the declared type itself: whole numbers for `INTEGER`, numbers for `REAL` and `NUMERIC`, `true`, `false`, `1` or `0` for `BOOLEAN`, valid JSON for `JSON`. A cell that held a JSON object or array has to stay valid JSON whatever its column type, which covers the settings tables that keep JSON in a `TEXT` column.

The new value is only written while the cell still holds the value the grid shows, so an edit never overwrites a change someone made after your query ran. Every edit goes into Hawkeye's log.

### For AI agents

The MCP server can reach the same connections. `list_databases` lists them and shows what one holds (databases, tables, columns); `query_database` runs a statement that only reads. Both are on by default, like every read tool. `write_database` runs statements that change data and stays off until you turn it on. Agents only use connections saved here and never see a password. A connection whose password Hawkeye doesn't keep is out of their reach, and a read only connection refuses their writes too. See [Tools](#tools).

SQL connections aren't part of a backup.

## MCP server

Hawkeye has a built-in [MCP](https://modelcontextprotocol.io) server. With it, an AI agent such as Claude Code can look at your processes, read their logs and metrics and, if you allow it, restart processes and deploy apps. It's off until you turn it on.

### Turning it on

Open **Settings › MCP server** and switch the server on. The first time, Hawkeye creates an access key (`hk_...`). The page then shows:

| On the page | What it is |
|---|---|
| **Endpoint** | `<the address you opened Hawkeye at>/mcp` |
| **Access key** | Masked, with a button to show it and one to copy it. **Rotate key** replaces it; clients still using the old key are refused from their next request on. |
| **Connect Claude Code** | A ready-to-copy command, or a `.mcp.json` entry for a single project |
| **Tools** | One switch per tool. A tool that's off isn't listed to agents and can't be called. Changes apply to the next request. |

Registering Hawkeye for all your projects looks like this:

```bash
claude mcp add --transport http --scope user pm2-hawkeye https://hawkeye.example.com/mcp --header "Authorization: Bearer hk_..."
```

For a single project, put this in `.mcp.json` and set `HAWKEYE_MCP_KEY` in the shell that starts Claude Code, which keeps the key out of the repository:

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

`claude mcp list` tells you whether the connection works.

### Tools

Read tools are on by default. Write and destructive tools stay off until you turn them on, one by one.

| Tool | Kind | What it does |
|---|---|---|
| `list_processes` | read | Every PM2 app with status, CPU, memory, uptime, restarts (a cluster app once, with its instances listed in it), plus host CPU/RAM/disk |
| `get_process` | read | Details and live application metrics of one process |
| `get_logs` | read | Recent log lines, filterable by level. Stored history (paged) for monitored processes, the PM2 log files otherwise |
| `get_metrics` | read | CPU, memory and application metric history of a monitored process |
| `get_host_metrics` | read | Host CPU, RAM and disk, current and history |
| `list_deployments` | read | Deployments with repo, branch, shared paths, health URL, watch state, last run, recent deploys (commit, version, trigger) and release folders. Never the values of environment variables, only their names |
| `get_deployment_status` | read | Kind, status, stage, output tail and open question of the latest deploy, rollback or restart run |
| `list_actions` | read | The custom actions a process registered |
| `get_log_level` | read | Current log level of a process that supports it |
| `list_databases` | read | The SQL Explorer connections (never their passwords), or the databases, tables and columns of one |
| `query_database` | read | Run a statement that only reads on a SQL Explorer connection. PostgreSQL runs it in a read only transaction |
| `restart_process`, `stop_process`, `start_process` | write | PM2 lifecycle; a name acts on every instance of the app, a pm_id on that one |
| `set_monitoring` | write | Turn stored logs and metrics on or off |
| `set_log_level` | write | Change the log level of a running process |
| `trigger_action` | write | Run a custom action |
| `create_deployment` | write | Clone, install, build and start a new app (runs code) |
| `update_deployment` | write | Change fields of a deployment; env vars are merged, not replaced |
| `update_env_file` | write | Set or remove variables in the deployment's env file on the server (created if missing). Answers with variable names only, never values. `restart` applies the change right away, with the health check |
| `redeploy` | write | Build a new release, switch to it and restart, with health check and rollback (runs code). `discardLocalChanges` skips the local-changes question |
| `rollback_deployment` | write | Put an earlier release live again, with the same health check |
| `confirm_deployment` | write | Answer the question of a running deploy (local changes, or files that would be left behind) |
| `create_backup` | write | Make an encrypted backup in the backup folder: everything, named deployments, or only the Hawkeye settings. Answers with file name, size and contents. Agents can create backups, but never read, download or restore them |
| `delete_process` | destructive | Remove a process, optionally with its deployment and directory |
| `delete_deployment` | destructive | Delete a deployment record |
| `write_database` | destructive | Run a statement that changes data or the schema on a SQL Explorer connection that isn't read only. Can't be undone |

Deploys run in the background. The agent starts one and follows it with `get_deployment_status`, which reads a run log the server keeps in memory for the latest run of each deployment.

### Keeping the key safe

The key is stored in the database in plain text, so the settings page can always show it. Treat it like your password. An agent with the key can do everything the enabled tools allow, and with the deploy tools on, that includes running code on your server. Over plain HTTP the key travels unencrypted, so put Hawkeye behind a reverse proxy with TLS before you connect from another machine.

While the server is off, `/mcp` answers 404. A request without a valid key is refused with 401 and logged as an error with the reason (no key, malformed header, invalid key) and the client identity, never with the key it sent. Those requests count against the same per-client rate limit as unauthenticated dashboard requests. A client over the limit gets 429, and only the moment it crosses the limit is logged, so a client that keeps guessing can't flood the log. Every call of a write or destructive tool is logged with the client identity.

## Passkeys

A passkey signs you in with your device's fingerprint, face or PIN, or with your phone. There's nothing to guess, and a fake login page can't catch it, because the browser hands a passkey only to the site it was made for.

1. Open **Settings › Sign-in**. Every change there needs a fresh confirmation that it's you (your password, or a passkey you already have). Signing in counts as one for five minutes.
2. Click **Add a passkey** and follow the prompt of your browser or password manager.
3. Sign out and use **Sign in with a passkey** once, so you know it works.
4. If you like, turn **Password sign-in** off. From then on only passkeys sign in, and every other session is ended. Turning it off needs a confirmation with a passkey, which proves one works on this address, and the last passkey can't be removed while the password is off.

Browsers offer passkeys only over HTTPS (or on `localhost`), and a passkey belongs to the host name it was added on: one added at `https://hawkeye.example.com` doesn't work at `https://203.0.113.5`. Behind a reverse proxy, pass the original `Host` header through, or set `TRUST_PROXY=1` and send `X-Forwarded-Host` and `X-Forwarded-Proto`.

If no passkey works anymore (new domain, lost device), add `AUTH_FORCE_PASSWORD_LOGIN=1` to the `.env` file on the server and restart Hawkeye. The password signs in again until you remove the line. Only someone with access to the server can do that.

The password is changed on the same page. It needs at least 12 characters and, like every `.env` change, takes effect after a restart. Restoring backup settings that would change an `AUTH_*` key asks for the same confirmation.

## Talking to your app

Your app can do three things with Hawkeye: offer actions you can trigger, report numbers that get charted, and let Hawkeye change its log level. None of it needs a Hawkeye-specific package.

### Custom actions

Hawkeye shows and triggers the actions your app registers with PM2 (`axm_actions`), for example through [tx2](https://github.com/pm2/tx2). The list follows whatever each running process registers.

```bash
npm install tx2
```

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

Always call `done()`. It tells PM2 the action is finished and sends the return value back to the dashboard.

Once the process runs, open it in Hawkeye and go to the Manage tab. Every registered action is listed there with its own **Run** button. Actions declared with `arity: 1` ask for their parameter first.

| API | Purpose |
|---|---|
| `tx2.action(name, fn)` | Register an action you can trigger |
| `tx2.action(name, { arity: 1 }, fn)` | An action that takes a parameter |

For log levels there's a dedicated control that needs no tx2, see [Runtime log level](#runtime-log-level).

### Custom metrics

Your app can hand numbers to Hawkeye and get a chart for each of them in the Metrics tab. There's no Hawkeye API for that. The app reports metrics the standard PM2 way, through [tx2](https://github.com/pm2/tx2) or [@pm2/io](https://github.com/keymetrics/pm2-io-apm), PM2 keeps the latest value of each one in the process's `axm_monitor` data, and Hawkeye reads it from there.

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

How that shows up:

- The Metrics tab gets an **Application metrics** group with one chart per metric, sorted by name. The current value updates live every three seconds.
- History is only stored for [monitored](#live-or-monitored) processes: every 20 seconds, kept as long as the CPU and memory history (24 hours by default). Without monitoring you only see the live value.
- Only numbers are charted. Numeric strings (`'35.25'`) work, anything else is skipped. At most 50 metrics per process are read.
- PM2 injects @pm2/io into every Node.js process it starts (unless `pmx: false`), so even an app that registers nothing shows its runtime metrics: heap usage, event loop latency, active handles and requests, and HTTP latency once it serves requests.
- PM2 clears a process's metrics when it restarts. A metric that's no longer reported keeps its stored history until the retention window drops it.

### Runtime log level

The Manage tab can raise or lower the log level of a running process without restarting it; for a cluster app on every running instance at once. The level only lives inside the process, so as soon as an instance restarts it's back to whatever the application boots with.

Node has no log level that can be changed from outside a process, so your app has to listen for it. PM2 opens an IPC channel to every Node process it starts, which means this needs no dependency:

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

The answer is identified by its `type`, not by a topic. PM2 delivers `topic` intact on the way in but strips it from anything a process sends back.

A message with `data.level` sets the level. A message without one only asks, which is how the dashboard reads the current level without changing anything. Always answer with the level the logger actually ended up on, not the one that was requested, so the dashboard shows the truth. A process that doesn't answer within 1.5 s shows up in the UI as not supporting this.

Accepted levels: `trace`, `debug`, `info`, `warn`, `error`, `fatal`, `silent`.

This works with any logger that can change its level at runtime. It's tested with pino, where three details matter:

- `logger.level = 'debug'` takes effect immediately, and child loggers without a level of their own follow the root, including ones created earlier.
- A child created with an explicit `{ level: 'warn' }` stays at `warn`.
- `pino-pretty` only formats and doesn't filter, but a transport with its own `level` is a second gate and will still drop lines.

One display note. The Logs tab detects a line's level from its text. Pretty printed output (`DEBUG (1234): ...`) is recognised, raw pino JSON isn't, because it writes levels as numbers (`"level":20`). Those lines still show up; they just carry no level badge and the level filters don't touch them.

Processes without an IPC channel, so anything PM2 didn't start as a Node process, can't be controlled this way and report as unsupported.

## Database

Hawkeye keeps its data in SQLite unless you tell it otherwise. That's one file and nothing to install. PostgreSQL 14 or newer works as well, which makes sense when your other services already live there and get backed up with it.

On a fresh install the Host page asks once, right after the first sign-in. **Use PostgreSQL** opens the migration assistant, **Keep SQLite** makes the card go away. You can switch later in Settings > Database, in either direction.

### Migrating

<p align="center">
  <img src="docs/screen-migration.png" alt="The migration assistant copying 1.5 million rows from SQLite to PostgreSQL, table by table" width="100%">
</p>

The assistant takes everything along: settings, deployments, passkeys, SQL Explorer connections, stored logs and metrics. Five steps:

| Step | What happens |
|---|---|
| **Target** | Host, port, database, user, password and TLS. **Fill fields** takes them from a pasted connection URL. |
| **Check** | Hawkeye connects and looks at the server version, the encryption and whether the database exists or this login may create it. Nothing is created yet. If the login is a superuser, it offers to create a dedicated user with a generated password and stores only that one. The superuser login is used for this run and never written anywhere. |
| **Overview** | Every table with its row count, a rough time estimate and the list of what gets deleted afterwards. Starting needs a sign-in or a confirmation from the last five minutes. |
| **Copy** | Writes pause, every table is copied, then the row counts on both sides are compared. You can close the page, the run goes on without it. **Cancel** drops what the run created on the target. |
| **Done** | Under PM2 Hawkeye restarts on the new database by itself; without PM2 you restart it by hand. The restart ends every session, so sign in again and the Database page shows how it went. |

While the copy runs, saving settings, deploys and backups answer 503 "Database migration in progress". Metric samples and log lines that come in meanwhile aren't stored (the log lines are still in PM2's own log files), and alerts on them don't fire. For scale: the run in the screenshot copied 1.5 million rows in 14 seconds, to a PostgreSQL on the same machine.

The old data (the SQLite file, or Hawkeye's tables in the old PostgreSQL database) and its `.env` keys are removed only after Hawkeye has started once on the new database. If that start doesn't come within 60 seconds, Hawkeye goes back to the old database and deletes nothing.

The way back is the same assistant, the other way round. Going back to SQLite drops only Hawkeye's tables. The PostgreSQL database and its user stay until you drop them yourself.

### Starting on PostgreSQL right away

Set `DB_CLIENT=postgres` and the `PG_*` keys (see [Storage](#configuration)) before the first start. Hawkeye creates the database when it's missing and the login is allowed to, then runs its migrations. It refuses to start on an empty PostgreSQL database while the SQLite file still holds data, so flipping `DB_CLIENT` by hand can't quietly leave your history behind. Taking data along is what the assistant is for.

The keys are deliberately not the libpq names (`PGHOST`, `PGPASSWORD`). The `pg` driver reads those from the environment, and the connections of the SQL Explorer would then default to Hawkeye's own credentials.

### When the database is away

Hawkeye starts listening before its database is open. Until it is, every page and API request gets a 503 with one sentence ("Hawkeye is waiting for its database." or "Hawkeye cannot start, see its log.") and nothing else: no host, no user, no error text. The reason goes to Hawkeye's own log (`pm2 logs pm2-hawkeye`). An unreachable PostgreSQL server is tried again every 10 seconds.

If it stays away, edit `.env` by hand: `DB_CLIENT=sqlite`, then restart. Hawkeye then runs on the SQLite file at `SQLITE_DB_PATH`, which is empty if the data went to PostgreSQL.

When the database goes away while Hawkeye runs, requests that need it answer 503 "Database not reachable" and the background jobs skip their turn. Signing in reads the database too; `AUTH_FORCE_PASSWORD_LOGIN=1` lets you in with the password without it.

`.env` is written with mode 0600. The database keys show up read only on the General page (the password only as "set") and are left out of backups and restores, so a backup made on SQLite restores onto PostgreSQL and the other way round.

> [!NOTE]
> On PostgreSQL the database holds Hawkeye's secrets in plain text (MCP key, backup password, SQL Explorer passwords, webhook tokens). Whoever can read that database or its dumps can read them.

## Configuration

All settings come from a `.env` file in the project root; copy `.env.example` to get started. Set `HAWKEYE_ENV_FILE` to read (and, from the General settings page, write) a different file. Real environment variables win over the file.

The file's values configure Hawkeye only. They aren't exported into its process environment, so apps it starts or deploys through PM2 don't inherit its port, password hash or any other setting.

**Server**

| Variable | Default | Description |
|---|---|---|
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `3030` | HTTP and WebSocket port |

**Sign-in**

| Variable | Default | Description |
|---|---|---|
| `AUTH_USERNAME` | `admin` | Login username (case-insensitive) |
| `AUTH_PASSWORD_SALT` | - | Hex-encoded salt (see [Quick start](#2-set-a-password)) |
| `AUTH_PASSWORD_HASH` | - | Hex-encoded scrypt hash (64 bytes) |
| `AUTH_FORCE_PASSWORD_LOGIN` | - | `1` keeps the password sign-in on even when it's turned off in Settings (emergency access, see [Passkeys](#passkeys)) |
| `SESSION_TTL_MS` | `28800000` | Session lifetime in ms (8 h) |

**Rate limits**

| Variable | Default | Description |
|---|---|---|
| `AUTH_MIN_RESPONSE_MS` | `900` | Minimum login response time, against timing attacks |
| `LOGIN_WINDOW_MS` | `600000` | Sliding window for login attempts (10 min) |
| `LOGIN_MAX_REQUESTS` | `12` | Max login attempts per window; a successful sign-in starts the count over |
| `LOGIN_FAILURE_WINDOW_MS` | `1800000` | Three failed logins within this window lock the client out (30 min) |
| `LOGIN_MAX_LOCKOUT_MS` | `43200000` | How long that lockout lasts (12 h) |
| `UNAUTH_WINDOW_MS` | `60000` | Window for unauthenticated requests (1 min) |
| `UNAUTH_MAX_REQUESTS` | `10` | Max unauthenticated requests per window before the penalty kicks in |
| `UNAUTH_PENALTY_MS` | `5000` | Delay added to rate-limited unauthenticated responses, which then get 429 |

**Cookies and reverse proxy**

| Variable | Default | Description |
|---|---|---|
| `COOKIE_SECURE` | `auto` | `auto` / `always` / `never` |
| `TRUST_PROXY` | `0` | Set to `1` behind a reverse proxy |

Behind a reverse proxy, set `TRUST_PROXY=1`. Then the client IP (used for rate limiting), HTTPS detection (`COOKIE_SECURE=auto`) and the forwarded host come from the proxy's `X-Forwarded-*` headers. The proxy has to pass WebSocket upgrades on `/ws/` through, and keep the original `Host` header or send `X-Forwarded-Host`: a WebSocket handshake whose `Origin` doesn't match the host the browser used is refused with 403.

**Storage**

| Variable | Default | Description |
|---|---|---|
| `DB_CLIENT` | `sqlite` | `sqlite` or `postgres`. See [Database](#database) |
| `DB_PREVIOUS_CLIENT` | - | Set by the migration assistant: the client Hawkeye ran on before the last migration |
| `SQLITE_DB_PATH` | `./data` | Folder for the SQLite database (`pm2-hawkeye.db` is created inside). A path ending in `.db` is used as the file itself. Relative paths resolve against the project directory |
| `PG_HOST` | - | PostgreSQL host name, IP address or socket directory (a path starting with `/`) |
| `PG_PORT` | `5432` | PostgreSQL port |
| `PG_DATABASE` | - | PostgreSQL database name |
| `PG_USER` | - | PostgreSQL login |
| `PG_PASSWORD` | - | PostgreSQL password, may be empty for peer authentication on a socket |
| `PG_SSLMODE` | `disable` on this machine, else `require` | `disable`, `require` or `verify-full` |
| `PG_SSL_CA` | - | Path of a CA file, used with `verify-full` |
| `METRICS_RETENTION_MS` | `86400000` | How long metric samples are kept (24 h) |
| `LOGS_RETENTION_MS` | `1209600000` | How long log entries are kept (14 days) |
| `MAX_LOG_BYTES_PER_FILE` | `5242880` | Max bytes read per PM2 log file (5 MB) |

**Deployments**

| Variable | Default | Description |
|---|---|---|
| `DEPLOY_BASE_DIR` | `./apps` | Where deployed apps, their releases and shared paths live. See [Where apps live on disk](#where-apps-live-on-disk) |

## Updating

`update.sh` does the whole update of a self-hosted install:

```bash
./update.sh
```

It

1. pulls the latest commits (fast-forward only, it aborts if there are local changes; the build output in `public/` is reset first, since step 3 writes it again),
2. installs or updates the Node.js dependencies,
3. rebuilds the frontend bundle,
4. and restarts the `pm2-hawkeye` process under PM2, if it runs there.

It needs a git checkout of the repository. Make it executable once before the first run:

```bash
chmod +x update.sh
```

If Hawkeye doesn't run under PM2 when the script is done, it prints the commands to start it by hand.

> [!NOTE]
> On SQLite the database lives at `./data/pm2-hawkeye.db` inside the project folder by default. If you update by replacing that folder (re-cloning, say), the file is gone. Point `SQLITE_DB_PATH` at a folder outside the project to keep your data across updates; `pm2-hawkeye.db` is created inside it:
> ```bash
> SQLITE_DB_PATH=/var/lib/pm2-hawkeye
> ```
> Create the folder first: `mkdir -p /var/lib/pm2-hawkeye`

> [!NOTE]
> After every hourly retention purge Hawkeye hands the freed space back to the file system, so the database stays about as big as the data inside the retention windows. A database created by an older version is rebuilt once, on the first start after the update (`[DB] Rebuilding the database once` in the log). On a large database that takes a few minutes, the dashboard isn't reachable during that time, and it needs free disk space of about the database's size. If there isn't enough, Hawkeye starts anyway and tries again at the next start.

## Development

Two processes: the Node.js backend on port 3030, and an esbuild dev server for the frontend on port 3042 that rebuilds instantly and does hot module replacement.

Start the backend:

```bash
node --inspect lib/transport/server.js
```

Start the frontend dev server:

```bash
npm run dev
```

Then open http://localhost:3042. The dev server proxies all `/api/*`, `/ws/*` and HTML routes to the backend.

Tests, lint and formatting:

```bash
npm test
npm run lint
npm run format        # write
npm run format:check  # check only
```

The PostgreSQL tests of the SQL Explorer only run against a real server. Point them at a throwaway database (they create and drop their own tables):

```bash
HAWKEYE_TEST_POSTGRES=postgresql://user:password@localhost:5432/scratch npm test
```

To run the whole suite on PostgreSQL instead of the in-memory SQLite, give it a superuser URL. It creates a fresh database for the run and drops it afterwards:

```bash
TEST_DB_CLIENT=postgres TEST_PG_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
```

## Security

| What | How |
|---|---|
| Passkeys | WebAuthn sign-in with user verification. The password sign-in can be turned off, with an emergency switch in `.env` |
| Fresh confirmation | Adding or removing a passkey, the password switch, a new password, any changed `AUTH_*` key and a restore that changes one all need a confirmation from the last five minutes. A stolen session cookie alone can't take over the sign-in |
| CSRF tokens | One-time tokens, rotated after every state-changing request |
| Rate limiting | A sliding window plus a lockout after three failed logins, and a separate limit for unauthenticated requests |
| CSP headers | A strict Content-Security-Policy, including `ws:`/`wss:` for WebSockets |
| Timing attacks | Constant-time credential comparison with a minimum response delay |
| Cookies | `HttpOnly`, `SameSite=Strict`, optional `Secure` flag |
| MCP access | Off by default, bearer key compared in constant time, write and destructive tools off until enabled one by one |
| Process signals | Only to processes of Hawkeye's own user, guarded against a reused PID, and logged |
| SQL Explorer | Connections are read only until you change that, a statement that writes still asks first, and a cell edit is only written while the cell still holds the value shown |

## Sponsorship [![](https://img.shields.io/static/v1?label=Sponsor&message=❤&logo=GitHub&color=%23fe8e86)](https://github.com/sponsors/orangecoding)

I build this and a few other open source projects in my free time. If Hawkeye saves you some work, consider supporting it.

## License

[Apache-2.0](LICENSE), © Christian Kellner · [orange-coding.net](https://orange-coding.net/)
