# Backup and Restore Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Encrypted backups of chosen deployments (config, env file, shared data, monitoring prefs) and of Hawkeye's settings, made by hand, on a schedule or over MCP, and a restore on the same server that redeploys from them.

**Architecture:** A backup is a staging folder (`backupContent.js`) packed into one AES-256-GCM encrypted tar.gz (`backupArchive.js`) inside the backup folder; `backupService.js` owns the folder, naming, retention, lock and schedule. `restoreService.js` unpacks into a staging area, plans per deployment and applies through the same functions the HTTP routes use (`deploymentOperations.js`, `runDeploy`). One new hook in `runDeploy` stops the app and swaps shared data right before the switch, with an undo on rollback.

**Tech Stack:** Node.js ESM, Express 5, better-sqlite3, croner, zod (MCP), `tar` (new), React 19, Mocha.

**Spec:** `docs/superpowers/specs/2026-12-11-backup-restore-design.md`

## Global Constraints

- Never commit. Chriz says "commit" when he wants one. Every task ends with lint and tests instead.
- JavaScript ESM only, single quotes, no em dash anywhere, JSDoc on every new or changed function, comments in English.
- `npm run lint`, `npm run format:check` and `npm test` pass after every task.
- One new dependency only: `tar` (`yarn add tar`). Everything else from Node or existing deps.
- File name pattern, exactly: `/^hawkeye-backup-\d{8}-\d{6}-(manual|auto|mcp)\.hkb$/`. Nothing else in the folder is listed, pruned, deleted or downloaded.
- Backup files mode `0o600`, backup folder and staging folders mode `0o700`.
- `backup.*` keys are never part of a backup and never written by a restore. `GET /api/alerting/settings` never returns them.
- Every key of Hawkeye's `.env` is backed up and restored, `AUTH_*`, `HOST`, `PORT`, `DEPLOY_BASE_DIR` included.
- MCP key and `mcp.enabled` are taken from a backup only when no `mcp.key` is set live.
- Upload limit 5 GiB (`5 * 1024 ** 3`). JSON body limit stays `16kb`.
- Restore staging expires after 30 minutes without apply.
- Default keep: 7. Default folder: `path.join(path.dirname(config.SQLITE_DB_PATH), 'backups')`.
- Secrets (env values, `AUTH_*` values, MCP key, backup password) never appear in logs, MCP answers or the restore plan.
- Confirmations through `ConfirmButton`, icons through `Icon.jsx`, styles with the tokens in `src/styles/variables.less`, numbers in `--font-mono` with `tabular-nums`.

## Review Focus

1. Backup folder on another filesystem than `DEPLOY_BASE_DIR`: `rename` fails with `EXDEV`; restore must fall back to copy plus remove. Test in Task 8.
2. Hawkeye stops in the middle of a backup or restore: a half-written `*.hkb.tmp` or a `.staging/*` folder must neither be listed nor survive the next start. Test in Task 4.
3. Upload aborted by the browser: the partial upload file is removed, nothing stays in `.staging`. Test in Task 9.
4. A deployment in the backup that no longer validates (e.g. its env file path now lies inside the app folder): that item fails with the validation message, the next items still run. Test in Task 8.
5. Apply after the 30 minute expiry, or a second prepare while a restore runs: clear 404 "This restore expired, pick the backup again." and 409 "A backup or restore is running." Tests in Task 7 and Task 9.

---

### Task 1: Encrypted archive format

**Files:**
- Modify: `package.json` (dependency `tar`)
- Create: `lib/service/backupArchive.js`
- Test: `test/backupArchive.test.js`

**Interfaces:**
- Produces:
  - `export async function packBackup(sourceDir: string, targetFile: string, password: string, summary: BackupSummary): Promise<{ size: number }>`
  - `export async function readBackupSummary(file: string): Promise<BackupSummary>` (plaintext part, no password)
  - `export async function unpackBackup(file: string, password: string, targetDir: string): Promise<BackupSummary>`
  - `export class BackupPasswordError extends Error` (wrong password or changed file), `export class BackupFormatError extends Error` (not a Hawkeye backup, newer format)
  - `/** @typedef {{ format: 1, createdAt: number, trigger: 'manual'|'auto'|'mcp', hawkeyeVersion: string, deployments: string[], settings: boolean }} BackupSummary */`

