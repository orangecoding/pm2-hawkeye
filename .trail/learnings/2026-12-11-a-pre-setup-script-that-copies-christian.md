---
title: "A pre-setup script that copies files into the app path reaches the running release, not the one being deployed"
author: Christian
date: 2026-12-11
branch: master
cost: { minutes: 101, tokens: 1493064 }
id: l-05203dbf
scope: repo
status: active
src: agent
touches:
  - lib/service/deployRunner.js
  - lib/service/branchWatcher.js
  - docs/superpowers/specs/2026-12-11-backup-restore-design.md
  - docs/superpowers/plans/2026-12-11-backup-restore.md
  - test/backupArchive.test.js
  - lib/service/backupArchive.js
  - test/backupSettings.test.js
  - test/api.settings.test.js
  - lib/service/hawkeyeEnv.js
  - lib/service/backupSettings.js
---

## Decided
No code change. A watcher deploy that stops with "Files of the running release would be lost" is the release-folder safety net doing its job: the app keeps data in its own folder and the deployment has no Shared paths. The fix is configuration (Shared paths), then one deploy by hand, because the watcher marks that failure permanent and does not retry the same commit after the record is edited.
- Every backup lands in the backup folder (by hand, auto, MCP); the page lists them with Download. One lock is shared by backup and restore.
- Chriz decided that every key of Hawkeye's .env is backed up and restored, AUTH_*, PORT and DEPLOY_BASE_DIR included. The MCP key is only taken from a backup when the server has none.
- A wrong backup password answers 422 with needsPassword. The client's fetchJson sends every 401 to the login page.
- A restore never drops live data. Replaced shared data and an overwritten env file are kept as .before-restore-<stamp>. A failed deploy of an existing app gets its data, record and env file back. For new or plain-PM2 items only the shared paths the backup brings are set aside, and the plan names them.
- The hook that swaps data stops the app by name, so every cluster instance stops. Its undo stops it again first. runDeploy starts the running release again when it fails after the hook but before the switch.
Chriz found the first Backup page unusable: password on top, a heading over every single button, the restore overview popping up above everything. It was rebuilt after a Claude Design mockup he approved:
- The list of backups is the page. "Restore from file" and "Back up now" sit in a toolbar above it; "Back up now" opens an inline chooser in place of the toolbar.
- Below the list one "Settings" card with a label column: automatic backup, keep and folder share one Save (they apply to every backup, not only the automatic one), the password is its own row with show, copy and Change.
- Until a backup password is set, a card asking for it comes first and the Settings card is hidden. "Restore from file" still works then, it asks for that backup's password.
- A restore replaces the page: password step, overview, progress. Each has a "Backups" back link.

## Tried and ruled out
- Treating it as a bug in the leftover check: shared paths are excluded correctly, the prod deployments simply had none set.
- Renaming only the database file of a shared path. Its -wal/-shm stayed behind, and SQLite then replayed the live WAL onto the restored file. Every move takes -wal, -shm and -journal along.
- scrollIntoView for the restore overview in Settings. It also scrolls the overflow-hidden .modal and shifts the dialog. Scroll .settings-body instead.
- chmod 700 on an existing backup folder. It fails on mounts and locks out shared folders. Only folders Hawkeye creates get 700.

## Watch out
- Pre-setup runs before the clone, in DEPLOY_BASE_DIR. With releases the app path is a symlink to the live release, so a script like `cp <file> <deploy_path>/conf` writes into the old release and the new one never sees it. Copying config into the new release belongs in post-setup, which runs inside the new release.
- For a file the repo tracks (Fredy's conf/config.json) this was already a no-op before releases: the old in-place deploy reverted it with reset --hard.
- Editing a deployment does not clear a permanent watcher failure (kept in memory, retryAt Infinity). Only a new commit, a deploy by hand or a Hawkeye restart does.

In the code:
- lib/service/deployRunner.js runDeploy: pre_setup via runScript(..., config.DEPLOY_BASE_DIR) before newBuildDir/clone; post_setup runs in releaseDir.
- lib/service/deployRunner.js findLeftovers: untracked/ignored files of the running release missing in the new one, shared paths and node_modules excepted.
- lib/service/branchWatcher.js checkDeployment: failedDeploys entry with retryAt Infinity for result.permanent; cleared only by a new remote commit or last_deployed_at moving past failedAt.
- Prod case: fredy_self and fredy-demo, SQLite in db/ (Fredy ignores db/*.db*), shared_paths empty.
- Node's default requestTimeout (5 min) kills large uploads. server.requestTimeout is 4 h; behind nginx client_max_body_size must be raised.
- res.download ignores paths with a dot segment unless dotfiles: 'allow' is set, and backup folders under DEPLOY_BASE_DIR must be dot folders.
- When a deploy rolls back inside runDeploy, the previous release still restarts with the backup's configuration. The record and env file are put back only after runDeploy returns.

In the code: lib/service/restoreService.js (swapSharedData, renameWithSideFiles, keepEnvFile), lib/service/deployRunner.js (activating flag), lib/service/backupArchive.js (err.syscall rethrown), lib/transport/server.js (REQUEST_TIMEOUT_MS), src/components/settings/BackupSettings.jsx.
Do not put a quiet Cancel button next to a ConfirmButton in a footer. Once the ConfirmButton asks, its own Cancel appears right beside the footer one and there are two Cancel buttons in a row. The back link at the top of the restore view is the way out.

In the code: src/components/settings/BackupSettings.jsx (state, requests, list view), src/components/settings/BackupRestore.jsx (RestoreUnlock, RestoreOverview, RestoreProgress), wording in src/services/backup.js, styles in the Backup block of src/styles/settings.less. ConfirmButton got an optional ariaLabel for the icon-only delete button.
