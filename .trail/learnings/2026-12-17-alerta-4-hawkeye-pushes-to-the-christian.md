---
title: "alerta 4: Hawkeye pushes to the hawkeye endpoint, topic is the bare process name"
author: Christian
date: 2026-12-17
branch: master
id: l-ab03b109
scope: repo
status: active
replaces: l-9369a92d
src: agent
touches:
  - lib/service/reporters/alerta.js
  - src/components/settings/AlertingSettings.jsx
  - lib/transport/router.js
---

## Decided
With alerta 4 the alerta reporter posts to `POST {url}/api/push` with `Authorization: Bearer <key>`, where the key (`alerta_...`) belongs to one alerta endpoint, `hawkeye`. That endpoint decides the targets, so the body names none. The topic is the bare process name (`toAlertaTopic`: anything outside [A-Za-z0-9_-] becomes `-`, cut at 64, `pm2` when nothing is left). The `hawkeye-` prefix went away because the endpoint already tells Hawkeye's pushes apart in alerta's inbox, and the prefix ate 8 of the 64 characters.

## Tried and ruled out
Keeping the list of alerta endpoint names (`reporter.alerta.endpoints`): alerta 4 refuses unknown body fields with 400, and the key alone picks the endpoint. Migration 017 deletes the stored list, the router keeps the key in RETIRED_ALERTING_KEYS so an old tab can still save.

## Watch out
The stored key keeps its name `reporter.alerta.apiKey` and its old value (the alerta 3 user key) after migration 017. Until the hawkeye endpoint key is pasted into Settings, Alerting, every alerta push fails (404 against alerta 3, 401 against alerta 4) and shows up as a [ALERTING] warning in Hawkeye's log.
