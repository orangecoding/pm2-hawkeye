---
title: "The MCP access key is stored in plain text and always shown in Settings; read tools on by default, write and delete tools off"
author: Christian
date: 2026-11-11
branch: master
cost: { minutes: 21, tokens: 281523 }
id: l-7f4dd2c0
scope: repo
status: active
src: agent
touches:
  - lib/transport/router.js
  - lib/service/deployRunner.js
  - lib/transport/ws.js
---

## Decided
- The MCP server key is stored in plain text and can be revealed and copied in Settings at any time, like the Alerta API key. Christian chose this so the Claude Code snippet in Settings is always ready to copy.
- When the MCP server is turned on for the first time, only the read tools are enabled. Tools that change state (restart, deploy, log level, actions) and the destructive ones (delete process, delete deployment) exist but start off and must be turned on one by one.
- Delete tools are offered over MCP at all, but only behind their own toggle, marked destructive.
- The mockup is built and approved first, implementation only after the OK.

## Tried and ruled out
- Show the key once and store only a hash (the GitHub token pattern). Safer if the SQLite file leaks, but then the Settings snippet can only carry a placeholder after the first view. Rejected for usability: Hawkeye is a single-admin tool, and the logged-in admin can already deploy arbitrary code.
- All tools on by default, or all off. All on makes a fresh key a remote code execution key right away; all off makes the server useless until configured.

## Watch out
- The key stays secret only as long as the transport is encrypted. Over plain HTTP it travels in clear text, so the UI shows a TLS hint when the page is opened over http.
- MCP settings share the key/value table with alerting. The alerting GET must keep filtering to its known keys, or the Alerting page posts the mcp.* keys back and its save fails with "Unknown settings keys".

In the code:
- Settings keys planned: `mcp.enabled`, `mcp.key` (`hk_` + 32 random bytes base64url), `mcp.tools` (JSON of overrides only, so new tools get their default).
- Known-keys filter on `GET /api/alerting/settings` in lib/transport/router.js (`KNOWN_ALERTING_KEYS`).
- Mockup: Claude Design canvas "Hawkeye MCP Settings".