Layout (decision: the summary is plaintext so the list needs no password; app names are not secret, the summary is authenticated):

```
'HKBK' | u8 format=1 | u8 logN=15 | u8 r=8 | u8 p=1 | 16 B salt | 12 B nonce
| u32be summaryLength | summary JSON (utf8)
| AES-256-GCM( gzip( tar of sourceDir ) )  with AAD = every byte above
| 16 B GCM tag
```

Key: `crypto.scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 ** 2 })`.

- [ ] **Step 1: Write the failing tests** in `test/backupArchive.test.js`:
  - `round trip restores every file byte for byte`: dir with `manifest.json`, `deployments/a/shared/db/x.bin` (1 MiB random) → `packBackup` → `unpackBackup` into a new dir → `assert.deepEqual` of file contents; returned summary deep-equals the one passed.
  - `readBackupSummary works without the password` → equals the summary.
  - `wrong password is refused without writing anything` → `assert.rejects(..., BackupPasswordError)`; target dir empty.
  - `a changed byte in the payload is refused` (flip one byte at `size - 100`) → `BackupPasswordError`; a changed summary byte → `BackupPasswordError`.
  - `a file that is not a backup is refused` (`'hello'`) → `BackupFormatError`; format byte `2` → `BackupFormatError` with message containing `newer`.
  - `links and devices in the tar are not unpacked`: build the source dir with a symlink `deployments/a/shared/link -> /etc` and pack it; after unpack `fs.existsSync(path.join(target, 'deployments/a/shared/link')) === false`.
  - `the file is written under a temp name and renamed`: during packing (stub `fs.promises.rename` spy) the final name does not exist before rename; mode of the final file is `0o600`.
- [ ] **Step 2: Run** `npx mocha test/backupArchive.test.js`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `lib/service/backupArchive.js`. `yarn add tar`. Pack: `tar.c({ gzip: true, cwd: sourceDir, portable: true, follow: false }, ['.'])` → cipher stream → `${targetFile}.tmp` (`flags: 'wx'`, mode 600), header written first, tag appended after `cipher.final()`, then `rename`. Unpack: read header, derive key, decrypt the whole payload into `${targetDir}.tar.gz.tmp` (sibling of `targetDir`), call `decipher.final()` (throws on tag mismatch → `BackupPasswordError`), only then `tar.x({ cwd: targetDir, strict: true, filter: (p, entry) => entry.type === 'File' || entry.type === 'Directory' })`; remove the temp tar in `finally`.
- [ ] **Step 4: Run** `npx mocha test/backupArchive.test.js`. Expected: PASS.
- [ ] **Step 5: Run** `npm run lint && npm run format:check && npm test`. Expected: all green.

### Task 2: Settings plumbing (alerting keys, Hawkeye .env, backup settings)

**Files:**
- Modify: `lib/storage/alertingSettingsStorage.js` (gets `KNOWN_ALERTING_KEYS` and `MCP_SETTING_KEYS`, moved from `lib/transport/router.js:593-619`)
- Create: `lib/service/hawkeyeEnv.js` (the `.env` read/merge-write that `router.js:770-860` does inline today)
- Create: `lib/service/backupSettings.js`
- Modify: `lib/transport/router.js` (General routes and alerting filter use the moved code)
- Test: `test/backupSettings.test.js`, extend `test/api.settings.test.js`

**Interfaces:**
- Produces:
  - `export const KNOWN_ALERTING_KEYS: Set<string>`, `export const MCP_SETTING_KEYS = ['mcp.enabled', 'mcp.key', 'mcp.tools']` in `alertingSettingsStorage.js`
  - `export function readHawkeyeEnv(): Record<string, string>` (every key, sensitive ones included; `{}` when the file is missing)
  - `export function writeHawkeyeEnv(values: Record<string, string>): void` (merge into the file, keep comments and unrelated lines, throw on CR/LF in a value)
  - `export function getBackupSettings(): { folder: string, keep: number, schedule: { enabled: boolean, frequency: 'daily'|'weekly', weekday: number, time: string }, passwordSet: boolean }`
  - `export function getBackupPassword(): string | null`
  - `export function saveBackupSettings(body: object): { ok: true, settings } | { ok: false, status: 400, error: string }`
  - `export function setBackupPassword(password: string): { ok: true } | { ok: false, status: 400, error: string }`
  - `export function checkBackupFolder(folder: string): { ok: true, folder: string } | { ok: false, error: string }`
  - Stored keys: `backup.folder`, `backup.keep`, `backup.schedule` (JSON), `backup.password`.

