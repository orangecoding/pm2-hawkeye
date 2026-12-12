/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import * as api from '../src/services/api.js';
import {
  maskKey,
  buildCliSnippet,
  buildJsonSnippet,
  buildExportLine,
  groupTools,
  isPlainHttpRemote,
} from '../src/services/mcp.js';
import {
  RESTORE_SCOPE_NOTE,
  TRIGGER_LABELS,
  backupContents,
  deploymentContents,
  describeSchedule,
  planItemTag,
  planItemWarnings,
  settingsPlanLines,
} from '../src/services/backup.js';

describe('frontend services', () => {
  describe('fetchWithCsrf', () => {
    it('refreshes the consumed token after a failed mutation', async () => {
      const originalFetch = global.fetch;
      const refreshed = [];
      global.fetch = async () => ({
        ok: false,
        status: 500,
        json: async () => ({ error: 'mutation failed' }),
      });

      try {
        let error;
        try {
          await api.fetchWithCsrf('/api/example', {
            onCsrfRefresh: async () => {
              refreshed.push('fresh-token');
              return 'fresh-token';
            },
            method: 'POST',
          });
        } catch (caught) {
          error = caught;
        }

        expect(error).to.be.an('error').with.property('message', 'mutation failed');
        expect(refreshed).to.deep.equal(['fresh-token', 'fresh-token']);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('preserves a successful mutation result when the post-request refresh fails', async () => {
      const originalFetch = global.fetch;
      let refreshCount = 0;
      const refreshErrors = [];
      global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

      try {
        const result = await api.fetchWithCsrf('/api/example', {
          method: 'POST',
          onCsrfRefresh: async () => {
            refreshCount += 1;
            if (refreshCount === 2) throw new Error('refresh failed');
            return 'fresh-token';
          },
          onCsrfRefreshError: (error) => refreshErrors.push(error.message),
        });
        expect(result).to.deep.equal({ ok: true });
        expect(refreshErrors).to.deep.equal(['refresh failed']);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('preserves the mutation error when the post-request refresh also fails', async () => {
      const originalFetch = global.fetch;
      let refreshCount = 0;
      global.fetch = async () => ({ ok: false, status: 409, json: async () => ({ error: 'conflict' }) });

      try {
        let error;
        try {
          await api.fetchWithCsrf('/api/example', {
            method: 'POST',
            onCsrfRefresh: async () => {
              refreshCount += 1;
              if (refreshCount === 2) throw new Error('refresh failed');
              return 'fresh-token';
            },
            onCsrfRefreshError: () => {},
          });
        } catch (caught) {
          error = caught;
        }
        expect(error).to.be.an('error').with.property('message', 'conflict');
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('serializes mutations and gets a fresh token for each request', async () => {
      const originalFetch = global.fetch;
      const headers = [];
      let tokenNumber = 0;
      global.fetch = async (_url, options) => {
        headers.push(options.headers['X-CSRF-Token']);
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      };

      try {
        const options = {
          method: 'POST',
          onCsrfRefresh: async () => {
            tokenNumber += 1;
            return `token-${tokenNumber}`;
          },
        };
        await Promise.all([api.fetchWithCsrf('/api/one', options), api.fetchWithCsrf('/api/two', options)]);
        expect(headers).to.deep.equal(['token-1', 'token-3']);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });

  describe('deployment normalization', () => {
    it('preserves an explicit zero instead of replacing it with the default', async () => {
      const deployment = await import('../src/services/deployment.js').catch(() => null);
      expect(deployment, 'deployment service').not.to.equal(null);
      if (!deployment) return;
      expect(deployment.normalizePm2Number('0', 10)).to.equal(0);
      expect(deployment.normalizePm2Number('', 10)).to.equal(10);
    });
  });

  describe('stored log pagination', () => {
    it('builds a cursor URL and prepends older display lines', async () => {
      const logs = await import('../src/services/logs.js').catch(() => null);
      expect(logs, 'logs service').not.to.equal(null);
      if (!logs) return;
      expect(logs.buildStoredLogsUrl('worker one', { before: 1700000000000, beforeId: 42 })).to.equal(
        '/api/processes/worker%20one/logs/stored?before=1700000000000&beforeId=42',
      );
      expect(logs.prependStoredLogPage([{ text: 'new' }], [{ text: 'old' }])).to.deep.equal([
        { text: 'old' },
        { text: 'new' },
      ]);
    });

    it('splits stored multi-line entries into display lines, oldest entry first', async () => {
      const logs = await import('../src/services/logs.js');
      const lines = logs.convertEntriesToLines([
        { id: 2, log_level: 'error', log: 'Error: boom\n    at a.js:1:1' },
        { id: 1, log_level: 'info', log: '{"msg":"ready"}' },
      ]);
      expect(lines.map((line) => line.text)).to.deep.equal(['{"msg":"ready"}', 'Error: boom', '    at a.js:1:1']);
      expect(lines.map((line) => line.key)).to.deep.equal(['stored-1-0', 'stored-2-0', 'stored-2-1']);
      expect(lines[2].logLevel).to.equal('error');
    });

    it('bounds a queued background-tab log burst', async () => {
      const logs = await import('../src/services/logs.js');
      const queued = logs.appendBounded(
        Array.from({ length: 800 }, (_, index) => index),
        [800, 801],
        800,
      );
      expect(queued).to.have.length(800);
      expect(queued[0]).to.equal(2);
      expect(queued[799]).to.equal(801);
    });
  });

  describe('WebSocket reconnection', () => {
    it('reconnects after a closed connection and stops reconnecting after cleanup', async () => {
      const realtime = await import('../src/services/realtime.js').catch(() => null);
      expect(realtime, 'realtime service').not.to.equal(null);
      if (!realtime) return;
      const sockets = [];
      const scheduled = [];
      class FakeSocket {
        static OPEN = 1;

        constructor(url) {
          this.url = url;
          this.readyState = 0;
          sockets.push(this);
        }

        close() {
          this.readyState = 3;
        }
      }

      const connection = realtime.createReconnectingWebSocket({
        url: 'ws://localhost/ws/stream',
        WebSocketImpl: FakeSocket,
        schedule: (callback, delay) => {
          scheduled.push({ callback, delay });
          return scheduled.length;
        },
        cancel: () => {},
        onMessage: () => {},
        onStateChange: () => {},
        onSocket: () => {},
      });

      expect(sockets).to.have.length(1);
      sockets[0].onclose();
      expect(scheduled).to.have.length(1);
      expect(scheduled[0].delay).to.equal(500);
      scheduled[0].callback();
      expect(sockets).to.have.length(2);

      connection.close();
      sockets[1].onclose();
      expect(scheduled).to.have.length(1);
    });
  });
});

describe('MCP settings helpers', () => {
  const key = 'hk_8fJ2kQ9xVb3mZt7LwP0sR4nY6cHd1eGu5aTqWiKoXyE';
  const url = 'http://10.0.0.12:3030/mcp';

  it('masks a key but keeps its prefix and last four characters', () => {
    const masked = maskKey(key);
    expect(masked.startsWith('hk_')).to.equal(true);
    expect(masked.endsWith('oXyE')).to.equal(true);
    expect(masked).to.not.contain('8fJ2');
    expect(maskKey('')).to.equal('');
  });

  it('builds a claude mcp add command with the endpoint and the key header', () => {
    const snippet = buildCliSnippet(url, key);
    expect(snippet).to.contain('claude mcp add --transport http --scope user pm2-hawkeye');
    expect(snippet).to.contain(url);
    expect(snippet).to.contain(`--header "Authorization: Bearer ${key}"`);
  });

  it('builds a .mcp.json entry that reads the key from the environment', () => {
    const config = JSON.parse(buildJsonSnippet(url));
    expect(config.mcpServers['pm2-hawkeye']).to.deep.equal({
      type: 'http',
      url,
      headers: { Authorization: 'Bearer ${HAWKEYE_MCP_KEY}' },
    });
    expect(buildExportLine(key)).to.equal(`export HAWKEYE_MCP_KEY=${key}`);
  });

  it('groups tools by access in read, write, destructive order', () => {
    const groups = groupTools([
      { name: 'delete_process', access: 'destructive', enabled: false },
      { name: 'list_processes', access: 'read', enabled: true },
      { name: 'restart_process', access: 'write', enabled: true },
      { name: 'redeploy', access: 'write', enabled: false },
    ]);
    expect(groups.map((g) => g.group.access)).to.deep.equal(['read', 'write', 'destructive']);
    expect(groups[1].enabledCount).to.equal(1);
    expect(groups[1].tools).to.have.length(2);
  });

  it('flags plain HTTP only when the page comes from another machine', () => {
    expect(isPlainHttpRemote({ protocol: 'http:', hostname: '10.0.0.12' })).to.equal(true);
    expect(isPlainHttpRemote({ protocol: 'http:', hostname: 'localhost' })).to.equal(false);
    expect(isPlainHttpRemote({ protocol: 'https:', hostname: 'hawkeye.example.com' })).to.equal(false);
  });

  describe('backup', () => {
    const item = {
      name: 'app',
      kind: 'new',
      deployPath: '/opt/apps/app',
      sharedPaths: [],
      envFilePath: null,
      envFileNote: null,
      folderAtPath: false,
    };

    it('describes a schedule as one sentence', () => {
      expect(describeSchedule({ enabled: false, frequency: 'daily', weekday: 1, time: '03:00' })).to.equal(
        'Automatic backup is off.',
      );
      expect(describeSchedule({ enabled: true, frequency: 'daily', weekday: 1, time: '03:00' })).to.equal(
        'Automatic backup every day at 03:00.',
      );
      expect(describeSchedule({ enabled: true, frequency: 'weekly', weekday: 0, time: '02:30' })).to.equal(
        'Automatic backup every Sunday at 02:30.',
      );
    });

    it('names the trigger of a backup', () => {
      expect(TRIGGER_LABELS).to.deep.equal({ manual: 'By hand', auto: 'Automatic', mcp: 'MCP' });
    });

    it('lists what a backup holds, settings last', () => {
      expect(backupContents({ deployments: ['a', 'b'], settings: true })).to.deep.equal(['a', 'b', 'Settings']);
      expect(backupContents({ deployments: ['a'], settings: false })).to.deep.equal(['a']);
      expect(backupContents({ deployments: [], settings: true })).to.deep.equal(['Settings']);
    });

    it('says what a backup takes of a deployment', () => {
      expect(deploymentContents({ pm2_name: 'a' })).to.equal('Configuration');
      expect(
        deploymentContents({ pm2_name: 'a', pm2_options: { env_file: '.env' }, shared_paths: ['db', 'uploads'] }),
      ).to.equal('Configuration, env file, shared db, uploads');
    });

    it('tags a new app neutrally and a replaced one as a warning', () => {
      expect(planItemTag(item)).to.deep.equal({ text: 'New', warn: false });
      expect(planItemTag({ ...item, kind: 'existing' })).to.deep.equal({
        text: 'Replaces the running app',
        warn: true,
      });
      expect(planItemTag({ ...item, kind: 'plain-pm2' })).to.deep.equal({ text: 'Replaces a PM2 process', warn: true });
    });

    it('says of a new app only that it is created', () => {
      expect(planItemWarnings(item)).to.deep.equal(['Is created and deployed.']);
    });

    it('says that an existing app is replaced, and stopped when it has shared data', () => {
      expect(planItemWarnings({ ...item, kind: 'existing' })).to.deep.equal([
        'Its configuration is replaced by the backup, then it is redeployed.',
      ]);
      expect(planItemWarnings({ ...item, kind: 'existing', sharedPaths: [{ path: 'db', bytes: 10 }] })).to.deep.equal([
        'Its configuration is replaced by the backup, then it is redeployed.',
        'The app stops right before the switch. Its current data stays next to it as .before-restore-<time>.',
      ]);
    });

    it('says that shared data on disk is set aside and replaced', () => {
      expect(planItemWarnings({ ...item, kind: 'plain-pm2', sharedDataNow: ['db', 'uploads'] })).to.deep.equal([
        'The PM2 process of this name is stopped and removed, then the app is deployed.',
        'Its shared data on disk (db, uploads) stays next to it as .before-restore-<time>. The data of the backup takes its place.',
      ]);
    });

    it('says that a plain PM2 process is removed', () => {
      expect(planItemWarnings({ ...item, kind: 'plain-pm2' })).to.deep.equal([
        'The PM2 process of this name is stopped and removed, then the app is deployed.',
      ]);
    });

    it('notes a folder at the app path and an env file the backup does not hold', () => {
      expect(
        planItemWarnings({ ...item, folderAtPath: true, envFileNote: 'The env file does not exist.' }),
      ).to.deep.equal([
        'Is created and deployed.',
        'The folder at /opt/apps/app is kept as the previous release.',
        'The env file is not part of the backup. The env file does not exist.',
      ]);
    });

    it('says that setup files and SSH keys are not part of a backup', () => {
      expect(RESTORE_SCOPE_NOTE).to.equal(
        'Not part of any backup: SSH keys and files that setup scripts read from elsewhere.',
      );
    });

    it('lists what the settings restore changes, never a value, and leaves the restart to the tag', () => {
      expect(
        settingsPlanLines({
          alerting: true,
          mcpKeyTakenOver: true,
          envChanges: [
            { key: 'AUTH_PASSWORD_HASH', secret: true },
            { key: 'PORT', secret: false },
          ],
          restartNeeded: true,
        }),
      ).to.deep.equal([
        'Alerting settings and MCP tool switches are replaced by the backup.',
        'The MCP key of the backup is taken over.',
        '.env keys that change: AUTH_PASSWORD_HASH, PORT.',
        'The sign-in of the backup replaces the current one.',
      ]);
      expect(
        settingsPlanLines({ alerting: false, mcpKeyTakenOver: false, envChanges: [], restartNeeded: false }),
      ).to.deep.equal(["Hawkeye's .env stays as it is."]);
    });
  });
});
