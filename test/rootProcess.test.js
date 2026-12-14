/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Tests for running a process as root: the wrapper and its stop guard, the
 * PM2 options, and the sudo check. No test runs the real sudo: the lifecycle
 * tests run a copy of the wrapper whose sudo is a stand-in that ignores stop
 * signals, the way a root sudo cannot be signalled by PM2.
 */

import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT_GUARD_PATH,
  ROOT_WRAPPER_PATH,
  checkRootAccess,
  explainRootFailure,
  isNodeInterpreter,
  isRootInterpreter,
  resolveExecutable,
  rootStartOptions,
} from '../lib/service/rootProcess.js';

/** sudo stand-in: drops the options, runs the command, ignores stop signals. */
const FAKE_SUDO = `#!/bin/bash
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
trap '' INT TERM HUP
"$@" &
wait $!
exit $?
`;

/** App that records its pid and takes 300 ms to shut down on SIGINT. */
const SLOW_APP = `
require('node:fs').writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
process.on('SIGINT', () => setTimeout(() => process.exit(0), 300));
`;

/** App that records its pid and ignores SIGINT. */
const STUBBORN_APP = `
require('node:fs').writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
process.on('SIGINT', () => {});
`;

/** App that ends on its own with exit code 3 while the wrapper still runs. */
const SHORT_APP = `
require('node:fs').writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => process.exit(3), 200);
`;

/**
 * App with a worker thread (which loads the guard too, through --require).
 * Records its pid once the worker runs and exits with the number of SIGINTs
 * it got.
 */
const WORKER_APP = `
const { Worker } = require('node:worker_threads');
const worker = new Worker("require('node:worker_threads').parentPort.postMessage('ready'); setInterval(() => {}, 1000);", { eval: true });
worker.once('message', () => require('node:fs').writeFileSync(process.argv[2], String(process.pid)));
setInterval(() => {}, 1000);
let stops = 0;
process.on('SIGINT', () => {
  stops += 1;
  setTimeout(() => process.exit(stops), 300);
});
`;