- [ ] **Step 1: Write the failing tests** in `test/backupSettings.test.js`:
  - defaults: `getBackupSettings()` → `{ folder: <db dir>/backups, keep: 7, schedule: { enabled: false, frequency: 'daily', weekday: 1, time: '03:00' }, passwordSet: false }`.
  - `checkBackupFolder('backups')` → error containing `absolute`; inside `DEPLOY_BASE_DIR/.shared`, `.releases`, an app folder, or Hawkeye's `public/` → error; `/var/backups/hawkeye` → ok.
  - `saveBackupSettings` refuses `keep: 0`, `keep: 366`, `time: '25:00'`, `weekday: 7`, `frequency: 'hourly'`; accepts `{ keep: 14, schedule: { enabled: true, frequency: 'weekly', weekday: 0, time: '02:30' } }`.
  - `setBackupPassword('short')` → error containing `at least 8`; `'correct horse'` → ok, `passwordSet` true, `getBackupPassword()` returns it.
  - `writeHawkeyeEnv({ PORT: '4000' })` keeps comments and other keys; `{ PORT: '1\nAUTH_PASSWORD_HASH=x' }` throws.
- [ ] **Step 2:** In `test/api.settings.test.js` add `GET /api/alerting/settings never returns backup keys` (set `backup.password` directly, assert absent) and keep all existing General route tests passing unchanged.
- [ ] **Step 3: Run** `npx mocha test/backupSettings.test.js test/api.settings.test.js`. Expected: FAIL.
- [ ] **Step 4: Implement** the moves and the two modules. The General POST route keeps its `authPassword` special case and calls `writeHawkeyeEnv`; the GET route filters sensitive keys from `readHawkeyeEnv()` exactly as today.
- [ ] **Step 5: Run** the two test files, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 3: Staging the content of a backup

**Files:**
- Create: `lib/service/backupContent.js`
- Test: `test/backupContent.test.js`

**Interfaces:**
- Consumes: `deploymentToFields` (export it from `deploymentOperations.js:173`), `checkEnvFilePath`, `readEnvFile` (`envFile.js`), `getAlertPrefs`/`isMonitored` (`monitoringStorage.js`), `getAllSettings`, `MCP_SETTING_KEYS`, `KNOWN_ALERTING_KEYS`, `readHawkeyeEnv`, `sharedDir` (`releases.js`), `readDeployedRevision` (export from `deployRunner.js`).
- Produces:
  - `export async function stageBackup({ deployments: string[], settings: boolean }, stagingDir: string, log?: (line: string) => void): Promise<Manifest>`
  - Tree written:
    - `manifest.json`: `Manifest = { format: 1, createdAt, hawkeyeVersion, hostname, deployments: [{ name, repoUrl, branch, commit, version, sharedPaths: [{ path, bytes }], envFile: { path, included: boolean, reason?: string } }], settings: boolean }`
    - `deployments/<name>/deployment.json`: `{ appName, fields: <deploymentToFields>, envFileContent: string | null, monitoring: { monitored: boolean, alertsEnabled: boolean, alertIgnorePatterns: string[] } }`
    - `deployments/<name>/shared/<sharedPath>`: files and folders
    - `settings/settings.json`: `{ alerting: Record<string,string>, env: Record<string,string> }`
  - `export function isSqliteFile(file: string): Promise<boolean>` (first 16 bytes `SQLite format 3\0`)

