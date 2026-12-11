---
title: A failed auto-deploy is retried with doubling pauses instead of being dropped until the next push
author: Christian
date: 2026-11-17
branch: master
cost: { minutes: 6, tokens: 123836 }
id: l-a6a814c1
scope: repo
status: active
replaces: l-74fdc9ca
src: agent
touches:
  - CLAUDE.md
  - README.md
  - lib/service/branchWatcher.js
  - lib/service/deployRunner.js
  - test/branchWatcher.test.js
  - test/deployRunner.test.js
---

## Decided
The watcher records a commit as deployed only after its deploy succeeded. A failed one is retried after 1, 2, 4 ... poll intervals, capped at 60 min, with no give-up: it stops when the deploy works, a newer commit arrives, or a manual deploy succeeds. Only the first failure of a commit alerts; the error stays visible in the UI meanwhile. Why: one transient SSH failure on 2026-11-04 left alerta's commit undeployed for two hours, with the warning gone a minute later.

The retry also runs when the commit is already checked out, because install and build run after the checkout (a registry outage there is transient too).

## Tried and ruled out
- Giving up after N attempts: the Nov 4 SSH outage lasted 2.5 h, a small N would have lost the commit again. Hourly retries of a broken build are cheap.
- Storing the retry state in the database: needs a migration for little gain. After a restart a commit that failed before checkout is tried again anyway, since it never counted as deployed.

## Watch out
- Restart edge: if install or build failed after checkout and Hawkeye restarts, the retry state is gone and local HEAD equals remote, so that commit is not retried and its warning clears. Accepted.
- watch_last_commit now means last successful watcher deploy; the Deploy tab labels it "Last deployed commit".

In the code:
- lib/service/branchWatcher.js: failedDeploys map, retryDelayMs, needsDeploy (failure check comes before the local HEAD check), checkDeployment (exported, `now` for tests).
- lib/service/deployRunner.js: exitMessage keeps the lines up to git's last fatal: line, so ssh's "Permission denied (publickey)" survives; spawnStep now appends its output tail too.
- test/branchWatcher.test.js runs checkDeployment against a local bare repo with a failing pre-setup script; the git helper disables hooks and signing because global hooks on dev machines take seconds.
