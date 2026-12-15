---
title: "A cluster app is one app in the UI, addressed by its name, and every action reaches all its instances"
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 27, tokens: 421670 }
id: l-881b5dee
scope: repo
status: active
src: agent
touches:
  - lib/service/pm2Service.js
  - lib/service/processOperations.js
  - src/services/instances.js
  - src/styles/process-list.less
  - lib/service/metricsScheduler.js
  - lib/service/logLevelService.js
  - lib/transport/ws.js
  - src/components/MetricsPanel.jsx
  - src/components/App.jsx
---

## Decided
- The unit of the dashboard is the app: every PM2 process with one name. The server groups them (buildProcessList via summarizeApp), not the client, so the process list, the WS details and the MCP tools sum the same way: CPU, memory and restarts summed, status online while any instance runs, pid only for one instance, each instance listed under `instances`.
- The client selects an app by its PM2 name, never a pm_id. A name stays valid when PM2 replaces the processes (a fork/cluster switch deletes and starts the app, new pm_ids). The WS stream no longer clears itself when the details come back empty; the client deselects once the list drops the app. It re-sends select when an orphan runs again, since the key does not change.
- An id resolves as the PM2 CLI reads it (matchInstances): a pm_id is that one instance, a name every instance. Hawkeye never passes the name itself to PM2 (it would read `all` as every process and an unknown word as a namespace); it loops over the pm_ids.
- Restart goes instance by instance (sequential pm2.restart per pm_id), so a cluster app keeps answering. Start only acts on instances that do not run, because pm2.start on a running id restarts it. Actions run on every running instance and their replies are concatenated; the log level is sent to all running instances (setLevels).
- Stored metrics sample the app: CPU and memory summed, application metrics combined by their declared agg_type (sum, avg, min, max), average when none is declared. The scheduler used to keep only the last instance of a name (a Map keyed by name).

## Tried and ruled out
- Grouping on the client only: the WS details of the selected app would still be one instance, and the summing would live in two places.
- Showing every instance as a row or an instance switcher on the page: the instances table in the Metrics tab shows them all at once, live, without a second selection state.

## Watch out
- tx2.metric() drops agg_type (only counters, meters and histograms carry one, 'avg'), so a tx2 gauge is averaged across instances. A sum needs @pm2/io's agg_type or the agg_type set on the tx2 metric entry.
- A numeric app name equal to some pm_id is unreachable by name, in Hawkeye as in PM2 itself.
- max_memory_restart is per instance, so the memory chart of a cluster app draws no limit line.

In the code: lib/service/pm2Service.js (matchInstances, findInstances, summarizeApp, groupByApp, extractAppMetrics, buildProcessDetails, findOnlineProcess), lib/service/processOperations.js (planLifecycle, runLifecycle, triggerAction, removeProcess), lib/service/metricsScheduler.js (sampleMonitoredApps), lib/service/logLevelService.js (setLevels), lib/transport/ws.js (buildProcessList, selectProcess), src/services/instances.js, src/components/MetricsPanel.jsx (InstancesTable).