- [ ] **Step 1: Write the failing tests** (temp `DEPLOY_BASE_DIR` from `test/setup.mjs`):
  - `copies a SQLite database in WAL mode while another connection writes`: create `.shared/app/db/listings.db` with `journal_mode = WAL`, keep a writer connection open that inserted 100 rows without checkpoint; staged `listings.db` opens with better-sqlite3 and `SELECT count(*)` is 100; no `listings.db-wal` or `-shm` in the stage.
  - `copies other files as they are` and `skips symlinks and names them in the log` (log line contains the link path).
  - `includes the env file content when the path is editable`, `notes why when the env file is relative` (`reason` contains `repository`), `notes a missing file` (`reason` contains `does not exist`).
  - `includes monitoring prefs` with patterns `['%timeout%']`.
  - `settings exclude backup.* and include every .env key`: set `backup.password`, `.env` with `AUTH_PASSWORD_HASH` and `PORT` → `settings.json.alerting` has no `backup.*`, `env` has both.
  - `an unknown deployment name rejects` with `Deployment "x" not found`.
- [ ] **Step 2: Run** `npx mocha test/backupContent.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** SQLite: `new Database(src, { readonly: true, fileMustExist: true })`, `await db.backup(dest)`, `close()`; skip `<sqlite>-wal|-shm|-journal`. Walk with `fsp.readdir({ withFileTypes: true })`, `lstat`, skip links. Any error rejects (caller removes the stage).
- [ ] **Step 4: Run** the test file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 4: Backup service (create, list, delete, prune, lock)

**Files:**
- Create: `lib/service/backupService.js`
- Modify: `lib/transport/server.js` (call `cleanupBackupLeftovers()` at start)
- Test: `test/backupService.test.js`

**Interfaces:**
- Consumes: Task 1, 2, 3.
- Produces:
  - `/** @typedef {{ file: string, createdAt: number, size: number, trigger: string, deployments: string[], settings: boolean }} BackupInfo */`
  - `export async function createBackup({ deployments: string[] | 'all', settings: boolean, trigger: 'manual'|'auto'|'mcp' }): Promise<{ ok: true, backup: BackupInfo } | { ok: false, status: number, error: string }>`
  - `export async function listBackups(): Promise<BackupInfo[]>` (newest first)
  - `export async function deleteBackup(file: string): Promise<{ ok: true } | OperationError>`
  - `export function backupFilePath(file: string): string | null` (null unless the name matches the pattern)
  - `export async function withBackupLock(fn: () => Promise<T>): Promise<T>` (throws `{ status: 409, message: 'A backup or restore is running.' }` when held); `export function isBackupLocked(): boolean`
  - `export async function pruneBackups(keep: number, protect: Set<string>): Promise<string[]>`
  - `export function stagingRoot(): string` (`<folder>/.staging`)
  - `export async function cleanupBackupLeftovers(): Promise<void>` (removes `*.hkb.tmp` and everything in `.staging`)

- [ ] **Step 1: Write the failing tests:**
  - `refuses without a password` → 400 `Set a backup password first.`
  - `creates a file named by time and trigger` (fake clock) → `hawkeye-backup-20261211-030000-auto.hkb`, mode `0o600`, `listBackups()[0].deployments` equals the names.
  - `'all' means every deployment`.
  - `list ignores foreign files, *.hkb.tmp and .staging`.
  - `prunes to keep newest N after a backup, never a protected file`.
  - `a second backup while one runs gets 409`.
  - `a failing stage leaves no file and no stage folder` (make one shared file unreadable, `chmod 000`, skip test when running as root).
  - `backupFilePath('../x.hkb')` and `backupFilePath('hawkeye-backup-x.hkb')` → null.
  - `cleanupBackupLeftovers removes tmp files and staging` (Review Focus 2).
- [ ] **Step 2: Run** `npx mocha test/backupService.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** Create flow inside `withBackupLock`: mkdir folder (0o700), stage into `stagingRoot()/<uuid>`, `packBackup`, remove stage in `finally`, `pruneBackups(keep, new Set([newFile]))`. Log `[BACKUP] Created <file> (<size>)` without contents.
- [ ] **Step 4: Run** the test file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 5: Auto backup schedule

**Files:**
- Modify: `lib/service/backupService.js`
- Modify: `lib/transport/server.js` (start next to `startBranchWatcher()` at line 130)
- Modify: `lib/service/backupSettings.js` (`saveBackupSettings` calls `rescheduleBackups()` after a save)
- Test: `test/backupService.test.js`

**Interfaces:**
- Produces: `export function startBackupScheduler(): void`, `export function rescheduleBackups(): void`, `export function cronForSchedule(schedule): string | null` (null when disabled), `export async function runAutoBackup(): Promise<void>`.
- Consumes: `dispatchDeployNotification(pm2Name, level, message)` from `alertingService.js` (use `'pm2-hawkeye'` as name).

