---
title: "The README banner is a hand-written SVG that mirrors a Claude Design canvas, with system fonts and the logo embedded"
author: Christian
date: 2026-12-15
branch: master
cost: { minutes: 12, tokens: 281916 }
id: l-90c74af8
scope: repo
status: active
replaces: l-6bf056ff
src: agent
touches:
  - README.md
  - media/logo.png
  - test/rootProcess.test.js
  - lib/service/rootProcess.js
  - lib/config.js
  - package.json
---

## Decided
- The README opens with media/readme-banner.svg, designed first on a Claude Design canvas ("PM2-Hawkeye README design", artboards Main = banner, Readme = GitHub mockup) in Hawkeye's own tokens: ground #0b0b0d, panel #111114, coral #fd8c66, text #ededf0, dim #a7a7ae.
- SVG, not PNG: crisp at any DPI and editable as text. The text uses the system-ui / ui-monospace stacks (the same as the app), because an SVG shown through <img> on GitHub cannot load web fonts or any external file.
- The logo is embedded as base64 (media/logo.png scaled to 160 px with sips, about 30 KB), plain href only, no xlink:href copy, so the file stays near 45 KB.
- README prose follows Chriz's humanizer: no emoji in headings, no dashes as punctuation, bold only for UI labels, no "Label: text" bullet lists (tables instead). Long reference (deploy form fields, the alert decision steps) sits in <details>.
- docs/screen-*.png are 2880x1800 (1440x900 at device scale 2, dark scheme). For 9.0.0 they were taken with chrome-headless-shell from ~/Library/Caches/ms-playwright, started with --remote-debugging-port, and a small Node script that speaks CDP through the project's own ws package (Emulation.setDeviceMetricsOverride, Input.dispatchMouseEvent / insertText, Page.captureScreenshot). No playwright npm package is installed, and none is needed.
- The instance in the picture is a copy of the repo in a scratch folder (rsync without node_modules, .git, data, .env, tools/release/config.json; node_modules symlinked), with its own .env (other PORT, generated test password), its own PM2 daemon (PM2_HOME pointing into the scratch folder) running demo apps, and demo history seeded straight into SQLite with better-sqlite3 while Hawkeye was stopped.

## Tried and ruled out
- A PNG export of the canvas: SVG stays sharp on every screen and is diffable. (A PNG could be made with the headless Chromium in the Playwright cache, see the learning on release screenshots; the browser pane cannot save a file.)
- Running the shot against the real checkout: the migration assistant rewrites .env and deletes the SQLite source after the first good start, and starting demo apps would land in the user's own PM2 daemon.

## Watch out
- Changing the banner means changing both the canvas and the SVG by hand; SVG text does not wrap, every line has its own tspan with a fixed y.
- Code points users to a README section "Run a process as root" (rootProcess.js explainRootFailure, test/rootProcess.test.js) that the README has never had.
- .env.example sets UNAUTH_MAX_REQUESTS=2, the code default is 10; the README documents 10.

In the code: media/readme-banner.svg, README.md, lib/service/rootProcess.js:153, lib/config.js (UNAUTH_MAX_REQUESTS), .env.example.
- The copy step only stays on screen for seconds (1.5 million rows copied in 14 s to a local PostgreSQL), so take a burst of screenshots and pick one. Seed at least a million rows or it is over before the first frame.
- The login page's version is baked into public/login.js at build time (that is why a version bump commit touches public/login.js), while the app footer reads package.json at runtime. Build after bumping the version, in the copy as well.
- The Check and Overview steps print host, port and SQLite path: use port 5432 and a short path if those steps are meant for a picture.

In the code: docs/screen-migration.png, docs/screen-migration-check.png, src/components/settings/DatabaseAssistant.jsx (CopyStep, CheckStep).
