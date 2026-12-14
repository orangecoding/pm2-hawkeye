---
title: "The SQL editor lives in a shadow root because the CSP blocks CodeMirror's injected styles"
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 52, tokens: 640401 }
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

## Tried and ruled out
- Loosening the CSP with 'unsafe-inline' for styles: weakens a header the README sells as strict.
- A per-request CSP nonce passed through EditorView.cspNonce: needs the HTML templated per response, more moving parts than the shadow root.

## Watch out
Less rules from the page do not reach inside the editor. Style it through EditorView.theme only. React StrictMode mounts twice, so reuse host.shadowRoot instead of calling attachShadow again.

In the code: src/components/sql/SqlEditor.jsx (the mount effect), lib/security/security.js (the CSP header).