- [ ] **Step 1: Write the failing tests:** `cronForSchedule({ enabled: true, frequency: 'daily', time: '03:00' })` → `'0 3 * * *'`; weekly Sunday `02:30` → `'30 2 * * 0'`; disabled → `null`. `runAutoBackup` with a failing stage calls the notification stub once with level `'error'` and a message starting `Auto backup failed:`; when the lock is held it logs a warning and makes no file.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** with `new Cron(expr, runAutoBackup)` from `croner`, stopping the previous job on reschedule. Auto backups use `deployments: 'all', settings: true, trigger: 'auto'`.
- [ ] **Step 4: Run** the file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 6: Deploy hook for the data swap, awaited create

**Files:**
- Modify: `lib/service/deployRunner.js:1175-1356` (`runDeploy`)
- Modify: `lib/service/deploymentOperations.js:240-287` (split `startDeployment`)
- Modify: `src/components/DeployPanel.jsx` and `src/services/deployment.js` where trigger labels are rendered (`restore` shown as "restore")
- Test: `test/releases.test.js`, `test/api.deploy.test.js`

**Interfaces:**
- Produces:
  - `runDeploy(deployment, { isRedeploy, autoConfirm, trigger, ops, beforeActivate })` where `beforeActivate?: () => Promise<() => Promise<void>>`: called once, after the leftover check and `preflightActivation`, right before `putLive`; returns an undo.
  - On any failure after `beforeActivate` resolved: the undo runs first, then `restorePrevious` (so the previous release starts on the previous data).
  - `trigger` accepts `'restore'` (stored in `deployment_history.triggered_by`).
  - `export function createDeploymentRecord(body): { ok: true, deployment: object } | OperationError` (validation, env file write, record; no deploy). `startDeployment` becomes `createDeploymentRecord` plus the fire-and-forget `runDeploy`.

- [ ] **Step 1: Write the failing tests** in `test/releases.test.js` (fake PM2 already there):
  - `beforeActivate runs right before the switch`: hook records whether `deploy_path` still points to the old release when called → true; called once.
  - `undo runs before the previous release starts when the health check fails` (start script contains `CRASH`): order log equals `['undo', 'start previous']`.
  - `no undo when the deploy fails before the hook` (install fails) → hook never called.
  - `trigger restore is stored in the history`.
  - In `test/api.deploy.test.js`: existing create tests still pass unchanged.
- [ ] **Step 2: Run** `npx mocha test/releases.test.js test/api.deploy.test.js`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** both changes.
- [ ] **Step 4: Run** the files, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 7: Restore, prepare and plan

**Files:**
- Create: `lib/service/restoreService.js`
- Test: `test/restoreService.test.js`

**Interfaces:**
- Consumes: Task 1 (`unpackBackup`, errors), Task 2 (`getBackupPassword`, `readHawkeyeEnv`, `getSetting`), Task 4 (`withBackupLock` semantics via `isBackupLocked`, `backupFilePath`, `stagingRoot`), `getDeploymentByName`, `pm2.loadProcessList`, `resolveDeployPath`.
- Produces:
  - `export async function prepareRestore({ file?: string, upload?: string, password?: string }): Promise<{ ok: true, restoreId: string, plan: RestorePlan } | { ok: false, status: number, error: string, needsPassword?: true }>`
  - `export function planRestore(manifest, entries, live): RestorePlan` (pure)
  - `/** @typedef {{ restoreId, createdAt, deployments: PlanItem[], settings: null | { alerting: boolean, mcpKeyTakenOver: boolean, envChanges: { key: string, secret: boolean }[], restartNeeded: boolean } }} RestorePlan */`
  - `/** @typedef {{ name, kind: 'new'|'existing'|'plain-pm2', repoUrl, branch, commit, sharedPaths: { path, bytes }[], envFilePath: string|null, folderAtPath: boolean, notes: string[] }} PlanItem */`
  - `export function cancelRestore(restoreId: string): { ok: true } | OperationError`
  - `export function getPendingRestore(restoreId: string): { dir, plan, entries } | null`

