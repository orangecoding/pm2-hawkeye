---
title: "Hawkeye saves the PM2 process list after every healthy deploy, restart and rollback, so apps keep their variables when PM2 restarts"
author: Chriz
date: 2026-12-22
branch: master
id: l-cea6505b
scope: repo
status: active
replaces: l-1b7be1b3
src: agent
touches:
  - README.md
  - lib/service/deployRunner.js
  - lib/service/pm2Service.js
  - test/helpers/deployFixtures.js
  - test/pm2Service.test.js
  - test/releases.test.js
  - test/restoreService.test.js
---

## Decided
- PM2 never reads env files. When its daemon restarts it brings apps back from the last saved list, with the variables of that day. On 2026-12-22 three apps came back with new code and old variables and died at startup.
- So Hawkeye saves the list itself once an app passed the health check. A failed save is a warning in the run output, not a failed deploy: the app is up by then.
- Not saved after a failed deploy: the last list with healthy apps stays.

In the code: saveProcessList / dumpProcessList in lib/service/pm2Service.js, rememberProcessList in lib/service/deployRunner.js.

## Tried and ruled out
- A plain process restart to fix such an app: it keeps the old variables. Redeploy the same commit, or Save and restart.

## Watch out
- PM2's dump never calls back when it cannot write its file, hence the timeout.
- Tests that let a deploy succeed must pass a fake saveProcessList, or they overwrite the developer's real PM2 list.
- PM2 can show an app as "online" with 0 restarts although it threw at startup, and the health check without a health URL believes it.
