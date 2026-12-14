---
title: "The root stop guard polls the FIFO with a non-blocking read, because macOS never reports a FIFO's end"
author: Christian
date: 2026-12-14
branch: master
cost: { minutes: 12, tokens: 42747 }
id: l-8600afa9
scope: repo
status: active
src: agent
touches:
  - lib/service/rootGuard.cjs
  - test/rootProcess.test.js
  - bin/hawkeye-root-node
---

## Decided
The guard keeps its net.Socket on fd 4 (event-driven, sees the FIFO's end on Linux) and adds an unref'd 100 ms timer that calls read() on the same fd: EAGAIN while the wrapper holds the writer, 0 once it is gone. The read cannot block because uv_pipe_open (behind net.Socket({ fd })) switched the fd to non-blocking. The guard also runs only in the main thread.
bin/hawkeye-root-node opens the writer (read-write) and the reader of the stop FIFO itself, removes the temp dir, and only then starts sudo, which inherits fd 4. Afterwards the script closes its own copy of fd 4.

## Tried and ruled out
- Relying on the socket's 'end': on macOS 27.2 neither kqueue nor poll() wakes a FIFO reader when the last writer closes (O_RDWR or O_WRONLY writer alike); read() still returns 0. The socket gets the signal name as 'data' but never 'end', so the root app was never stopped and the four wrapper tests timed out.
- fs.createReadStream(null, { fd: 4 }): sees the end, but its blocking read sits in a thread-pool thread. The app can no longer exit on its own, and process.exit() hangs until the wrapper closes the FIFO (the thread pool is joined at exit).
- Blocking fs.readSync in an unref'd worker: the same hang. The worker is joined at exit and a blocking read() cannot be interrupted, so a crashing app deadlocks against the wrapper waiting for it.
- Opening /dev/fd/4 with O_NONBLOCK: on macOS that is a dup, the flag is ignored and the read blocks.
- A /bin/cat helper reading fd 4: works, but adds a root process per app. Polling is in-process and small.
Opening the reader in the background job (`sudo ... 4<"$fifo" &`) followed by `rm -rf "$dir"`: the forked job does its redirections whenever the scheduler runs it, so the rm could come first and the start failed with exit 1, "No such file or directory". Rare (1 in about 10 probe runs, 0 in 600 plain runs), but a failed start of a root app for no visible reason.

## Watch out
- `--require` also loads the guard into every worker thread. Without the isMainThread check, each thread signals the process (two SIGINTs, which many apps treat as "force quit"), and a thread could read fd 4 after another thread's socket closed it and the app reused the number.
- The poll must stop when the socket closes, for the same fd reuse reason.

In the code: lib/service/rootGuard.cjs watchStopFifo, POLL_INTERVAL_MS. Tests "lets an app that ends on its own exit" and "signals an app with worker threads once" in test/rootProcess.test.js guard against a blocking read and a missing main-thread check.
The race can't be reproduced reliably in a unit test. To check it, run a copy of the wrapper with the sudo job wrapped in `{ sleep 0.2; ...; } &`: before the fix this failed every time.

In the code: the `exec 5<>"$fifo" 4<"$fifo"` block and `exec 4<&-` in bin/hawkeye-root-node.