Plan rules: `existing` when a Hawkeye deployment has the name; `plain-pm2` when only a PM2 process has it; `folderAtPath` when `resolveDeployPath(name)` exists and kind is `new`. `mcpKeyTakenOver` only when `getSetting('mcp.key')` is empty. `envChanges` lists keys whose value differs from `readHawkeyeEnv()`; `secret` for `AUTH_*` and keys matching `/KEY|SECRET|TOKEN|PASSWORD|HASH|SALT/`; values never in the plan. `restartNeeded` when `envChanges` is not empty.

- [ ] **Step 1: Write the failing tests:**
  - `tries the stored password first, then asks`: backup made with another password → `{ ok: false, status: 422, needsPassword: true }`; with `password` → ok.
  - `planRestore` cases: new, existing, plain-pm2, folder at path, `mcpKeyTakenOver` false with a live key and true without, `envChanges` contains `AUTH_PASSWORD_HASH` with `secret: true` and no value anywhere in `JSON.stringify(plan)`.
  - `prepare while a backup runs` → 409 `A backup or restore is running.` (Review Focus 5).
  - `a pending restore expires after 30 minutes` (fake timers): `getPendingRestore` → null and its staging folder is gone.
  - `cancelRestore removes the staging folder`.
- [ ] **Step 2: Run** `npx mocha test/restoreService.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.** Staging under `stagingRoot()/<restoreId>`; one pending restore at a time (a new prepare cancels an unapplied older one).
- [ ] **Step 4: Run** the file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 8: Restore, apply

**Files:**
- Modify: `lib/service/restoreService.js`
- Modify: `lib/transport/ws.js` (new `broadcastRestoreProgress(state)`, message type `restore_progress`)
- Test: `test/restoreService.test.js`

**Interfaces:**
- Consumes: `createDeploymentRecord`, `editDeployment`, `setDeploying`, `getDeploymentById`, `runDeploy` with `beforeActivate` (Task 6), `pm2.deleteProcess`, `pm2.loadProcessList`, monitoring setters (`addMonitored`, `removeMonitored`, `setAlertsEnabled`, `setAlertIgnorePatterns`), `setSettings`, `writeHawkeyeEnv`, `sharedDir`.
- Produces:
  - `export function applyRestore(restoreId, { deployments: string[], settings: boolean }, { ops } = {}): { ok: true } | OperationError` (starts in the background under the lock, returns at once)
  - `export function getRestoreState(): RestoreState | null`
  - `/** @typedef {{ restoreId, running: boolean, settings: null | { status: 'queued'|'running'|'done'|'failed', error?: string, restartNeeded: boolean }, items: { name, status: 'queued'|'running'|'done'|'failed', error?: string }[] }} RestoreState */`
  - `export async function moveDir(src, dest, { rename = fsp.rename } = {}): Promise<void>` (rename, on `EXDEV` copy with `fsp.cp({ recursive: true })` then remove)

Order: settings first, then deployments one by one, each awaited; a failed item does not stop the next. Per kind:
- new: refuse if a deployment got that name meanwhile; existing `.shared/<app>` moved to `<app>.before-restore-<YYYYMMDD-HHMMSS>`; `moveDir` staged shared data into `.shared/<app>/`; `createDeploymentRecord({ appName, ...fields, envFileContent })`; `setDeploying(id, true)` in the same tick; `await runDeploy(..., { isRedeploy: false, autoConfirm: true, trigger: 'restore' })`.
- existing: item fails with `A deploy is in progress.` when `deploying`; `editDeployment(id, { ...fields, envFileContent })` then `setDeploying(id, true)` in the same tick; with shared data, `moveDir` each path to `.shared/<app>/<path>.restore-<stamp>` first, and pass `beforeActivate` that stops the process (`pm2.stopProcess` by its pm_id), renames each live path to `<path>.before-restore-<stamp>` and each `.restore-<stamp>` into place; its undo removes the restored copy and renames `.before-restore-<stamp>` back. Without shared data no hook.
- plain-pm2: `pm2.deleteProcess(name)`, then as new.
- after a successful deploy: apply monitoring prefs.
- settings: `setSettings` with the backup's alerting map minus `backup.*` and minus `mcp.key`/`mcp.enabled` unless `mcpKeyTakenOver`; `writeHawkeyeEnv(env)`.
- every state change → `broadcastRestoreProgress(getRestoreState())`; staging removed at the end.

- [ ] **Step 1: Write the failing tests** (fake PM2 and temp git repo as in `test/releases.test.js`; extract its helpers to `test/helpers/deployFixtures.js` if both files need them):
  - `restores a new app with its shared data and deploys it`: `.shared/app/db/x` has the backup content, app online, history trigger `restore`.
  - `replaces an existing app's data and keeps the old copy`: `.before-restore-*` holds the previous content, live path has the backup content, the process was stopped before the switch.
  - `a failing deploy puts the previous data back` (`CRASH` in start script): live data equals the previous content, no `.before-restore-*` left, item `failed`.
  - `a deploying app fails its item, the next item still runs`.
  - `an item that no longer validates fails with the validation message, the next runs` (env file path now inside the app folder) (Review Focus 4).
  - `settings restore never writes backup.* and keeps a live MCP key`.
  - `moveDir falls back to copy on EXDEV` (inject `rename` that throws `{ code: 'EXDEV' }` once) (Review Focus 1).
  - `state broadcasts end with running false` (spy on `broadcastRestoreProgress`).
