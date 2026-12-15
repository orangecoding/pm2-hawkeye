---
title: Deploys reload cluster apps instance by instance; switching fork and cluster mode replaces the process
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 14, tokens: 260284 }
id: l-0326a3c5
scope: repo
status: active
src: agent
touches:
  - lib/service/pm2Service.js
  - lib/service/deployRunner.js
  - lib/service/deploymentOperations.js
  - src/components/DeployModal.jsx
---

## Decided
- Every activation (deploy, Save and restart, rollback, restore) starts or reloads the app with PM2's startOrReload, not pm2.start. In cluster mode PM2 starts a new worker per instance and stops the old one only once the new one listens (or sent ready with wait_ready, or listen_timeout ran out), so the app keeps answering. In fork mode it is the same restart as before. The user asked for cluster deploys to be rolling (planned for fredy_tracking).
- A switch between fork and cluster deletes the app and starts it fresh: PM2 drops exec_mode from the new config on restart and reload. The run log says the app is down until then. Before, Hawkeye refused the switch and asked to change it in PM2 by hand.
- A reload keeps the number of instances. A changed count is applied with pm2.scale after the reload (scale clones the first, already reloaded instance), and activation then checks that exactly that many run.
- The form offers a "Cluster mode" toggle with 1 to 10 instances; the server accepts fork with one instance or cluster with 1 to 10 (no -1 per core any more). Validation sits in parseDeploymentFields, so MCP is covered too.

## Tried and ruled out
- Forcing one-at-a-time reloads: PM2 reloads two instances at once when there are more than two (CONCURRENT_ACTIONS). The only per-call override is a `parallel` key in the env object, which would also land in the app's environment. Not needed anyway: old workers stay until their replacements listen, so there is no gap.
- pm2.reload(name): takes no options object, so a new env, script args or memory limit would never reach the app.

## Watch out
- No public PM2 API reloads from an options object; startProcess calls pm2._startJson(options, {}, 'reloadProcessId'), which the PM2 CLI's startOrReload uses. A test in pm2Service.test.js fails when a PM2 update drops it.
- Smoke-tested against a real, isolated PM2 daemon (PM2_HOME in a temp dir): cluster reloads and 2->4->3 scaling had 0 failed requests out of ~120, a fork restart and a mode switch about 20 failed polls (~250 ms).
- Each cluster instance gets its own sidebar row (one per pm_id); nothing groups them yet.

In the code: lib/service/pm2Service.js (startProcess, scaleProcess), lib/service/deployRunner.js (activateDeployment, replacesProcess, expectedInstanceCount, restartPhrase), lib/service/deploymentOperations.js (parseRunMode, MAX_CLUSTER_INSTANCES), src/components/DeployModal.jsx (cluster toggle).
