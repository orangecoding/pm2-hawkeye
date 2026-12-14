# Backup and restore of deployments and Hawkeye settings

Status: approved 2026-12-11.

## Why

Since 7.6.0 every deployed app lives in release folders, and its runtime data
(Fredy's SQLite in `db/`) lives in `DEPLOY_BASE_DIR/.shared/<app>/`. The
configuration needed to bring an app back is spread over Hawkeye's database
(deployment records, alerting and MCP settings, monitoring prefs), Hawkeye's
own `.env` (General settings), each app's env file outside the app folder,
and the shared data. Chriz wants one file that holds all of it, made by hand,
on a schedule or by an agent over MCP, and a restore that redeploys from it on
the same server after an accident.

## Goals

- A **Backup** page in Settings:
  - Create a backup: pick deployments (all checked by default) and, as its own
    checkbox, the Hawkeye settings. The backup is written to the backup
    folder and then offered as a download.
  - A list of the backups in the backup folder (name, time, size, how it was
    made: manual, auto, mcp, and what it holds), each with Download, Restore
    and Delete (Delete through `ConfirmButton`).
  - Restore from a file: a file dialog, the file is uploaded and then treated
    like an entry of the list.
  - Auto backup: on/off, daily or weekly (weekday), time of day, target
    folder, how many backups to keep.
  - The backup password: set, change, reveal and copy (like the MCP key).
- A backup holds everything needed to redeploy each chosen app on this server:
  the full deployment configuration, the content of its env file, its shared
  data, and its per-process monitoring and alert settings.
- Optionally the Hawkeye settings: alerting, MCP and General.
- Restore shows an overview of what will be deployed. A name that already
  exists gets a warning that says what happens to it. After the confirmation
  the chosen items are restored and redeployed.
- Shared data is backed up and restored.
- MCP tool `create_backup`: everything, chosen deployments, or only the
  Hawkeye settings.

## Non-goals

- Restore on another server: no mapping of `DEPLOY_BASE_DIR` or other paths.
  `deploy_path` is resolved from the app name as on create, the env file goes
  back to its stored absolute path.
- Remote targets (S3, SFTP). A mounted folder is the way to get backups off
  the server.
- Metrics, log history, deploy history, release folders. A restore clones and
  builds again.
- Pinning the commit: a restore deploys the head of the configured branch, not
  the commit that was live at backup time (the watcher would deploy the head
  right away anyway). The manifest records the commit for information.
- SSH deploy keys, files that pre/post-setup scripts read from elsewhere
  (e.g. `/opt/pm2_manager_data/fredy_self/config.json`). The restore overview
  says these are not part of a backup.
- Restore over MCP. Agents can create backups, never restore or read them.
- Incremental backups.

## Anti-goals (a failure even if it works)

- Data replaced without a way back: a restore never deletes the current data
  of an app, it keeps it next to the restored copy.
- A backup that looks fine but holds a torn SQLite file.
- Secrets readable outside the file: not in MCP answers, not in logs, not in
  `GET /api/alerting/settings`.

## Approaches

- **A. Every backup lands in the backup folder** (picked by Chriz). Manual,
  auto and MCP backups use one code path and write into the folder; the page
  lists them with Download; restore works from the list or from an uploaded
  file. Restoring an auto backup needs no download and upload of hundreds of
  MB. Cost: manual backups take space on the server and count against "keep
  N".
- B. A manual backup streams straight to the browser, only auto and MCP
  backups land in the folder, restore only by upload. Two paths for nearly
  the same thing, and restoring an auto backup means downloading it first.

## Decided

### Contents of a backup

- `manifest.json`: format version (1), created at, Hawkeye version, hostname,
  trigger (`manual`, `auto`, `mcp`), the list of deployments with name,
  repository, branch, commit and version live at backup time, shared paths
  with their size, whether the env file is included, and whether settings are
  included. The restore overview is built from the manifest only.
- Per deployment:
  - its fields as `deploymentToFields()` returns them plus `appName`, so a
    restore feeds them to the same create and edit functions the HTTP routes
    and MCP tools use (`deploymentOperations.js`); validation stays in one
    place.
  - `envFileContent`: the content of `pm2_options.env_file` when it is set,
    passes `checkEnvFilePath` and exists. Otherwise the manifest says why it
    is missing (relative path from the repository, no file).
  - monitoring: monitored or not, alerts enabled, alert ignore patterns. This
    goes with the deployment, not with the settings, so a backup of single
    processes keeps their alert setup. (Claude's call.)
  - shared data: for each shared path, `DEPLOY_BASE_DIR/.shared/<app>/<path>`
    as file or folder tree.
- Settings (optional):
  - every key of the `alerting_settings` table (alerting reporters, `mcp.*`
    including the key), except `backup.*`: restoring an old backup must not
    change the backup password, schedule or folder that are in use now.
    (Claude's call.)
  - every key of Hawkeye's `.env`, `AUTH_*`, `HOST`, `PORT` and
    `DEPLOY_BASE_DIR` included (Chriz's decision). The restore overview lists
    the keys whose value differs from the live file, warns that `AUTH_*`
    brings back the login of backup time, and says that keys read at startup
    need a restart of Hawkeye.
  - MCP: the tool switches are restored. The key and the on/off switch are
    taken from the backup only when Hawkeye has no MCP key yet (database
    lost); otherwise the live ones stay, so a restore never rotates the key
    agents use. (Claude's call.)

### Consistent copies of shared data

- A file whose first 16 bytes are `SQLite format 3\0` is copied with SQLite's
  online backup (`better-sqlite3`, `db.backup()`) into a temp file, which goes
  into the archive. Its `-wal`, `-shm` and `-journal` files are left out.
  No downtime.
- Any other file is copied as it is.
- Symbolic links inside shared data are not archived; the backup log names
  them. (Claude's call: keeps restore free of link tricks.)
- If any part fails (SQLite backup error, unreadable file), the whole backup
  fails with a clear error; for an auto backup an alert goes out through the
  alerting reporters. No partial backup file stays behind.

### File format

- File name `hawkeye-backup-<YYYYMMDD-HHMMSS UTC>-<trigger>.hkb`, mode 600, in
  the backup folder (mode 700). Only names of this form are listed, offered,
  pruned or deleted.
- Layout: a small plaintext header (magic `HKBK`, format version, scrypt
  parameters, salt, nonce), then the payload, a gzip'd tar, encrypted as one
  AES-256-GCM stream, then the 16-byte auth tag.
- Key from the backup password with scrypt (Node's `crypto.scrypt`).
- Written to a temp name in the same folder and renamed when complete.
- tar through the `tar` package (npm, maintained by isaacs). It is the one new
  dependency; writing a tar reader that handles long names and stays safe
  against crafted entries is not worth doing by hand.

### Password

- Set once on the Backup page and stored in `alerting_settings` as
  `backup.password`, in plain text like `mcp.key`: auto and MCP backups need
  it without anyone typing. The app env files sit in plain text on the same
  server, so the encryption protects copies that leave the server.
- Revealed and copied on the Backup page like the MCP key, so Chriz can keep
  it somewhere else. Without a password no backup can be made; the page says
  so.
- Changing it does not re-encrypt old backups; the page says that old backups
  keep their old password.
- Restore first tries the stored password; if the file does not open with it,
  the page asks for the password of that file.

### Backup folder and retention

- Default `<directory of the SQLite database>/backups`, settable to any
  absolute path. Refused: relative paths, paths inside `DEPLOY_BASE_DIR` app
  folders, `.releases` or `.shared`, inside Hawkeye's `public/`.
- After every successful backup (any trigger) the newest N backup files stay,
  older ones are deleted. N is set on the page (default 7). A file that is
  being restored is never pruned.

### Auto backup

- Daily, or weekly on one weekday, at a time of day in the server's time
  zone, scheduled with `croner` (already a dependency) and rescheduled when
  the settings are saved.
- Always backs up every deployment plus the settings, so new deployments are
  included without touching the setting.
- A run that was missed because Hawkeye was down is not caught up.
- Failure: alert through the alerting reporters. Success: an info log line.
- Settings stored as `backup.*` keys in `alerting_settings`, served by their
  own endpoint. `GET /api/alerting/settings` must keep filtering to the
  alerting keys.

### One backup or restore at a time

- Backups and restores share one lock. A second backup (any trigger) or a
  restore while one of them runs is refused with "a backup or restore is
  running". The auto backup skips its run with a warning log line. So no
  backup copies shared data that a restore is moving.
- A restore sets the `deploying` flag of each deployment from the moment it
  touches it (env file, shared data, record) until its deploy ended. The
  watcher, manual deploys, rollbacks, restarts, env file edits and removal
  already refuse a deployment with that flag set. A deployment that is
  deploying when the restore reaches it fails that item with "a deploy is in
  progress" and the restore goes on with the next. (Claude's call.)

### Restore

1. Pick a backup from the list or upload a file. An upload streams into
   `<backup folder>/.staging/` with a size limit (5 GB); the JSON body limit
   of 16 kB stays as it is for every other route.
2. Decrypt into the staging area. The GCM tag is checked over the whole file
   before anything is unpacked: a wrong password or a changed file is refused
   without side effects. Then unpack with the `tar` package's safe defaults
   (no absolute paths, no `..`), accepting only regular files and folders,
   only under the paths the manifest names.
3. Overview, one row per deployment in the backup, each with a checkbox
   (checked) plus one for the settings when present:
   - new: "will be created and deployed"
   - a Hawkeye deployment with that name exists: warning "exists, will be
     replaced by the backup and redeployed"; with shared data in the backup
     also "the running app is stopped right before the switch; its current
     data is kept as `.shared/<app>/<path>.before-restore-<time>`".
   - a PM2 process with that name exists that Hawkeye did not deploy:
     warning "a PM2 process with this name exists; it is stopped and removed
     from PM2, then the app is deployed".
   - a folder at the app path without a Hawkeye deployment or PM2 process:
     note "an existing folder at <path> is kept as the previous release"
     (the release code adopts a plain folder that way on the next deploy).
   - for the settings row: which groups are restored (alerting, MCP tool
     switches, Hawkeye's `.env`), whether the MCP key is taken over, the
     `.env` keys that change (values of `AUTH_*` and other secrets not
     shown), and "needs a restart of Hawkeye" when a changed key is read at
     startup.
   - the env file path the backup writes to, and a note that files read by
     pre/post-setup scripts and SSH keys are not part of the backup.
4. Confirm through `ConfirmButton`. Then, in the background:
   - settings first (when chosen): `alerting_settings` keys and the General
     keys through the same code as the Settings pages (the General write
     moves out of `router.js` into a service function for that). If a General
     key needs a restart of Hawkeye, the result says so, like the General
     page does.
   - then the deployments, one after another, each awaited:
     - **new**: write the env file, put the shared data into
       `.shared/<app>/` (an existing leftover folder there is renamed to
       `.before-restore-<time>` first), create the record and deploy
       (`startDeployment` path, awaited).
     - **exists**: update the record and env file (`editDeployment` path),
       then redeploy with `autoConfirm` and trigger `restore`. With shared
       data in the backup, `runDeploy` gets a hook that runs right before the
       switch: stop the PM2 process, rename the current shared path to
       `.before-restore-<time>`, move the restored one into place. If the
       deploy then fails and rolls back, the hook's undo puts the previous
       data back, so the app is where it was before the restore.
     - **plain PM2 process**: stop and delete it from PM2, then as new.
     - monitoring prefs are applied after the deploy.
   - Progress per deployment shows in the existing deploy run panels; the
     restore's own state (queued, running, done, failed per item) goes over
     the WebSocket as its own message type. A failed item does not stop the
     next one. The summary names what failed and why.
   - New trigger value `restore` in the deploy history.
5. The staging area of a restore is deleted when it finishes, is cancelled,
   or after 30 minutes without a confirmation.

### MCP tool `create_backup`

- Arguments: `scope`: `all` (every deployment plus settings),
  `deployments` (needs `deployments`: names), or `settings`.
- Writes into the backup folder with trigger `mcp`, waits for the result and
  returns file name, size, the deployment names and whether settings are
  included. Never returns content or paths of secrets.
- Access `write`, off by default.
- Fails with a clear message when no password is set or a backup is running.

### HTTP

- All routes behind `requireAuth`; changing ones behind `requireCsrf`.
- Download streams the file with `Content-Disposition: attachment`; the name
  must match the backup name pattern.

## Left to the builder

- Endpoint names and shapes, the WebSocket message shape for restore state.
- How `runDeploy` takes the pre-switch hook and its undo.
- scrypt parameters (memory bounded for a small server), tar options.
- Page layout within the existing Settings styles, tokens and `Icon.jsx`.
- Tests: archive round trip, wrong password and tampered file refused,
  SQLite copy of a database in WAL mode while another connection writes,
  symlinks skipped, retention, folder validation, restore plan for new,
  existing and plain-PM2 names, data swap and undo on a failed deploy,
  `backup.*` never in a restore, `.env` keys that differ listed in the
  overview, MCP tool off by default and
  never returning secrets, upload size limit.
- README, CLAUDE.md (architecture notes and the frontend tree) and the MCP
  tool list.
