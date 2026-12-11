---
title: "A failed auto-deploy is never retried, and its warning disappears one poll later"
author: Christian
date: 2026-11-17
branch: master
cost: { minutes: 3, tokens: 145809 }
id: l-74fdc9ca
scope: repo
status: active
src: agent
touches:
  - lib/service/branchWatcher.js
  - lib/service/deployRunner.js
---

## Decided
Nothing changed yet. Diagnosis only: when a push "sometimes does not deploy", the cause is a watcher-triggered deploy that failed once (usually a transient `git fetch` error over SSH). The watcher had already stored that commit as handled, so it never tries again until the next push, and the next successful poll wipes the error, so the UI shows nothing.

Evidence from the production logs (alerta, 2026-11-04): GitHub SSH failed on and off from 10:00 to 12:23 (192 poll failures across all apps). At 11:33:16 ls-remote worked and the watcher started a deploy of ea46399; at 11:33:32 the fetch failed with git exit 128. From 11:34 on, every poll saw remote == watch_last_commit and skipped. The user then redeployed by hand at 13:27.

## Tried and ruled out
- Watcher not running or hanging: all watched deployments are polled every 1 to 2 minutes, many successful auto-deploys in the logs, no stuck `deploying` flag (startup resets them anyway).
- A code regression: the watcher file has not changed since the v6 release (2026-10-23). The SSH failures were outside Hawkeye.

## Watch out
- The lastCommit loop guard only matters when the deploy failed before checkout (local HEAD != remote). Build or start failures already stop on local == remote. So removing the guard naively would loop on persistent checkout failures, e.g. an untracked file in the way of `checkout -B`, re-running pre_setup_script and alerting every interval. Any retry needs a bound or backoff.
- The error tail in captureCommand keeps only the last 3 output lines, which for git over SSH is just "Please make sure you have the correct access rights / and the repository exists." The real ssh line is lost. spawnStep errors carry no output at all, only the exit code.

In the code:
- lib/service/branchWatcher.js: checkDeployment stores `lastCommit: remote` before runDeploy (L211); needsDeploy returns false on remote === lastCommit (L125); the no-deploy branch writes `lastError: null` (L195).
- lib/service/deployRunner.js: captureCommand error detail `slice(-3)`; spawnStep rejects with `${cmd} exited with code ${code}`.
- Logs: MCP get_logs on process pm2-hawkeye, levels warn/error, grep "[WATCH]" and "[DEPLOY] Deployment failed".
