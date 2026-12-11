# Run process as root (design)

## Why

Since macOS 15, Local Network Privacy blocks multicast for processes that a
launchd agent starts in the background, and `pm2 startup` installs pm2 as a
launchd agent. mdns-resolver then logs `send EHOSTUNREACH 224.0.0.251:5353`
after every reboot. TN3179 exempts programs running as root. Hawkeye gets a
per-deployment checkbox that runs one process as root.

## Approaches

1. Run pm2 as a launchd daemon instead of an agent (no code, nothing runs as
   root). Not chosen.
2. Per process through `sudo` with a NOPASSWD rule. **Chosen.**
3. A second pm2 daemon running as root. Dropped: its control socket has no
   authentication, and every part of Hawkeye assumes one daemon.

## A finding that shapes the build

sudo turns its own front-end process into full root before it runs the
command, so the user that owns pm2 cannot signal it. pm2 checks liveness with
`kill(pid, 0)` and counts EPERM as "dead". With sudo as the process pm2
tracks, a stop would report success while the root app keeps running, and a
restart would start a second copy. So pm2 has to track a process that belongs
to the normal user and lives exactly as long as the root app.

## Design

- **`bin/hawkeye-root-node`** (bash): the interpreter pm2 runs for a root
  process. The name ends in `node`, so pm2 still adds its fork container, and
  IPC, @pm2/io metrics, the log level and actions keep working. It starts
  `sudo -n -E -C 5 -- <node> --require <guard> ...` and keeps the write end of
  a private FIFO, which becomes fd 4 of the root process (fd 3 stays pm2's IPC
  channel). On SIGINT, SIGTERM or SIGHUP it writes the signal name to the
  FIFO, closes it, and waits until the root process has exited. Stop and
  restart therefore finish only once the app is really gone.
- **`lib/rootGuard.cjs`**, preloaded into the root node process: watches fd 4.
  When the FIFO closes, it sends the received signal (SIGINT by default) to its
  own process, and after `kill_timeout` (1600 ms by default) it sends SIGKILL.
  If pm2 SIGKILLs the wrapper, the FIFO closes as well, so no root process is
  left orphaned.
- **Storage**: migration 013 adds `deployments.run_as_root INTEGER NOT NULL
  DEFAULT 0`. Create, update and `deploymentToFields` carry `runAsRoot`.
- **`buildPm2Options`**: when off, it is unchanged apart from an explicit
  `treekill: true` (pm2's default), so turning root off again restores normal
  kills. When on: `interpreter` = the wrapper path, `interpreter_args` =
  `[absolute node path, '--require', guard, ...the user's interpreter args]`,
  `treekill: false`.
- **Validation**: root works only in fork mode with the node interpreter
  (`node` or a path ending in `/node`). The node path is resolved from PATH at
  deploy time, and the deploy fails if it is not found.
- **Preflight before every start**: on deploy and redeploy (in
  `activateDeployment`), and on start and restart (in `pm2Service`, when the
  process's interpreter is the wrapper). It runs the wrapper with a one-line
  uid check and turns sudo's stderr into a clear message (no NOPASSWD rule,
  SETENV missing, `closefrom_override` missing). The message shows in the run
  panel or as the action error, and goes to Hawkeye's log. `sudo -n` never
  prompts, so nothing hangs. The check that runs after a deploy also confirms
  that pm2 applied the wrapper as interpreter, so the app can never quietly
  start as the normal user.
- **MCP cannot turn root on** (`runAsRoot` stays out of the tool schemas).
  `update_deployment` keeps the stored value. Only a logged-in UI user can
  set it.
- **UI**: a "Run process as root" checkbox in the deploy form, with a warning
  that the process gets full root rights and that the machine needs a sudo
  rule (README). The Deploy tab shows a "Runs as" row: root or normal user.
- **README**: a setup section with
  `sudo visudo -f /etc/sudoers.d/pm2-hawkeye`:

  ```
  Defaults!/opt/homebrew/bin/node closefrom_override
  <user> ALL=(root) NOPASSWD:SETENV: /opt/homebrew/bin/node
  ```

  It also says plainly what this means: the account can run node as root
  with any arguments and environment, which is passwordless root for that
  account. Anyone who can log in to Hawkeye can reach root as well, because
  deploy scripts and the deployed code are owned by that account.

## Known limits

- CPU and memory in Hawkeye show the wrapper, not the app. Heap and event
  loop metrics from @pm2/io still come from the app.
- pm2 cannot kill child processes that the root app starts. They stop only
  if the app stops them.
- Moving Hawkeye's folder breaks root processes until their next redeploy.

## Tests

- Storage round trip of the flag; validation (cluster mode or a non-node
  interpreter with root fails).
- `buildPm2Options` for both cases, through `activateDeployment` with an
  injected `startProcess`.
- Preflight error mapping with an injected command runner.
- Wrapper and guard lifecycle: run a copy of the wrapper with a fake sudo
  that only drops `-n -E -C 5 --`, then check that SIGINT stops the child and
  the wrapper exits only after it, and that SIGKILL on the wrapper still ends
  the child.

## Left for a manual check on homelab (needs the real sudo rule)

Deploy with the box ticked, then: `ps` shows node running as root; stop,
restart and delete leave exactly zero or one copy; removing the sudo rule
makes a redeploy fail with the message; after a reboot, the mdns-resolver log
has no EHOSTUNREACH.