- [ ] **Step 2: Run** `npx mocha test/restoreService.test.js`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 9: HTTP routes

**Files:**
- Modify: `lib/transport/router.js`
- Test: `test/api.backup.test.js`

**Interfaces:**
- Consumes: Tasks 2, 4, 7, 8.
- Produces (all `requireAuth`; writing ones also `requireCsrf`; all `Cache-Control: no-store`):
  - `GET /api/backups` → `{ settings: getBackupSettings(), backups: BackupInfo[], locked: boolean, restore: RestoreState | null }`
  - `POST /api/backups` `{ deployments: string[], settings: boolean }` → `{ backup: BackupInfo }` (awaits)
  - `GET /api/backups/:file` → stream, `Content-Disposition: attachment; filename="<file>"`, `Content-Type: application/octet-stream`; 404 unless `backupFilePath` matches and exists
  - `DELETE /api/backups/:file` → `{ ok: true }`
  - `POST /api/backups/settings` `{ folder, keep, schedule }` → `{ settings }`
  - `GET /api/backups/password` → `{ password }`; `POST /api/backups/password` `{ password }` → `{ ok: true }`
  - `POST /api/backups/upload` raw body (`Content-Type: application/octet-stream`), streamed to `stagingRoot()/upload-<uuid>.hkb`; 413 when `Content-Length` exceeds 5 GiB or the streamed count does; removed on `req` `aborted`/`error` → `{ upload: 'upload-<uuid>.hkb' }`
  - `POST /api/restores` `{ file } | { upload }`, optional `password` → `{ restoreId, plan }` or 422 `{ needsPassword: true, error }` (not 401: the client logs out on every 401)
  - `POST /api/restores/:id/apply` `{ deployments, settings }` → `{ ok: true }`; 404 `This restore expired, pick the backup again.`
  - `DELETE /api/restores/:id` → `{ ok: true }`

