# Deploy env file editor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Create and edit a deployment's absolute-path .env file from the deploy form, plus "Save and restart" that applies the configuration without a build.

**Architecture:** A small `lib/service/envFile.js` validates, reads and writes env files (sync, atomic, mode 600). The deployment create/update operations take an optional `envFileContent` and write it before saving the record. `runRestart` in deployRunner re-activates the PM2 process from the saved configuration and runs the health check; it is a third run kind next to deploy and rollback.

**Tech Stack:** Node ESM, Express, mocha/chai, React (esbuild), less.

**Spec:** `docs/superpowers/specs/2026-12-11-deploy-env-file-design.md`

## Global Constraints

- Editable path: absolute, `path.posix.normalize(p) === p`, ≤ 500 chars, basename `.env`, `.env.<x>` or `<x>.env`.
- Never `config.ENV_FILE_PATH` (compare resolved and realpath), never inside `deploy_path`, `releasesDir(deploy_path)`.
- Existing target must be a regular file (lstat), not a symlink or folder.
- Content ≤ 64 KiB (65536 bytes UTF-8), no `\0`; `\r\n` → `\n`; ends with `\n` unless empty.
- File mode 0o600, created folders 0o700, write via temp file in the same folder plus rename.
- MCP never reads or writes the file.
- No commits unless Chriz says "commit".

## Review Focus

- Path typed while the form loads (half-typed `/opt/to`): the read endpoint answers `editable:false` with a reason, the form shows no editor and no error toast. Test in Task 1 (`checkEnvFilePath('/opt/to')`).
- Untouched editor on save: no `envFileContent` sent, file not rewritten (mtime unchanged). Test in Task 2.
- Env file path pointing into the live release (`<deploy_path>/.env`): rejected with a message naming shared paths. Test in Task 1.
- Save and restart on a deployment that never deployed: 409 "Deploy it once first." Test in Task 3.
- Hawkeye's own .env through a symlinked folder: rejected. Test in Task 1.

---

### Task 1: envFile module

**Files:**
- Create: `lib/service/envFile.js`
- Test: `test/envFile.test.js`

**Interfaces:**
- Produces:
  - `checkEnvFilePath(value: unknown, { deployPath?: string }) → { ok: true, path: string } | { ok: false, error: string }`
  - `normalizeEnvContent(value: unknown) → { ok: true, content: string } | { ok: false, error: string }`
  - `readEnvFile(path: string) → { exists: boolean, content: string }` (throws for a non-regular file)
  - `writeEnvFile(path: string, content: string) → void`

- [ ] Tests: relative, `/opt/to` (bad name), `/a/../b/.env`, `/x/config.json`, `<deployPath>/.env`, `<releases>/x/.env`, Hawkeye's ENV_FILE_PATH and the same file through a symlinked folder → `ok:false`; `/opt/x/.env`, `/opt/x/.env.production`, `/opt/x/app.env` → ok. Content: CRLF normalized, trailing newline added, NUL and > 64 KiB rejected. write creates missing folders (0o700), file mode 0o600, overwrites, refuses a symlink target. read of a missing file → `{exists:false, content:''}`.
- [ ] Implement, run `NODE_ENV=test npx mocha test/envFile.test.js` → pass.

### Task 2: create/update write the file, read endpoint

**Files:**
- Modify: `lib/service/deploymentOperations.js` (`startDeployment`, `editDeployment`, new `readDeploymentEnvFile`)
- Modify: `lib/transport/router.js` (GET `/api/deployments/env-file`)
- Test: `test/api.deploy.test.js`

**Interfaces:**
- Consumes: Task 1.
- Produces: body field `envFileContent?: string`; `GET /api/deployments/env-file?path=&deploymentId=` → `{ path, editable, reason?, exists, content }`.

- [ ] Tests: PUT with `pm2Options.env_file` absolute in tmp + `envFileContent` writes the file (mode 600); PUT without `envFileContent` leaves mtime unchanged; POST/PUT with relative env_file plus content → 400; GET env-file for missing file → `exists:false, editable:true`; for `relative/.env` → `editable:false`.
- [ ] Implement: validate content and path before any DB change; write, then create/update. Run tests → pass.

### Task 3: runRestart and the restart route

**Files:**
- Modify: `lib/service/deployRunner.js` (`runRestart`), `lib/service/deploymentOperations.js` (`startRestart`), `lib/transport/router.js` (POST `/api/deployments/:deploymentId/restart`)
- Test: `test/releases.test.js`, `test/api.deploy.test.js`

**Interfaces:**
- Produces: `runRestart(deployment, { ops }) → Promise<{ ok, error? }>`, run kind `'restart'`, stages `start`, `health`, `done`/`error`; `startRestart(id) → { ok, deploymentId } | OperationError` (404, 409 running, 409 never deployed).

- [ ] Tests: after a deploy, change the env file, `runRestart` → fake PM2 got the new value in `env`; crashing app → `ok:false`, error starts with `Health check failed`; route 404 and 409.
- [ ] Implement, run → pass.

### Task 4: UI

**Files:**
- Modify: `src/services/deployment.js` (`planRestart`, run kind from first event `start`), `src/components/DeployModal.jsx` (editor, "Save and restart"), `src/components/App.jsx` (`onSaveAndRestart`), `src/components/DeployPanel.jsx` (restart run texts), `README.md`
- Test: `test/frontendViews.test.js`

- [ ] Tests: `planRestart(d).map(s=>s.stage)` → `['start','health']`; a run whose first event is stage `start` gets kind `restart`.
- [ ] Implement; editor loads via the read endpoint (debounced 300 ms) when the path is absolute; sends `envFileContent` only when edited. Run full suite, eslint, prettier, build; check in the browser against an isolated instance.