/** @param {number} pid */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** @param {() => boolean} condition */
async function waitFor(condition, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Start a copy of the wrapper (with the sudo stand-in) running `appSource`
 * under the guard, and wait until the app reported its pid.
 *
 * @param {string} appSource
 * @param {Record<string, string>} [env]
 */
async function startWrapped(appSource, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-root-test-'));
  const fakeSudo = path.join(dir, 'sudo');
  fs.writeFileSync(fakeSudo, FAKE_SUDO, { mode: 0o755 });
  const source = fs.readFileSync(ROOT_WRAPPER_PATH, 'utf8');
  assert.ok(source.includes('/usr/bin/sudo -n -E -C 5 --'), 'wrapper calls sudo as expected');
  const wrapperPath = path.join(dir, 'hawkeye-root-node');
  fs.writeFileSync(wrapperPath, source.replace('/usr/bin/sudo', fakeSudo), { mode: 0o755 });
  const appPath = path.join(dir, 'app.js');
  fs.writeFileSync(appPath, appSource);
  const pidFile = path.join(dir, 'pid');

  const wrapper = spawn(wrapperPath, [process.execPath, '--require', ROOT_GUARD_PATH, appPath, pidFile], {
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  const exited = new Promise((resolve) => wrapper.once('exit', (code, signal) => resolve({ code, signal })));
  await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').length > 0);
  const appPid = Number(fs.readFileSync(pidFile, 'utf8'));
  return { wrapper, exited, appPid, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('rootProcess', function () {
  this.timeout(10_000);

  describe('wrapper and guard', () => {
    it('stops the root child when the wrapper gets SIGINT, and exits only after it', async () => {
      const run = await startWrapped(SLOW_APP);
      try {
        run.wrapper.kill('SIGINT');
        const { code } = await run.exited;
        assert.equal(isAlive(run.appPid), false, 'app is gone when the wrapper exits');
        assert.equal(code, 0);
      } finally {
        run.cleanup();
      }
    });

    it('forwards SIGTERM as SIGTERM', async () => {
      const run = await startWrapped(`${SLOW_APP}\nprocess.on('SIGTERM', () => process.exit(7));`);
      try {
        run.wrapper.kill('SIGTERM');
        const { code } = await run.exited;
        assert.equal(code, 7);
      } finally {
        run.cleanup();
      }
    });

    it('ends the root child when the wrapper is SIGKILLed', async () => {
      const run = await startWrapped(SLOW_APP);
      try {
        run.wrapper.kill('SIGKILL');
        await run.exited;
        await waitFor(() => !isAlive(run.appPid));
      } finally {
        run.cleanup();
      }
    });

    it('kills a child that ignores the stop signal once kill_timeout has passed', async () => {
      const run = await startWrapped(STUBBORN_APP, { kill_timeout: '300' });
      try {
        const started = Date.now();
        run.wrapper.kill('SIGINT');
        await run.exited;
        assert.equal(isAlive(run.appPid), false);
        assert.ok(Date.now() - started >= 250, 'waited for kill_timeout first');
      } finally {
        run.cleanup();
      }
    });

    it('lets an app that ends on its own exit while the wrapper still runs', async () => {
      const run = await startWrapped(SHORT_APP);
      try {
        const { code, signal } = await run.exited;
        assert.equal(signal, null);
        assert.equal(code, 3);
      } finally {
        run.cleanup();
      }
    });

    it('signals an app with worker threads once, from the main thread only', async () => {
      const run = await startWrapped(WORKER_APP);
      try {
        run.wrapper.kill('SIGINT');
        const { code } = await run.exited;
        assert.equal(code, 1, 'number of SIGINTs the app got');
      } finally {
        run.cleanup();
      }
    });

    it('does nothing in a process that was not started by the wrapper', async () => {
      const child = spawn(process.execPath, ['--require', ROOT_GUARD_PATH, '-e', 'setTimeout(() => {}, 200)'], {
        stdio: 'ignore',
      });
      const code = await new Promise((resolve) => child.once('exit', resolve));
      assert.equal(code, 0);
    });
  });

  describe('isRootInterpreter / isNodeInterpreter', () => {
    it('recognises the wrapper only', () => {
      assert.equal(isRootInterpreter(ROOT_WRAPPER_PATH), true);
      assert.equal(isRootInterpreter('node'), false);
      assert.equal(isRootInterpreter(undefined), false);
    });

    it('accepts node in every spelling and nothing else', () => {
      for (const value of [undefined, '', 'node', '/opt/homebrew/bin/node', ' node ']) {
        assert.equal(isNodeInterpreter(value), true, String(value));
      }
      for (const value of ['bun', '/usr/bin/python3', 'tsx', 'nodejs', 42]) {
        assert.equal(isNodeInterpreter(value), false, String(value));
      }
    });
  });

  describe('resolveExecutable', () => {
    it('finds a bare name on PATH without resolving symlinks', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-path-'));
      try {
        fs.symlinkSync(process.execPath, path.join(dir, 'node'));
        assert.equal(resolveExecutable('node', `/nonexistent${path.delimiter}${dir}`), path.join(dir, 'node'));
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('returns null for missing and relative paths', () => {
      assert.equal(resolveExecutable('node', '/nonexistent'), null);
      assert.equal(resolveExecutable('./node', process.env.PATH), null);
      assert.equal(resolveExecutable('/nonexistent/node'), null);
    });
  });

  describe('rootStartOptions', () => {
    it('runs the real node behind the wrapper with the guard first', () => {
      const options = rootStartOptions({
        interpreter: process.execPath,
        interpreterArgs: ['--max-old-space-size=256'],
      });
      assert.deepEqual(options, {
        interpreter: ROOT_WRAPPER_PATH,
        interpreter_args: [process.execPath, '--require', ROOT_GUARD_PATH, '--max-old-space-size=256'],
        treekill: false,
      });
    });

    it('throws when node cannot be found', () => {
      assert.throws(() => rootStartOptions({ interpreter: '/nonexistent/node' }), /not found on PATH/);
    });
  });

  describe('explainRootFailure', () => {
    const nodePath = '/opt/homebrew/bin/node';
    const cases = [
      ['sudo: a password is required\n', 1, /NOPASSWD/],
      ['sudo: sorry, you are not allowed to preserve the environment\n', 1, /SETENV/],
      ['sudo: you are not permitted to use the -C option\n', 1, /closefrom_override/],
      ['Sorry, user chriz is not allowed to execute ...\n', 1, /no sudo rule/],
      ['', 3, /not as root/],
      ['something odd\n', 2, /something odd/],
    ];
    for (const [stderr, code, expected] of cases) {
      it(`explains ${JSON.stringify(stderr.trim() || `exit ${code}`)}`, () => {
        const message = explainRootFailure({ stderr, code }, nodePath);
        assert.match(message, expected);
        assert.match(message, /README section "Run a process as root"/);
      });
    }

    it('explains a timeout', () => {
      assert.match(explainRootFailure({ stderr: '', code: null, timedOut: true }, nodePath), /did not finish/);
    });
  });

  describe('checkRootAccess', () => {
    it('runs the wrapper with a uid check and resolves on exit code 0', async () => {
      let call;
      await checkRootAccess('/opt/homebrew/bin/node', {
        run: async (...args) => {
          call = args;
          return { code: 0, stderr: '', timedOut: false };
        },
      });
      assert.equal(call[0], ROOT_WRAPPER_PATH);
      assert.equal(call[1][0], '/opt/homebrew/bin/node');
      assert.match(call[1][2], /process\.getuid\(\) === 0/);
    });

    it('rejects with the explained sudo error', async () => {
      await assert.rejects(
        checkRootAccess('/opt/homebrew/bin/node', {
          run: async () => ({ code: 1, stderr: 'sudo: a password is required\n', timedOut: false }),
        }),
        /NOPASSWD rule for \/opt\/homebrew\/bin\/node/,
      );
    });
  });
});
