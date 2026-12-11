# Run Process as Root Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A per-deployment "Run process as root" checkbox that makes deploy, redeploy, start and restart run the app as root through `sudo`, with stop, restart and delete still working.

**Architecture:** pm2 runs `bin/hawkeye-root-node` (a bash wrapper that belongs to the normal user) as the interpreter. The wrapper starts `sudo -n -E -C 5 -- <node> --require lib/service/rootGuard.cjs ...` and holds a FIFO on the root process's fd 4. Closing the FIFO makes the guard stop its own process. `lib/service/rootProcess.js` owns the paths, the pm2 options for root and the sudo preflight. Deploy and pm2Service call it.

**Tech Stack:** Node 24 ESM, bash 3.2 (macOS `/bin/bash`), pm2 7, better-sqlite3, React 19, Mocha.

**Spec:** `docs/superpowers/specs/2026-12-10-run-as-root-design.md`

## Global Constraints

- When the flag is off, pm2 options stay exactly as today, apart from an explicit `treekill: true` (pm2's default).
- Root requires `exec_mode` fork and a node interpreter (`node`, or a path whose basename is `node`).
- sudo is always called as `/usr/bin/sudo -n -E -C 5 --`. It never prompts and never falls back to the normal user.
- MCP tools cannot set `runAsRoot`. `update_deployment` keeps the stored value.
- No em dash in code, comments, docs or UI copy. Single quotes. JSDoc on every new function.
- Never commit (user rule): the commit steps of the template are dropped.

## Review Focus

- Wrapper gets SIGKILL (pm2 after `kill_timeout`): the root child must still exit. Covered by the lifecycle test in Task 1.
- Root app ignores the stop signal: the guard SIGKILLs it after `kill_timeout`. Task 1 test with a child that traps SIGINT.
- sudo rule missing or incomplete: a clear message, no hang. Task 2 mapping tests and a `timeout` on the preflight.
- Turning root off for a process that ran as root: the interpreter, `node_args` and `treekill` revert, which the post-start verification checks. Task 3 test.
- A redeploy where pm2 keeps the old interpreter: verification throws instead of reporting success. Task 3 test.

---

### Task 1: Wrapper and guard

**Files:**
- Create: `bin/hawkeye-root-node` (bash, mode 755)
- Create: `lib/service/rootGuard.cjs`
- Test: `test/rootProcess.test.js` (lifecycle part)

**Interfaces:**
- Produces: the wrapper contract `hawkeye-root-node <node> [node args...] <script> [args...]`, which execs `/usr/bin/sudo -n -E -C 5 -- "$@"` in the background with fd 4 = read end of a private FIFO, writes the received signal name (`SIGINT`/`SIGTERM`/`SIGHUP`) to the FIFO on that signal, closes it, waits for the child and exits with its status.
- Produces: the guard, which reads fd 4 with `net.Socket({ fd: 4 })`, unref'd. On end or close it sends itself the received signal name (allowlist above, default `SIGINT`), and after `Number(process.env.kill_timeout) || 1600` ms it sends `SIGKILL` (timer unref'd). It does nothing when fd 4 is not open.

- [ ] Test `stops the root child when the wrapper gets SIGINT, and exits only after it`: copy the wrapper to a temp dir with `/usr/bin/sudo` replaced by a fake that drops options up to `--`, then runs the command as a child while ignoring INT/TERM/HUP itself. Spawn it with a node child that writes its pid to a file and lingers 300 ms on SIGINT. Send SIGINT to the wrapper. Assert that the child pid is gone by the time the wrapper's `exit` event fires.
- [ ] Test `ends the root child when the wrapper is SIGKILLed`: same setup, SIGKILL the wrapper, then assert the child pid is gone within 3 s.
- [ ] Test `kills a child that ignores the stop signal after kill_timeout`: child traps SIGINT and never exits, `kill_timeout=300`. Assert the child is gone within 2 s of SIGINT.
- [ ] Implement the wrapper and guard. Run `npx mocha test/rootProcess.test.js`, expect PASS.

### Task 2: rootProcess module (paths, options, preflight)

**Files:**
- Create: `lib/service/rootProcess.js`
- Test: `test/rootProcess.test.js`

