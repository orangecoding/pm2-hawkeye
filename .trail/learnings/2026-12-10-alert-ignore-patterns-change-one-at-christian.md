---
title: "Alert ignore patterns change one at a time on the server, and only an indented line continues a log entry"
author: Christian
date: 2026-12-10
branch: master
cost: { minutes: 33, tokens: 360649 }
id: l-597b8b75
scope: repo
status: active
src: agent
touches:
  - lib/service/alertingService.js
  - lib/service/processOperations.js
  - lib/storage/monitoringStorage.js
  - lib/service/logBackfill.js
  - lib/service/logBus.js
  - src/components/App.jsx
---

## Decided
- Clients change the ignore list one pattern at a time (add or remove). The server applies the change to the list it has stored, in one transaction with the alerts switch, and answers with the stored list. Sending the whole list from the client's copy lost patterns when two tabs edited within one 3 s process push, and a list still on screen after monitoring off/on was written back into the fresh row.
- One pattern per request also keeps the body far below the 16 KB JSON limit. A full list at the caps (50 x 500 chars) is about 25 KB and was refused with a bare 413.
- A pattern change for a process that is not monitored answers 404. The alerts switch alone on such a process stays a 200 no-op, the old contract.
- `\%` matches a literal percent sign. Leading and trailing spaces are dropped when a pattern is added (documented, mostly copy-paste noise). Dedupe ignores case because matching does.
- A log line, stamped or not, continues the previous entry only when it is indented. Before, every unstamped line was a continuation, so for a process without `--time` one write became one entry, and an ignore pattern matching one event silenced an unrelated error in the same write.
- A stderr primary line without a level label counts as `error`. That fallback existed, was dropped in commit d21cadd ("polishing") while the README kept promising it, and is restored.

## Tried and ruled out
- Optimistic concurrency (send the list version, answer 409 when stale): the user has to retry by hand, server-side add/remove needs no retry.
- Fixing only the README for the stderr fallback: without it an uncaught `Error: boom` never alerts at the default `['error']` threshold.

## Watch out
- With the stderr fallback, unlabelled `console.error` / `console.warn` output alerts at the default threshold. Ignore patterns are the way to mute known noise.
- Without `--time`, a flush-left closing `}` or `]` of a pretty-printed object is now its own entry.
- Matching skips a stored pattern without literal text (`%`, empty), so a bad row can never silence a process.

In the code:
- lib/service/processOperations.js: `changeAlertPrefs` (body fields `addAlertIgnorePattern`, `removeAlertIgnorePattern`, `alertsEnabled` on POST /api/notification-prefs)
- lib/service/alertingService.js: `ignorePatternParts`, `matchesIgnorePattern`, `normalizeIgnorePattern`, `applyIgnorePatternChange`
- lib/storage/monitoringStorage.js: `getAlertPrefs` (one cached statement per db handle, read only after the level threshold)
- lib/service/logBackfill.js: `isContinuationLine`, stderr fallback in `groupLogLines`; lib/service/logBus.js passes `stdout`/`stderr` per bus event
- src/components/App.jsx: `onChangeAlertIgnorePatterns`, `onToggleMonitoring` resets alert prefs locally