- [ ] **Step 1: Write the failing tests:** 401 without session for each route; 403 without CSRF on writers; download of `../etc/passwd` and of a foreign name → 404; download sets the attachment header; upload with `Content-Length` above the limit → 413 and no file in `.staging`; aborted upload leaves no file (destroy the request mid-stream) (Review Focus 3); full flow upload → prepare → apply → `GET /api/backups` shows `restore.running` false at the end; apply after expiry → 404 with the exact message (Review Focus 5).
- [ ] **Step 2: Run** `npx mocha test/api.backup.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes as thin wrappers around the services.
- [ ] **Step 4: Run** the file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 10: MCP tool `create_backup`

**Files:**
- Modify: `lib/transport/mcpTools.js` (new entry in `TOOLS`, write section)
- Test: `test/mcp.test.js`

**Interfaces:**
- Consumes: `createBackup` (Task 4).
- Produces: tool `create_backup`, `access: 'write'`, input `{ scope: z.enum(['all', 'deployments', 'settings']), deployments: z.array(z.string().min(1).max(64)).optional() }`; `deployments` required and non-empty when `scope === 'deployments'`; returns `{ file, size, createdAt, deployments, settings }`.

- [ ] **Step 1: Write the failing tests:** off by default (`isOnByDefault('create_backup') === false`); when switched on, `scope: 'settings'` returns `deployments: []`, `settings: true`; `scope: 'deployments'` without names → error `Name at least one deployment.`; the JSON of the answer contains neither the backup password nor any env value of the fixture; no password set → error `Set a backup password first.`
- [ ] **Step 2: Run** `npx mocha test/mcp.test.js`. Expected: new tests FAIL.
- [ ] **Step 3: Implement.** Description says agents can create backups, never read or restore them.
- [ ] **Step 4: Run** the file, then `npm run lint && npm run format:check && npm test`. Expected: PASS.

### Task 11: Backup page in Settings

**Files:**
- Create: `src/components/settings/BackupSettings.jsx`
- Create: `src/services/backup.js`
- Modify: `src/components/Settings.jsx` (`PAGES` gets `{ id: 'Backup', label: 'Backup', desc: 'Backups, schedule, restore' }`, `initialPage` type)
- Modify: `src/components/App.jsx` (keep `restoreState` from WS `restore_progress`, pass to `Settings`)
- Modify: `src/styles/settings.less`
- Test: `test/frontendServices.test.js`, `test/frontendViews.test.js`

**Interfaces:**
- Consumes: Task 9 routes, `fetchJson`, `fetchWithCsrf`, `copyText`, `ConfirmButton`, `Icon.jsx`.
- Produces in `src/services/backup.js`:
  - `export function formatBytes(n: number): string` (`'0 B'`, `'1.5 MB'`, `'223 MB'`)
  - `export function describeSchedule(schedule): string` (`'Off'`, `'Daily at 03:00'`, `'Sundays at 02:30'`)
  - `export function planItemWarnings(item: PlanItem): string[]` (exact texts below)
  - `export function settingsPlanLines(settings): string[]`

Exact copy for `planItemWarnings`:
- new: `Will be created and deployed.`
- existing: `Exists. Its configuration is replaced by the backup and it is redeployed.`
- existing with shared data: also `The running app is stopped right before the switch. Its current data is kept as .before-restore-<time> next to it.`
- plain-pm2: `A PM2 process with this name exists. It is stopped and removed from PM2, then the app is deployed.`
- folderAtPath: `An existing folder at <path> is kept as the previous release.`
- always: `Files that setup scripts read from elsewhere and SSH keys are not part of a backup.`

Page sections, top to bottom: Password (set/change, reveal and copy like `McpSettings.jsx`, note `Old backups keep the password they were made with.`); Create backup (deployment checkboxes all checked, a `Hawkeye settings` checkbox, button, then the new file offered as download); Backups list (time, trigger, size, contents; Download, Restore, Delete via `ConfirmButton`); Restore from file (file input → upload → same flow); Auto backup (enabled, daily/weekly, weekday, time, folder, keep). Restore flow: password prompt only on `needsPassword`; overview with one checkbox per item (checked) and the settings row; confirm via `ConfirmButton`; progress from `restoreState`.

- [ ] **Step 1: Write the failing tests** for the four helpers with the exact strings above, and a view test that renders `BackupSettings` with a fixture plan and asks for the `plain-pm2` warning text and the settings line `Needs a restart of pm2-hawkeye.`.
- [ ] **Step 2: Run** `npx mocha test/frontendServices.test.js test/frontendViews.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the page and helpers; `npm run build` must succeed.
- [ ] **Step 4: Run** the files, `npm run build`, then `npm run lint && npm run format:check && npm test`. Expected: PASS. Open the page in the dev setup (`npm run dev`, `http://localhost:3042`) and walk once through create, download, upload, prepare, cancel.

### Task 12: Documentation

**Files:**
- Modify: `README.md` (Backup and restore section: what is in a backup, what is not, password, schedule, restore behavior; MCP tool list gets `create_backup`)
- Modify: `CLAUDE.md` (architecture note on backups and restore; frontend tree gets `BackupSettings.jsx` under Settings; `GET /api/alerting/settings` filter now also guards `backup.*`)

- [ ] **Step 1:** Write both sections; no em dash.
- [ ] **Step 2: Run** `npm run format:check && npm test`. Expected: PASS.
