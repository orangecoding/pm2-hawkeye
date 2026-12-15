---
title: "The README banner is a hand-written SVG that mirrors a Claude Design canvas, with system fonts and the logo embedded"
author: Christian
date: 2026-12-15
branch: master
cost: { minutes: 13, tokens: 272465 }
id: l-6bf056ff
scope: repo
status: active
src: agent
touches:
  - README.md
  - media/logo.png
  - test/rootProcess.test.js
  - lib/service/rootProcess.js
  - lib/config.js
  - docs/screen-process.png
  - media/favicon/android-chrome-192x192.png
  - docs/screen-host.png
---

## Decided
- The README opens with media/readme-banner.svg, designed first on a Claude Design canvas ("PM2-Hawkeye README design", artboards Main = banner, Readme = GitHub mockup) in Hawkeye's own tokens: ground #0b0b0d, panel #111114, coral #fd8c66, text #ededf0, dim #a7a7ae.
- SVG, not PNG: crisp at any DPI and editable as text. The text uses the system-ui / ui-monospace stacks (the same as the app), because an SVG shown through <img> on GitHub cannot load web fonts or any external file.
- The logo is embedded as base64 (media/logo.png scaled to 160 px with sips, about 30 KB), plain href only, no xlink:href copy, so the file stays near 45 KB.
- README prose follows Chriz's humanizer: no emoji in headings, no dashes as punctuation, bold only for UI labels, no "Label: text" bullet lists (tables instead). Long reference (deploy form fields, the alert decision steps) sits in <details>.

## Tried and ruled out
- Rendering the canvas to PNG: there is no Chrome or Playwright on this Mac, and the browser pane can't save a screenshot as a file.

## Watch out
- Changing the banner means changing both the canvas and the SVG by hand; SVG text does not wrap, every line has its own tspan with a fixed y.
- Code points users to a README section "Run a process as root" (rootProcess.js explainRootFailure, test/rootProcess.test.js) that the README has never had.
- .env.example sets UNAUTH_MAX_REQUESTS=2, the code default is 10; the README documents 10.

In the code: media/readme-banner.svg, README.md, lib/service/rootProcess.js:153, lib/config.js (UNAUTH_MAX_REQUESTS), .env.example.
