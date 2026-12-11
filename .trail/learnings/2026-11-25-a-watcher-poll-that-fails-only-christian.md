---
title: "A watcher poll that fails only now and then with Permission denied (publickey) is GitHub or the network, not the server's key setup"
author: Christian
date: 2026-11-25
branch: master
cost: { minutes: 21, tokens: 76244 }
id: l-245780a7
scope: repo
status: active
src: agent
touches:
  - lib/service/branchWatcher.js
---

## Decided
No code change. A failed poll is logged as WARN and kept in watch_last_error; the next poll that works clears it. That is the intended behaviour, also for short GitHub hiccups.

## Tried and ruled out
- Stale SSH_AUTH_SOCK in the Hawkeye process: pm2 save/resurrect keeps the agent socket path from an earlier boot (macOS launchd socket). Harmless: when the socket is gone, ssh falls back to the key files in ~/.ssh.
- BatchMode=yes in the watcher: not the cause when the key has no passphrase; the poll reproduces fine with it.
- Different user or HOME, a core.sshCommand in the clone: same user, none set.

## Watch out
"Permission denied (publickey)" happens at login, before GitHub knows which repo is meant. A real key problem fails every SSH repo on every poll. Look at the timestamps before debugging the key: two failures in a row and then quiet is a transient outage. The burst on Nov 4 (timeouts plus "make sure you have the correct access rights") was the GitHub SSH outage.

In the code:
- gitEnv and resolveSshCommand in lib/service/branchWatcher.js build the poll environment.
- Reproduce a poll exactly as the watcher runs it: env -u SSH_AUTH_SOCK GIT_SSH_COMMAND='ssh -v -o BatchMode=yes' git ls-remote <repo_url> HEAD
- Failure history: pm2 logs pm2-hawkeye --nostream --lines 5000 | grep 'poll failed'
- Env of the running process: pm2 env <pm_id> (macOS has no /proc)
