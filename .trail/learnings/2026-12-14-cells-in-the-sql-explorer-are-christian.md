---
title: "Cells in the SQL Explorer are edited in place only for one-table results with their primary key, and an edit is refused when the cell changed since the query"
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 61, tokens: 529424 }
id: l-67a75802
scope: repo
status: active
src: agent
touches:
  - lib/service/sqlValues.js
  - lib/service/sqlPostgres.js
  - lib/service/sqlSqliteWorker.js
  - lib/service/sqlSqlite.js
  - lib/service/sqlExplorer.js
  - lib/transport/router.js
  - test/sqlExplorer.test.js
  - src/components/sql/ResultPanel.jsx
  - src/services/sql.js
  - src/components/sql/SqlExplorer.jsx
---

## Decided
- A result is editable only when every table column comes from one table and the whole primary key is in the result (pgAdmin's rule). The server says so per result (`editable`), the client sends the key values plus the value the cell showed.
- Every edit runs in one transaction: read the row (FOR UPDATE in PostgreSQL), refuse when the value differs from what the grid showed, was cut for display or is binary, then UPDATE ... RETURNING. This also catches most self-join mixups.
- Enter is the confirmation for a cell edit; no ConfirmButton. Leaving the field writes nothing, and an unchanged value (a NULL cell left empty) is not sent.
- PostgreSQL checks the type itself. SQLite stores anything, so the declared type is checked by SQLite's affinity rules, plus BOOL and JSON names. A cell that held a JSON object or array must stay valid JSON in any column type (settings tables keep JSON in TEXT).
- MCP: list_databases and query_database are read tools (on), write_database is marked destructive (off), since DELETE/DROP cannot be undone. Agents only use saved connections whose password Hawkeye keeps.

## Tried and ruled out
- Comparing the old value in SQL with `::text`: bool::text is 'true' while the grid shows 't', bpchar::text trims. Reading the row and comparing in JS with toCell is exact.

## Watch out
- A self-join that shows the key of one alias and another column of the other alias still counts as editable; only the stale-value check stops a wrong-row edit, and not when both rows hold the same value.
- Browser testing: the session cookie name is the same for every Hawkeye instance and cookies ignore the port, so a second Hawkeye on localhost (another dev backend) logs you out about once a minute. Open the test instance on 127.0.0.1 instead.

In the code: lib/service/sqlValues.js (editTarget, staleCellProblem, jsonProblem, sqliteValue), lib/service/sqlPostgres.js (updateCellPostgres), lib/service/sqlSqliteWorker.js (update), lib/transport/mcpTools.js (SQL tools), src/components/sql/ResultPanel.jsx (CellEditor).
