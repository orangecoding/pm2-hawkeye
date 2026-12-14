/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Unit tests for deployRunner security validators.
 *
 * These tests cover input validation only - no process spawning or PM2
 * interaction occurs.
 */

import { strict as assert } from 'node:assert';
import {
  activateDeployment,
  validateAppName,
  validateRepoUrl,
  validateBranch,
  resolveDeployPath,
  parseEnvFile,
  installEnvironment,
  runDeploy,
  getDeployRun,
  exitMessage,
  readDeployedRevision,
} from '../lib/service/deployRunner.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import config from '../lib/config.js';

describe('deployRunner validators', () => {
  describe('activateDeployment', () => {
    const deployment = {
      pm2_name: 'my-app',
      start_script: 'index.js',
      deploy_path: '/srv/my-app',
      pm2_options: {},
      env_vars: {},
    };

    it('preflights the start script before asking PM2 to activate the deployment', async () => {
      let starts = 0;

      await assert.rejects(
        activateDeployment(deployment, {
          stat: async () => {
            const error = new Error('missing');
            error.code = 'ENOENT';
            throw error;
          },
          startProcess: async () => {
            starts += 1;
          },
        }),
        /Start script not found/,
      );

      assert.equal(starts, 0);
    });

    it('updates an existing PM2 application without deleting it first', async () => {
      let receivedOptions;
      let listCalls = 0;

      await activateDeployment(deployment, {
        stat: async () => ({ isFile: () => true }),
        startProcess: async (options) => {
          receivedOptions = options;
        },
        loadProcessList: async () => {
          listCalls += 1;
          return [
            {
              name: 'my-app',
              pid: listCalls,
              pm_id: 0,
              pm2_env: {
                status: 'online',
                pm_exec_path: '/srv/my-app/index.js',
                pm_cwd: '/srv/my-app',
                pm_uptime: listCalls,
                restart_time: listCalls - 1,
                args: [],
                node_args: [],
              },
            },
          ];
        },
      });

      assert.equal(receivedOptions.name, 'my-app');
      assert.equal(receivedOptions.script, 'index.js');
      assert.deepEqual(receivedOptions.args, []);
      assert.equal(receivedOptions.cron_restart, null);
    });

    it('rejects when PM2 resolves the start but keeps the old process configuration', async () => {
      await assert.rejects(
        activateDeployment(deployment, {
          stat: async () => ({ isFile: () => true }),
          startProcess: async () => {},
          loadProcessList: async () => [
            {
              name: 'my-app',
              pid: 1,
              pm_id: 0,
              pm2_env: {
                status: 'online',
                pm_exec_path: '/srv/my-app/old.js',
                pm_cwd: '/srv/my-app',
                pm_uptime: 1,
                restart_time: 0,
              },
            },
          ],
        }),
        /did not apply the requested start script/,
      );
    });

    it('rejects when the activated PM2 process is not online', async () => {
      await assert.rejects(
        activateDeployment(deployment, {
          stat: async () => ({ isFile: () => true }),
          startProcess: async () => {},
          loadProcessList: async () => [
            {
              name: 'my-app',
              pid: 2,
              pm_id: 0,
              pm2_env: {
                status: 'errored',
                pm_exec_path: '/srv/my-app/index.js',
                pm_cwd: '/srv/my-app',
                pm_uptime: 2,
                restart_time: 1,
              },
            },
          ],
        }),
        /status is "errored"/,
      );
    });

    it('rejects when PM2 swallows the restart error and leaves the old process unchanged', async () => {
      const unchanged = {
        name: 'my-app',
        pid: 10,
        pm_id: 0,
        pm2_env: {
          status: 'online',
          pm_exec_path: '/srv/my-app/index.js',
          pm_cwd: '/srv/my-app',
          pm_uptime: 100,
          restart_time: 3,
          args: [],
          node_args: [],
        },
      };

      await assert.rejects(
        activateDeployment(deployment, {
          stat: async () => ({ isFile: () => true }),
          startProcess: async () => {},
          loadProcessList: async () => [unchanged],
        }),
        /did not restart/,
      );
    });

    it('rejects when PM2 retains an option that the deployment removed', async () => {
      let listCalls = 0;
      await assert.rejects(
        activateDeployment(deployment, {
          stat: async () => ({ isFile: () => true }),
          startProcess: async () => {},
          loadProcessList: async () => {
            listCalls += 1;
            return [
              {
                name: 'my-app',
                pid: listCalls,
                pm_id: 0,
                pm2_env: {
                  status: 'online',
                  pm_exec_path: '/srv/my-app/index.js',
                  pm_cwd: '/srv/my-app',
                  pm_uptime: listCalls,
                  restart_time: listCalls,
                  args: ['--old-option'],
                  node_args: [],
                },
              },
            ];
          },
        }),
        /did not clear args/,
      );
    });

    it('rejects unsupported PM2 option removals before restarting the process', async () => {
      let starts = 0;
      await assert.rejects(
        activateDeployment(deployment, {
          stat: async () => ({ isFile: () => true }),
          startProcess: async () => {
            starts += 1;
          },
          loadProcessList: async () => [
            {
              name: 'my-app',
              pid: 1,
              pm_id: 0,
              pm2_env: {
                status: 'online',
                pm_exec_path: '/srv/my-app/index.js',
                pm_cwd: '/srv/my-app',
                max_memory_restart: 1024,
              },
            },
          ],
        }),
        /cannot safely remove memory restart limit/,
      );
      assert.equal(starts, 0);
    });

    it('redeploys a single fork process that PM2 started with combined logs', async () => {
      let starts = 0;
      let listCalls = 0;

      // `pm2 start app.js` without an instance count makes PM2 enable
      // merge_logs on its own, and PM2 drops merge_logs: false on restart.
      await activateDeployment(deployment, {
        stat: async () => ({ isFile: () => true }),
        startProcess: async () => {
          starts += 1;
        },
        loadProcessList: async () => {
          listCalls += 1;
          return [
            {
              name: 'my-app',
              pid: listCalls,
              pm_id: 0,
              pm2_env: {
                status: 'online',
                exec_mode: 'fork_mode',
                instances: 1,
                merge_logs: true,
                pm_exec_path: '/srv/my-app/index.js',
                pm_cwd: '/srv/my-app',
                pm_out_log_path: '/home/app/.pm2/logs/my-app-out.log',
                pm_err_log_path: '/home/app/.pm2/logs/my-app-error.log',
                pm_uptime: listCalls,
                restart_time: listCalls - 1,
                args: [],
                node_args: [],
              },
            },
          ];
        },
      });

      assert.equal(starts, 1);
    });

    it('rejects disabling combined logs for cluster processes before restarting', async () => {
      let starts = 0;
      await assert.rejects(
        activateDeployment(
          { ...deployment, pm2_options: { exec_mode: 'cluster', instances: 2 } },
          {
            stat: async () => ({ isFile: () => true }),
            startProcess: async () => {
              starts += 1;
            },
            loadProcessList: async () => [
              {
                name: 'my-app',
                pid: 1,
                pm_id: 0,
                pm2_env: {
                  status: 'online',
                  exec_mode: 'cluster_mode',
                  instances: 2,
                  merge_logs: true,
                  pm_exec_path: '/srv/my-app/index.js',
                  pm_cwd: '/srv/my-app',
                },
              },
            ],
          },
        ),
        /cannot safely disable combined logs/,
      );
      assert.equal(starts, 0);
    });

    it('sends string arguments as the array PM2 stores so verification matches', async () => {
      let receivedOptions;
      let listCalls = 0;
      const storedArgs = ['--port', '3000', '--title', 'Finance Tracker'];

      await activateDeployment(
        {
          ...deployment,
          pm2_options: { args: '--port 3000 --title "Finance Tracker"', interpreter_args: '--max-old-space-size=512' },
        },
        {
          stat: async () => ({ isFile: () => true }),
          startProcess: async (options) => {
            receivedOptions = options;
          },
          loadProcessList: async () => {
            listCalls += 1;
            return [
              {
                name: 'my-app',
                pid: listCalls,
                pm_id: 0,
                pm2_env: {
                  status: 'online',
                  pm_exec_path: '/srv/my-app/index.js',
                  pm_cwd: '/srv/my-app',
                  pm_uptime: listCalls,
                  restart_time: listCalls - 1,
                  args: storedArgs,
                  node_args: ['--max-old-space-size=512'],
                },
              },
            ];
          },
        },
      );

      assert.deepEqual(receivedOptions.args, storedArgs);
      assert.deepEqual(receivedOptions.interpreter_args, ['--max-old-space-size=512']);
    });

    /**
     * A PM2 stand-in for one app that keeps a list of instances. `start`
     * reloads the instances there are (new pids, restart count up), or
     * creates `options.instances` of them when there are none, like
     * PM2's start-or-reload.
     */
    function clusterPm2(initial) {
      let pid = 100;
      let instances = initial.map((env, index) => ({ pm_id: index, pid: (pid += 1), env }));
      const calls = [];
      const envFor = (options, overrides = {}) => ({
        status: 'online',
        exec_mode: `${options.exec_mode}_mode`,
        instances: options.instances,
        merge_logs: false,
        pm_exec_path: '/srv/my-app/index.js',
        pm_cwd: '/srv/my-app',
        restart_time: 0,
        args: [],
        node_args: [],
        ...overrides,
      });
      return {
        calls,
        ops: {
          stat: async () => ({ isFile: () => true }),
          startProcess: async (options) => {
            calls.push(['start', options.exec_mode, options.instances]);
            if (instances.length === 0) {
              instances = Array.from({ length: options.instances }, (_, index) => ({
                pm_id: 10 + index,
                pid: (pid += 1),
                env: envFor(options),
              }));
            } else {
              instances = instances.map((instance) => ({
                ...instance,
                pid: (pid += 1),
                env: envFor(options, { restart_time: instance.env.restart_time + 1 }),
              }));
            }
          },
          deleteProcess: async (name) => {
            calls.push(['delete', name]);
            instances = [];
          },
          scaleProcess: async (name, count) => {
            calls.push(['scale', name, count]);
            const template = instances[0];
            instances = Array.from(
              { length: count },
              (_, index) =>
                instances[index] ?? {
                  ...template,
                  pm_id: 20 + index,
                  pid: (pid += 1),
                },
            );
          },
          loadProcessList: async () =>
            instances.map((instance) => ({
              name: 'my-app',
              pm_id: instance.pm_id,
              pid: instance.pid,
              pm2_env: structuredClone(instance.env),
            })),
        },
      };
    }

    const forkEnv = {
      status: 'online',
      exec_mode: 'fork_mode',
      instances: 1,
      pm_exec_path: '/srv/my-app/index.js',
      pm_cwd: '/srv/my-app',
      restart_time: 3,
      args: [],
      node_args: [],
    };

    it('replaces a fork process when the deployment switches to cluster mode', async () => {
      const pm2 = clusterPm2([forkEnv]);
      const lines = [];

      await activateDeployment(
        { ...deployment, pm2_options: { exec_mode: 'cluster', instances: 3 } },
        pm2.ops,
        (line) => lines.push(line),
      );

      assert.deepEqual(pm2.calls, [
        ['delete', 'my-app'],
        ['start', 'cluster', 3],
      ]);
      assert.equal((await pm2.ops.loadProcessList()).length, 3);
      assert.match(lines.join('\n'), /cannot switch a running app between fork and cluster mode/);
    });

    it('replaces the cluster when the deployment switches back to fork mode', async () => {
      const clusterEnv = { ...forkEnv, exec_mode: 'cluster_mode', instances: 2 };
      const pm2 = clusterPm2([clusterEnv, clusterEnv]);

      await activateDeployment({ ...deployment, pm2_options: { exec_mode: 'fork', instances: 1 } }, pm2.ops);

      assert.deepEqual(pm2.calls, [
        ['delete', 'my-app'],
        ['start', 'fork', 1],
      ]);
    });

    it('reloads a cluster in place and scales it to the new instance count', async () => {
      const clusterEnv = { ...forkEnv, exec_mode: 'cluster_mode', instances: 2 };
      const pm2 = clusterPm2([clusterEnv, clusterEnv]);
      const lines = [];

      await activateDeployment(
        { ...deployment, pm2_options: { exec_mode: 'cluster', instances: 4 } },
        pm2.ops,
        (line) => lines.push(line),
      );

      assert.deepEqual(pm2.calls, [
        ['start', 'cluster', 4],
        ['scale', 'my-app', 4],
      ]);
      assert.deepEqual(lines, ['Scaling my-app from 2 to 4 instances.']);
    });

    it('reloads a cluster without scaling when the count stays', async () => {
      const clusterEnv = { ...forkEnv, exec_mode: 'cluster_mode', instances: 2 };
      const pm2 = clusterPm2([clusterEnv, clusterEnv]);

      await activateDeployment({ ...deployment, pm2_options: { exec_mode: 'cluster', instances: 2 } }, pm2.ops);

      assert.deepEqual(pm2.calls, [['start', 'cluster', 2]]);
    });

    it('rejects when PM2 does not run the requested number of instances', async () => {
      const clusterEnv = { ...forkEnv, exec_mode: 'cluster_mode', instances: 2 };
      const pm2 = clusterPm2([clusterEnv, clusterEnv]);
      pm2.ops.scaleProcess = async () => {};

      await assert.rejects(
        activateDeployment({ ...deployment, pm2_options: { exec_mode: 'cluster', instances: 3 } }, pm2.ops),
        /PM2 runs 2 instances of "my-app" instead of 3/,
      );
    });

    it('ignores environment keys PM2 adds to every process when checking removals', async () => {
      let listCalls = 0;

      await activateDeployment(deployment, {
        stat: async () => ({ isFile: () => true }),
        startProcess: async () => {},
        loadProcessList: async () => {
          listCalls += 1;
          return [
            {
              name: 'my-app',
              pid: listCalls,
              pm_id: 0,
              pm2_env: {
                status: 'online',
                pm_exec_path: '/srv/my-app/index.js',
                pm_cwd: '/srv/my-app',
                pm_uptime: listCalls,
                restart_time: listCalls - 1,
                args: [],
                node_args: [],
                env: { 'my-app': '{}', unique_id: 'd9c1e3f0', updateEnv: true },
              },
            },
          ];
        },
      });
    });
  });

  describe('validateAppName', () => {
    it('accepts simple alphanumeric names', () => {
      assert.equal(validateAppName('myapp'), true);
      assert.equal(validateAppName('my-app'), true);
      assert.equal(validateAppName('my_app'), true);
      assert.equal(validateAppName('MyApp123'), true);
    });

    it('rejects names with path traversal sequences', () => {
      assert.equal(validateAppName('../etc'), false);
      assert.equal(validateAppName('../../root'), false);
    });

    it('rejects names with spaces', () => {
      assert.equal(validateAppName('my app'), false);
    });

    it('rejects names with slashes', () => {
      assert.equal(validateAppName('a/b'), false);
    });

    it('rejects names starting with a dash or underscore', () => {
      assert.equal(validateAppName('-myapp'), false);
      assert.equal(validateAppName('_myapp'), false);
    });

    it('rejects empty string', () => {
      assert.equal(validateAppName(''), false);
    });

    it('rejects names longer than 64 characters', () => {
      assert.equal(validateAppName('a'.repeat(65)), false);
    });

    it('accepts a 64-character name', () => {
      assert.equal(validateAppName('a' + 'b'.repeat(63)), true);
    });

    it('rejects non-strings', () => {
      assert.equal(validateAppName(null), false);
      assert.equal(validateAppName(undefined), false);
      assert.equal(validateAppName(42), false);
    });
  });

  describe('validateAppName (PM2-ambiguous names)', () => {
    it('rejects all-digit names that collide with a pm_id', () => {
      assert.equal(validateAppName('3'), false);
      assert.equal(validateAppName('042'), false);
      assert.equal(validateAppName('app3'), true);
    });

    it('rejects "all", which PM2 reads as every process', () => {
      assert.equal(validateAppName('all'), false);
      assert.equal(validateAppName('All'), false);
      assert.equal(validateAppName('all-in'), true);
    });
  });

  describe('validateBranch', () => {
    it('accepts common branch names', () => {
      for (const name of ['main', 'feature/login-2', 'release-1.2', 'user@fix', 'v2+build']) {
        assert.equal(validateBranch(name), true, name);
      }
    });

    it('rejects names git would read as an option or refuses as a ref', () => {
      for (const name of [
        '-x',
        '--upload-pack=touch /tmp/x',
        'a..b',
        'a//b',
        'a/',
        'a.',
        'x.lock',
        'a b',
        'v@{1}',
        '',
      ]) {
        assert.equal(validateBranch(name), false, name);
      }
    });

    it('rejects non-strings', () => {
      assert.equal(validateBranch(null), false);
      assert.equal(validateBranch(5), false);
    });
  });

  describe('validateRepoUrl', () => {
    it('accepts HTTPS GitHub URLs', () => {
      assert.equal(validateRepoUrl('https://github.com/owner/repo'), true);
      assert.equal(validateRepoUrl('https://github.com/owner/repo.git'), true);
    });

    it('accepts HTTPS GitLab URLs', () => {
      assert.equal(validateRepoUrl('https://gitlab.com/owner/repo'), true);
    });

    it('rejects file:// URLs', () => {
      assert.equal(validateRepoUrl('file:///etc/passwd'), false);
    });

    it('rejects http:// URLs', () => {
      assert.equal(validateRepoUrl('http://github.com/owner/repo'), false);
    });

    it('rejects arbitrary HTTPS hosts', () => {
      assert.equal(validateRepoUrl('https://evil.com/owner/repo'), false);
    });

    it('accepts SCP-style SSH URLs', () => {
      assert.equal(validateRepoUrl('git@github.com:owner/repo.git'), true);
      assert.equal(validateRepoUrl('git@gitlab.com:group/repo.git'), true);
      assert.equal(validateRepoUrl('git@example.com:owner/repo'), true);
    });

    it('accepts ssh:// URLs', () => {
      assert.equal(validateRepoUrl('ssh://git@github.com/owner/repo.git'), true);
      assert.equal(validateRepoUrl('ssh://git@gitlab.com/owner/repo.git'), true);
    });

    it('rejects non-strings', () => {
      assert.equal(validateRepoUrl(null), false);
      assert.equal(validateRepoUrl(42), false);
    });
  });

  describe('resolveDeployPath', () => {
    it('returns a path inside DEPLOY_BASE_DIR for a valid name', () => {
      const resolved = resolveDeployPath('my-app');
      assert.ok(resolved.startsWith(config.DEPLOY_BASE_DIR + path.sep), 'should be inside base dir');
      assert.ok(resolved.endsWith('my-app'));
    });

    it('throws for a traversal attempt via encoded dots', () => {
      // After validateAppName rejects the name the router would never call this,
      // but we verify the second line of defence anyway.
      assert.throws(() => resolveDeployPath('..'), /escapes base directory/);
    });
  });

  describe('installEnvironment', () => {
    it("drops hawkeye's own NODE_ENV so the install keeps devDependencies", () => {
      const env = { NODE_ENV: 'production', PATH: '/usr/bin', HOME: '/home/hawkeye' };

      assert.deepEqual(installEnvironment(env), { PATH: '/usr/bin', HOME: '/home/hawkeye' });
      assert.equal(env.NODE_ENV, 'production', 'leaves the given environment untouched');
    });
  });

  describe('parseEnvFile', () => {
    it('returns empty object when relPath is empty', () => {
      assert.deepEqual(parseEnvFile('/any/path', ''), {});
    });

    it('returns empty object when the file does not exist', () => {
      assert.deepEqual(parseEnvFile('/no/such/dir', '.env'), {});
    });

    it('parses KEY=value lines', (done) => {
      // Write a temporary env file and parse it.
      import('node:fs')
        .then(({ promises: fsp }) =>
          import('node:os').then(async (osModule) => {
            const dir = await fsp.mkdtemp(osModule.default.tmpdir() + path.sep + 'hawkeye-test-');
            const envPath = path.join(dir, '.env');
            await fsp.writeFile(envPath, 'NODE_ENV=production\nPORT=3000\n# comment\n\nEMPTY=\n');
            const result = parseEnvFile(dir, '.env');
            assert.equal(result.NODE_ENV, 'production');
            assert.equal(result.PORT, '3000');
            assert.equal(result.EMPTY, '');
            assert.ok(!('comment' in result));
            await fsp.rm(dir, { recursive: true });
            done();
          }),
        )
        .catch(done);
    });

    it('accepts an absolute path outside the deploy directory', (done) => {
      import('node:fs')
        .then(({ promises: fsp }) =>
          import('node:os').then(async (osModule) => {
            const dir = await fsp.mkdtemp(osModule.default.tmpdir() + path.sep + 'hawkeye-test-');
            const absEnvPath = path.join(dir, 'secrets.env');
            await fsp.writeFile(absEnvPath, 'SECRET=abc123\n');
            // Pass the absolute path directly - deploy_path points somewhere else.
            const result = parseEnvFile('/some/other/deploy/path', absEnvPath);
            assert.equal(result.SECRET, 'abc123');
            await fsp.rm(dir, { recursive: true });
            done();
          }),
        )
        .catch(done);
    });
  });

  describe('run log', () => {
    it('records the output, the failing stage and the error of a run', async () => {
      const deployment = {
        id: '00000000-0000-4000-8000-00000000run1',
        pm2_name: 'run-log-app',
        repo_url: 'https://github.com/example/run-log-app.git',
        branch: 'main',
        deploy_path: path.join(config.DEPLOY_BASE_DIR, 'run-log-app'),
        install_cmd: 'npm install',
        build_cmd: null,
        pre_setup_script: 'echo preparing the host\nexit 3\n',
        post_setup_script: null,
      };

      const result = await runDeploy(deployment, { isRedeploy: false });

      assert.equal(result.ok, false);
      const run = getDeployRun(deployment.id);
      assert.equal(run.status, 'error');
      assert.equal(run.stage, 'error');
      assert.match(run.error, /exited with code 3: preparing the host/);
      assert.match(run.output, /Running pre-setup script/);
      assert.match(run.output, /preparing the host/);
      assert.ok(run.finishedAt >= run.startedAt);
    });

    it('returns null for a deployment that has not run since the start', () => {
      assert.equal(getDeployRun('00000000-0000-4000-8000-000000000000'), null);
    });
  });

  describe('readDeployedRevision', () => {
    let dir;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-revision-'));
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    it('reads the head commit and the package.json version', async () => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', version: ' 2.3.1 ' }));
      const git = (...args) =>
        execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
          encoding: 'utf8',
        });
      git('init', '--quiet');
      git('add', '.');
      git('commit', '--quiet', '-m', 'init');
      const head = git('rev-parse', 'HEAD').trim();

      assert.deepEqual(await readDeployedRevision(dir), { commit: head, version: '2.3.1' });
    });

    it('answers null for what a directory does not have', async () => {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app' }));
      assert.deepEqual(await readDeployedRevision(dir), { commit: null, version: null });
      assert.deepEqual(await readDeployedRevision(path.join(dir, 'missing')), { commit: null, version: null });
    });
  });

  describe('exitMessage', () => {
    it("keeps the ssh cause of a git failure instead of git's generic hint", () => {
      const output = [
        'git@github.com: Permission denied (publickey).',
        'fatal: Could not read from remote repository.',
        '',
        'Please make sure you have the correct access rights',
        'and the repository exists.',
        '',
      ].join('\n');
      assert.equal(
        exitMessage('git', 128, output),
        'git exited with code 128: git@github.com: Permission denied (publickey). fatal: Could not read from remote repository.',
      );
    });

    it('uses the last lines when there is no fatal line', () => {
      const output = 'step one\nstep two\n\nerror Command failed.\ninfo Visit the docs.\n';
      assert.equal(
        exitMessage('yarn', 1, output),
        'yarn exited with code 1: step two error Command failed. info Visit the docs.',
      );
    });

    it('names only the exit code when there is no output', () => {
      assert.equal(exitMessage('sh', 3, ' \n'), 'sh exited with code 3');
    });
  });
});
