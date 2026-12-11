---
title: "Tests that send unauthenticated requests need their own client address, and no test may call a tool that talks to PM2"
author: Christian
date: 2026-11-11
branch: master
cost: { minutes: 22, tokens: 304478 }
id: l-00b8eeab
scope: repo
status: active
src: agent
touches:
  - lib/service/pm2Service.js
  - lib/service/processOperations.js
  - lib/service/deploymentOperations.js
  - lib/transport/router.js
  - lib/service/deployRunner.js
  - lib/storage/mcpSettingsStorage.js
  - lib/transport/mcpTools.js
  - lib/transport/mcp.js
  - test/setup.mjs
  - test/mcp.test.js
---

## Decided
- Every suite runs against one Express app with one per-client limit for unauthenticated requests (10 per minute). The existing suites already use most of it from 127.0.0.1, so a new test that sends requests without a session or with a wrong MCP key sets its own X-Forwarded-For (TRUST_PROXY=1 in tests).
- MCP tests only call tools that read the database. Anything that reaches pm2Service would make pm2.connect start a real PM2 daemon on the developer's machine.

## Tried and ruled out
- Adding the MCP 401 tests from the default address: unrelated tests in api.test.js then hit the 5 s penalty delay and time out, which looks like a flaky suite but is the shared window.

## Watch out
- Deploy runs in tests write to DEPLOY_BASE_DIR, which test/setup.mjs now points at a temp folder instead of the repository's apps/.

In the code:
- test/mcp.test.js and test/api.mcp.test.js use addresses from 203.0.113.0/24.
- Limit: UNAUTH_MAX_REQUESTS / UNAUTH_WINDOW_MS in lib/config.js, checked by checkUnauthWindow in lib/security/auth.js.