**Interfaces:**
- Produces:
  - `ROOT_WRAPPER_PATH`, `ROOT_GUARD_PATH` (absolute strings)
  - `isRootInterpreter(interpreter: string|undefined): boolean`, true when equal to `ROOT_WRAPPER_PATH`
  - `isNodeInterpreter(interpreter: string|undefined): boolean`, true for empty, `node`, or a basename of `node`
  - `resolveExecutable(name: string, searchPath = process.env.PATH): string|null`, where an absolute name is returned when executable
  - `rootStartOptions({ interpreter, interpreterArgs }): { interpreter, interpreter_args, treekill: false }`, which throws `Error('Run as root: node interpreter "<x>" not found on PATH.')`
  - `explainRootFailure(stderr: string, code: number|null, nodePath: string): string`
  - `checkRootAccess(nodePath: string, { run }?): Promise<void>`, which runs the wrapper with `[nodePath, '-e', 'process.exit(process.getuid() === 0 ? 0 : 3)']` under a 15 s timeout and throws `Error(explainRootFailure(...))` unless the exit code is 0

- [ ] Mapping tests for `explainRootFailure`: `sudo: a password is required` gives a message containing `NOPASSWD`. `not allowed to preserve the environment` gives `SETENV`. `not permitted to use the -C option` gives `closefrom_override`. Code 3 gives `not as root`. Every message names `nodePath` and the README section `Run a process as root`.
- [ ] Tests for `rootStartOptions` (args order `[node, '--require', ROOT_GUARD_PATH, ...user]`, `treekill: false`, throws when not found), `isNodeInterpreter`, and `checkRootAccess` with an injected `run` (resolves on 0, rejects with the mapped message otherwise).
- [ ] Implement, then run the tests and expect PASS.

### Task 3: Storage, validation, deploy

**Files:**
- Create: `lib/storage/migrations/013.deployment-run-as-root.js` (`ALTER TABLE deployments ADD COLUMN run_as_root INTEGER NOT NULL DEFAULT 0`)
- Modify: `lib/storage/deploymentStorage.js` (`createDeployment`, `updateDeployment`: `runAsRoot`)
- Modify: `lib/service/deploymentOperations.js` (`parseDeploymentFields`: `runAsRoot: body.runAsRoot === true`. Reject root with cluster mode (`Run as root works in fork mode only.`) or a non-node interpreter (`Run as root needs the node interpreter.`). `deploymentToFields`: `runAsRoot`.)
- Modify: `lib/service/deployRunner.js` (`buildPm2Options` merges `rootStartOptions` when `run_as_root === 1`, else `treekill: true`. `activateDeployment` takes an injectable `checkRootAccess` and calls it before `startProcess` when root. The verification checks `exec_interpreter` against the requested interpreter whenever either side is the wrapper, plus `treekill`.)
- Test: `test/storage.deployments.test.js`, `test/deployRunner.test.js`, `test/api.deploy.test.js`, `test/api.mcp.test.js` or `test/mcp.test.js`

- [ ] Tests: the flag round-trips through create and update (default 0). PUT with `runAsRoot: true` stores 1. Cluster mode plus root gives 400. `activateDeployment` with root passes the wrapper and guard options to `startProcess` and calls `checkRootAccess` first. With root off it passes `interpreter: 'node'` and `treekill: true`. A failed `checkRootAccess` means `startProcess` is never called. pm2 keeping the old interpreter makes it reject. MCP `update_deployment` keeps `run_as_root`.
- [ ] Implement, then run the focused tests and expect PASS.

### Task 4: Start and restart preflight

**Files:**
- Modify: `lib/service/pm2Service.js` (`restartProcess`, `startStoppedProcess`: when `isRootInterpreter(proc.pm2_env.exec_interpreter)`, `await checkRootAccess(proc.pm2_env.node_args[0])` before the pm2 call. Log the failure with `[PROCESS]`.)
- Test: `test/pm2Service.test.js` if an injection point exists. Otherwise covered by `checkRootAccess` tests plus the manual check.

### Task 5: UI

**Files:**
- Modify: `src/components/DeployModal.jsx`: an `Option` titled "Run as root" (summary `Root` / `Normal user`) with a `Toggle` labelled "Run process as root" and a warning paragraph. Payload `runAsRoot`.
- Modify: `src/components/DeployPanel.jsx`: a `Row label="Runs as"` showing `root` or `normal user`.
- Verify: `npm run build` succeeds, and the form shows the warning in the dev server.

### Task 6: Docs and checks

- README `## Deploy`: a `### Run a process as root` section covering why, the sudoers lines, what the rule grants, the limits, and how to check it.
- CLAUDE.md Architecture Notes: one bullet on the wrapper and guard.
- Run `npm test`, `npm run lint`, `npm run format:check`, all clean.
