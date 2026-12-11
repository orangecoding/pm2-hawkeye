---
title: "Deployed version means the package.json version, else the short commit, and deploy history follows the metrics retention but always keeps the last three"
author: Christian
date: 2026-12-10
branch: master
cost: { minutes: 14, tokens: 307764 }
id: l-739309d8
scope: repo
status: active
src: agent
touches:
  - lib/service/branchWatcher.js
  - lib/service/deployRunner.js
  - lib/service/deploymentOperations.js
  - lib/service/metricsScheduler.js
  - lib/storage/deploymentStorage.js
  - lib/storage/migrations/012.deployment-history.js
  - lib/transport/mcpTools.js
  - lib/transport/server.js
  - package.json
  - public/app.js
---

## Decided
- "Version" of a deployed app is the `version` field of its package.json; when there is none the short commit SHA stands in. The commit is stored too, so the timeline shows both when the app never bumps its version.
- Every successful deploy is recorded with who started it: manual (dashboard), watcher (auto-deploy), mcp (AI agent). Failed deploys are not recorded: they never put a version live.
- History rows are purged with the metrics retention (so chart markers cover the whole chart window) but the newest three per deployment always stay, so the sidebar version and the "last 3 deploys" tile work for apps that rarely deploy.
- Deploys are shown on the CPU chart as vertical dashed lines. The user asked for a "horizontal line"; a deploy is a moment in time, so it is vertical on a time axis.
- Apps deployed before the history existed get one row read from disk at startup, with no trigger (shown as "Earlier").

## Tried and ruled out
- Reading the version from disk on every GET /api/deployments: one git spawn per deployment per 60 s poll, and it would not know who deployed.
- Running the startup backfill in the background: the branch watcher could deploy while the backfill reads the directory and file a new revision under the old date. It is awaited before the services start.

## Watch out
- Marker labels on the chart are placed by a fixed width (64 px) and collide by interval, not by line distance; a label near the right edge flips to the left of its line. The newest label wins a collision.

In the code: lib/storage/migrations/012.deployment-history.js, recordDeploy / purgeOldDeployHistory in lib/storage/deploymentStorage.js, readDeployedRevision / backfillDeployHistory in lib/service/deployRunner.js, placeMarkers in src/services/chart.js, DeployTimeline in src/components/MetricsPanel.jsx.
