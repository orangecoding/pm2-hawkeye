---
title: "The SQL editor lives in a shadow root because the CSP blocks CodeMirror's injected styles"
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 64, tokens: 764327 }
id: l-f2e9ce8e
scope: repo
status: active
src: agent
touches:
  - lib/service/systemProcesses.js
  - test/systemProcesses.test.js
  - src/services/systemProcesses.js
  - src/services/preferences.js
  - src/components/SystemProcesses.jsx
  - src/services/views.js
  - src/styles/system-processes.less
  - lib/service/sqlSqliteWorker.js
  - lib/service/sqlValues.js
  - lib/service/sqlSqlite.js
---

## Decided
CodeMirror 6 adds its styles at runtime through style-mod. In the main document style-mod writes a <style> element, and Hawkeye's CSP (`style-src 'self'`) blocks it: the editor rendered unstyled, gutter stacked above the text, huge placeholder. Inside a shadow root style-mod uses a constructed stylesheet (adoptedStyleSheets), which the CSP does not govern. So the editor mounts into a shadow root on its host div and passes that root to EditorView. CSS custom properties inherit into the shadow tree, so the theme keeps using the design tokens.
Screenshots for GitHub releases are taken with demo data. The process table shows full command lines (paths, sometimes tokens in arguments) and the SQL Explorer shows real database names, so a picture of the live machine can leak things into a public release. The demo data is injected in the browser: a script added before the page loads wraps JSON.parse to replace the `processes` and `system_processes` WebSocket messages, and wraps fetch to answer the /api/sql/* requests. The backend for the shots runs on a copy of the dev database with deployments, SQL connections and branch watching removed, so it cannot deploy anything twice.
A release follows the same order every time: one feature commit, then a commit named after the version that only bumps package.json and the rebuilt bundles, then `gh release create <version>` (tag without a leading v) with the screenshots attached as assets and linked from the notes by their download URL.

## Tried and ruled out
- Loosening the CSP with 'unsafe-inline' for styles: weakens a header the README sells as strict.
- A per-request CSP nonce passed through EditorView.cspNonce: needs the HTML templated per response, more moving parts than the shadow root.
- Screenshots from the in-app browser pane: they come back scaled to 800 px wide. A headless Chromium driven over the DevTools protocol with deviceScaleFactor 2 gives sharp 2880 px PNGs.

## Watch out
Less rules from the page do not reach inside the editor. Style it through EditorView.theme only. React StrictMode mounts twice, so reuse host.shadowRoot instead of calling attachShadow again.

In the code: src/components/sql/SqlEditor.jsx (the mount effect), lib/security/security.js (the CSP header).
- The login page has the version baked in at build time (esbuild inlines `version` from package.json), so run the build again after the bump or the login still shows the old version.
- Several headless logins in a row trip the login rate limit ("Too many login attempts"). Use a fresh browser profile per run and restart the throwaway backend if it locks.
- `gh release create --target` needs the full commit SHA; a short one fails with "target_commitish is invalid".

In the code: src/components/LoginApp.jsx (version import), lib/transport/ws.js (message shape `{ type, data }`), lib/security/auth.js (login rate limit).
