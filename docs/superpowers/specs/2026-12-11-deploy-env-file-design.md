# Edit a deployment's .env file from the deploy form

Status: approved 2026-12-11 (small change, short design).

## Why

Env files of deployed apps are created by hand over SSH today
(`/opt/tools/deploymentScripts/<app>/.env`, `/opt/pm2_manager_data/<app>/.env`).
Chriz wants to create and edit them in Hawkeye, with the folder created when
it is missing.

## Goals

- Show the content of the deployment's env file in the Environment group of
  the deploy form, editable. A missing file is created on save, its folder too.
- Written with mode 600, atomically (temp file plus rename).
- New "Save and restart": apply the saved configuration (env file, variables,
  PM2 options) without clone and build, with the same 30 s health check as a
  deploy. The run shows in the Deploy tab like a deploy or rollback.

## Non-goals / anti-goals

- Agents never see env values. (Writing was a non-goal at first; Chriz asked for an MCP tool the same day, see below.)
- No automatic restore of the old .env after a failed restart (the run says it
  failed; edit and save again).
- The plain Restart button in the process header keeps PM2's stored env.

## Rules

- Editable only: absolute path, normalized, at most 500 chars, file name `.env`,
  `.env.<x>` or `<x>.env`. Not Hawkeye's own .env (config.ENV_FILE_PATH, also
  through symlinks), not inside the app path or its releases (would be lost on
  the next deploy). An existing target must be a regular file, not a link.
- Relative env file paths stay "a file from the repository": read on deploy,
  not editable.
- Content: string, at most 64 KiB, no NUL; CRLF becomes LF, ends with a newline.
- Content is only sent when the user changed it; untouched means the file is
  not written.

## Approaches

1. Content travels with the deployment PUT/POST (`envFileContent`), written by
   the server before the record is saved and before a deploy starts. One save
   action, same validation path. Picked.
2. Separate env file endpoints the form calls on save. Two requests that can
   half-succeed; ruled out.
3. Store the content in the database and render the file on each deploy. Moves
   secrets into Hawkeye's DB and breaks files edited by hand; ruled out.

Reading for the form: `GET /api/deployments/env-file?path=...` returns
`{ path, editable, reason?, exists, content }`, `Cache-Control: no-store`.

## MCP tool (added 2026-12-11)

Chriz asked for an MCP tool to change the .env. `update_env_file` (write, off by
default) takes `set` (name -> value), `unset` (names) and `restart`. It edits
the deployment's env file line by line: comments and other variables stay,
repeats of a set name are dropped, new names go at the end; values are written
plain or in the first quote style dotenv reads back unchanged. Same path rules
as the form; a missing file is created. The answer lists names only (changed,
added, removed, missing, all names in the file), never values. A restart that
cannot start (never deployed) is reported next to the written file instead of
failing the call. Setting the whole content at once was ruled out: an agent
cannot read the file, so it would wipe what it does not know about.

## Left to the builder

Module layout (`lib/service/envFile.js`), run kind `restart` in the run log and
the UI, README section.
