---
title: "Per-process alert ignore patterns use % as the only wildcard and are matched by ordered substring search, not a regex"
author: Christian
date: 2026-12-08
branch: master
cost: { minutes: 12, tokens: 175921 }
id: l-6e2a9908
scope: repo
status: active
src: agent
touches:
  - lib/storage/migrations/011.alert-ignore-patterns.js
  - lib/service/alertingService.js
  - lib/storage/monitoringStorage.js
  - src/components/ManagePanel.jsx
---

## Decided
A monitored process can carry patterns of log messages that never raise an alert. A pattern matches wherever it appears in the whole log entry (continuation lines included), case ignored. `%` stands for any text, line breaks included; every other character is literal. Matching looks up the parts between the `%` signs in order with `indexOf`, which is linear and exact for this syntax.
An ignored entry is still stored and shown under Logs, and it does not start a throttle window, so a real error right after it still alerts. The check runs after the level threshold, so the cost only hits entries that would alert.
A pattern made of nothing but `%` (and spaces) is refused: it would mute everything, and the alerts switch already does that. Limits: 50 patterns, 500 characters each.

## Tried and ruled out
Compiling patterns to a regex with `[\s\S]*?` per `%`. With several wildcards and a long entry that does not match (a stack trace), backtracking grows polynomially with the number of `%` and can block the event loop for seconds. Exposing raw regex to users has the same problem and is harder to type.

## Watch out
Text between `%` signs is literal: `%Registration not started%` does NOT match "Registration has not yet started"; `%Registration%not%started%` does. The patterns live on the monitoring record, so turning monitoring off deletes them along with `alerts_enabled`.

In the code:
- lib/service/alertingService.js: `matchesIgnorePattern`, `normalizeIgnorePatterns`, check in `evaluateAndDispatch` after the level threshold
- lib/storage/migrations/011.alert-ignore-patterns.js: `monitored_processes.alert_ignore_patterns` TEXT JSON array, default '[]'
- lib/storage/monitoringStorage.js: `getAlertIgnorePatterns`, `setAlertIgnorePatterns`, `getAllAlertPrefs` parses the column
- POST /api/notification-prefs accepts `alertIgnorePatterns` (optional, next to `alertsEnabled`) and answers with the normalized list
- UI: `AlertIgnorePatterns` row in src/components/ManagePanel.jsx, handler `onSetAlertIgnorePatterns` in App.jsx (not optimistic)
