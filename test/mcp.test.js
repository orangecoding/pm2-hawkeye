/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Integration tests for the MCP endpoint: access control, tool filtering and
 * tools that only read the database. Tools that talk to PM2 are left out, a
 * test must never start a PM2 daemon.
 */

import { expect } from 'chai';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import app from '../lib/transport/server.js';
import { getDb } from '../lib/storage/db.js';
import { getMcpSettings, setMcpEnabled, setToolOverrides, rotateMcpKey } from '../lib/storage/mcpSettingsStorage.js';
import { createDeployment } from '../lib/storage/deploymentStorage.js';
import { TOOLS } from '../lib/transport/mcpTools.js';
import { saveBackupSettings, setBackupPassword } from '../lib/service/backupSettings.js';
import { createConnection } from '../lib/service/sqlExplorer.js';
import Database from 'better-sqlite3';
import config from '../lib/config.js';
import logger from '../lib/service/logger.js';

const READ_TOOLS = TOOLS.filter((tool) => tool.access === 'read').map((tool) => tool.name);

/**
 * Client address of these tests. Requests without a valid key count against
 * the per-client window of unauthenticated requests; a separate address keeps
 * them from rate-limiting the other suites.
 */
const CLIENT_IP = '203.0.113.42';

/** Remove every MCP setting and deployment between tests. */
async function cleanDb() {
  await getDb().run("DELETE FROM alerting_settings WHERE key LIKE 'mcp.%'");
  await getDb().run('DELETE FROM deployments');
}

/** Turn the server on and return its key. */
async function enableServer() {
  await setMcpEnabled(true);
  return (await getMcpSettings()).key;
}

/**
 * Send one JSON-RPC request to the MCP endpoint.
 *
 * @param {string | null} key - Bearer key, or null for none.
 * @param {string} method
 * @param {object} [params]
 */
function rpc(key, method, params = {}) {
  const req = request(app)
    .post('/mcp')
    .set('X-Forwarded-For', CLIENT_IP)
    .set('Accept', 'application/json, text/event-stream')
    .set('Content-Type', 'application/json');
  if (key) req.set('Authorization', `Bearer ${key}`);
  return req.send({ jsonrpc: '2.0', id: 1, method, params });
}

/**
 * Run a request and collect what it logs at error level.
 *
 * @param {() => Promise<object>} send
 * @returns {Promise<{ res: object, errors: string[] }>}
 */
async function withErrorLog(send) {
  const errors = [];
  const original = logger.error;
  logger.error = (...args) => errors.push(args.join(' '));
  try {
    return { res: await send(), errors };
  } finally {
    logger.error = original;
  }
}

/** Call a tool and return its parsed JSON result. */
async function callTool(key, name, args = {}) {
  const res = await rpc(key, 'tools/call', { name, arguments: args });
  expect(res.status).to.equal(200);
  return res.body.result;
}

describe('MCP endpoint', () => {
  beforeEach(cleanDb);
  after(cleanDb);

  describe('access', () => {
    it('answers 404 while the server is off, even with a key', async () => {
      const key = await enableServer();
      await setMcpEnabled(false);
      const res = await rpc(key, 'tools/list');
      expect(res.status).to.equal(404);
    });

    it('answers 401 without a key and logs it as an error with the client', async () => {
      await enableServer();
      const { res, errors } = await withErrorLog(() => rpc(null, 'tools/list'));
      expect(res.status).to.equal(401);
      expect(res.headers['www-authenticate']).to.contain('Bearer');
      expect(res.body.error).to.contain('MCP key missing');
      expect(errors).to.have.length(1);
      expect(errors[0]).to.contain('[MCP] Rejected POST /mcp without a key');
      expect(errors[0]).to.contain(CLIENT_IP);
    });

    it('answers 401 with a wrong key and logs it without the key', async () => {
      await enableServer();
      const { res, errors } = await withErrorLog(() => rpc('hk_wrong-guess', 'tools/list'));
      expect(res.status).to.equal(401);
      expect(res.body.error).to.contain('Invalid MCP key');
      expect(errors).to.have.length(1);
      expect(errors[0]).to.contain('with an invalid key');
      expect(errors[0]).to.not.contain('hk_wrong-guess');
    });

    it('answers 401 to an Authorization header that is not a bearer key', async () => {
      await enableServer();
      const { res, errors } = await withErrorLog(() =>
        request(app)
          .post('/mcp')
          .set('X-Forwarded-For', CLIENT_IP)
          .set('Authorization', 'Basic YWRtaW46YWRtaW4=')
          .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      );
      expect(res.status).to.equal(401);
      expect(res.body.error).to.contain('Malformed Authorization header');
      expect(errors[0]).to.contain('with a malformed Authorization header');
      expect(errors[0]).to.not.contain('YWRtaW46YWRtaW4=');
    });

    it('logs nothing for a valid key or while the server is off', async () => {
      const key = await enableServer();
      const valid = await withErrorLog(() => rpc(key, 'tools/list'));
      expect(valid.res.status).to.equal(200);
      await setMcpEnabled(false);
      const off = await withErrorLog(() => rpc(null, 'tools/list'));
      expect(off.res.status).to.equal(404);
      expect([...valid.errors, ...off.errors]).to.deep.equal([]);
    });

    it('refuses the old key after a rotation and accepts the new one', async () => {
      const oldKey = await enableServer();
      const newKey = await rotateMcpKey();
      expect(newKey).to.not.equal(oldKey);
      expect((await rpc(oldKey, 'tools/list')).status).to.equal(401);
      expect((await rpc(newKey, 'tools/list')).status).to.equal(200);
    });

    it('answers GET with 405, since the stateless server has no stream', async () => {
      const key = await enableServer();
      const res = await request(app)
        .get('/mcp')
        .set('X-Forwarded-For', CLIENT_IP)
        .set('Authorization', `Bearer ${key}`);
      expect(res.status).to.equal(405);
      expect(res.headers.allow).to.equal('POST');
    });
  });

  describe('protocol', () => {
    it('initializes with the server name and instructions', async () => {
      const key = await enableServer();
      const res = await rpc(key, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      });
      expect(res.status).to.equal(200);
      expect(res.body.result.serverInfo.name).to.equal('pm2-hawkeye');
      expect(res.body.result.instructions).to.contain('get_deployment_status');
    });

    it('lists only the read tools by default', async () => {
      const key = await enableServer();
      const res = await rpc(key, 'tools/list');
      const names = res.body.result.tools.map((tool) => tool.name);
      expect(names).to.have.members(READ_TOOLS);
      const listProcesses = res.body.result.tools.find((tool) => tool.name === 'list_processes');
      expect(listProcesses.annotations.readOnlyHint).to.equal(true);
    });

    it('lists a write tool once it is turned on and hides a read tool turned off', async () => {
      const key = await enableServer();
      await setToolOverrides({ restart_process: true, get_logs: false });
      const res = await rpc(key, 'tools/list');
      const tools = res.body.result.tools;
      const names = tools.map((tool) => tool.name);
      expect(names).to.include('restart_process');
      expect(names).to.not.include('get_logs');
      const restart = tools.find((tool) => tool.name === 'restart_process');
      expect(restart.annotations.readOnlyHint).to.equal(false);
      expect(restart.annotations.destructiveHint).to.equal(false);
    });

    it('refuses to call a tool that is off', async () => {
      const key = await enableServer();
      const res = await rpc(key, 'tools/call', { name: 'delete_deployment', arguments: { deployment: 'x' } });
      expect(res.status).to.equal(200);
      const failed = res.body.error !== undefined || res.body.result?.isError === true;
      expect(failed).to.equal(true);
    });
  });

  describe('tools', () => {
    it('list_deployments returns env var names but never their values', async () => {
      const key = await enableServer();
      await createDeployment({
        pm2Name: 'secret-app',
        repoUrl: 'https://github.com/example/secret-app.git',
        branch: 'main',
        deployPath: '/tmp/secret-app',
        startScript: 'index.js',
        installCmd: 'npm install',
        envVars: { API_TOKEN: 'super-secret-value' },
        pm2Options: {},
      });
      const result = await callTool(key, 'list_deployments');
      const text = result.content[0].text;
      expect(text).to.not.contain('super-secret-value');
      const { deployments } = JSON.parse(text);
      expect(deployments).to.have.length(1);
      expect(deployments[0].env_var_names).to.deep.equal(['API_TOKEN']);
      expect(deployments[0]).to.not.have.property('env_vars');
    });

    it('get_deployment_status finds a deployment by app name', async () => {
      const key = await enableServer();
      await createDeployment({
        pm2Name: 'status-app',
        repoUrl: 'https://github.com/example/status-app.git',
        branch: 'main',
        deployPath: '/tmp/status-app',
        startScript: 'index.js',
        installCmd: 'npm install',
        envVars: {},
        pm2Options: {},
      });
      const result = await callTool(key, 'get_deployment_status', { deployment: 'status-app' });
      const status = JSON.parse(result.content[0].text);
      expect(status.appName).to.equal('status-app');
      expect(status.run).to.equal(null);
    });

    it('reports an unknown deployment as a failed call', async () => {
      const key = await enableServer();
      const result = await callTool(key, 'get_deployment_status', { deployment: 'nope' });
      expect(result.isError).to.equal(true);
      expect(result.content[0].text).to.contain('Deployment not found');
    });

    it('update_deployment merges env vars and keeps the values it does not touch', async () => {
      const key = await enableServer();
      await setToolOverrides({ update_deployment: true });
      await createDeployment({
        pm2Name: 'merge-app',
        repoUrl: 'https://github.com/example/merge-app.git',
        branch: 'main',
        deployPath: '/tmp/merge-app',
        startScript: 'server.js',
        installCmd: 'npm ci',
        envVars: { KEEP: 'kept', DROP: 'gone', CHANGE: 'old' },
        pm2Options: {},
      });
      const result = await callTool(key, 'update_deployment', {
        deployment: 'merge-app',
        branch: 'develop',
        envVars: { CHANGE: 'new', ADD: 'added' },
        removeEnvVars: ['DROP'],
      });
      expect(result.isError).to.not.equal(true);
      const row = await getDb().get('SELECT * FROM deployments WHERE pm2_name = ?', ['merge-app']);
      expect(row.branch).to.equal('develop');
      expect(row.start_script).to.equal('server.js');
      expect(row.install_cmd).to.equal('npm ci');
      expect(JSON.parse(row.env_vars)).to.deep.equal({ KEEP: 'kept', CHANGE: 'new', ADD: 'added' });
    });

    describe('update_env_file', () => {
      let dir;
      let envPath;

      beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-mcp-env-'));
        envPath = path.join(dir, 'secrets', 'env-app', '.env');
      });

      afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
      });

      /** A deployment that never deployed, so no call reaches PM2. */
      async function createEnvApp(envFile) {
        await createDeployment({
          pm2Name: 'env-app',
          repoUrl: 'https://github.com/example/env-app.git',
          branch: 'main',
          deployPath: path.join(dir, 'apps', 'env-app'),
          startScript: 'server.js',
          installCmd: 'skip',
          pm2Options: envFile ? { env_file: envFile } : {},
        });
      }

      it('is off until it is turned on', async () => {
        const key = await enableServer();
        await createEnvApp(envPath);
        const result = await callTool(key, 'update_env_file', { deployment: 'env-app', set: { A: '1' } });
        expect(result.isError).to.equal(true);
        expect(fs.existsSync(envPath)).to.equal(false);
      });

      it('sets and removes variables and answers with names only', async () => {
        const key = await enableServer();
        await setToolOverrides({ update_env_file: true });
        await createEnvApp(envPath);
        fs.mkdirSync(path.dirname(envPath), { recursive: true });
        fs.writeFileSync(envPath, '# keep me\nOLD=old-secret\nGONE=bye\n');

        const result = await callTool(key, 'update_env_file', {
          deployment: 'env-app',
          set: { OLD: 'new-secret', TOKEN: 'super secret value' },
          unset: ['GONE'],
        });

        expect(result.isError).to.not.equal(true);
        const text = result.content[0].text;
        for (const value of ['new-secret', 'super secret value', 'old-secret', 'bye']) {
          expect(text).to.not.contain(value);
        }
        const body = JSON.parse(text);
        expect(body).to.include({ ok: true, path: envPath, created: false });
        expect(body.changed).to.deep.equal(['OLD']);
        expect(body.added).to.deep.equal(['TOKEN']);
        expect(body.removed).to.deep.equal(['GONE']);
        expect(body.names).to.deep.equal(['OLD', 'TOKEN']);
        expect(fs.readFileSync(envPath, 'utf8')).to.equal("# keep me\nOLD=new-secret\nTOKEN='super secret value'\n");
        expect(fs.statSync(envPath).mode & 0o777).to.equal(0o600);
      });

      it('creates the file, and reports a restart that cannot start next to it', async () => {
        const key = await enableServer();
        await setToolOverrides({ update_env_file: true });
        await createEnvApp(envPath);

        const result = await callTool(key, 'update_env_file', {
          deployment: 'env-app',
          set: { A: '1' },
          restart: true,
        });

        const body = JSON.parse(result.content[0].text);
        expect(body.created).to.equal(true);
        expect(body.restart).to.equal('not started');
        expect(body.restartError).to.match(/Deploy it once first/);
        expect(fs.readFileSync(envPath, 'utf8')).to.equal('A=1\n');
      });

      it('explains what to do when the deployment has no env file', async () => {
        const key = await enableServer();
        await setToolOverrides({ update_env_file: true });
        await createEnvApp(null);
        const result = await callTool(key, 'update_env_file', { deployment: 'env-app', set: { A: '1' } });
        expect(result.isError).to.equal(true);
        expect(result.content[0].text).to.contain('has no env file');
        expect(result.content[0].text).to.contain(path.join(dir, 'apps', '.shared', 'env-app', '.env'));
      });
    });

    describe('create_backup', () => {
      let folder;

      beforeEach(async () => {
        await getDb().run("DELETE FROM alerting_settings WHERE key LIKE 'backup.%'");
        folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-mcp-backup-'));
        await saveBackupSettings({ folder });
      });

      afterEach(async () => {
        await getDb().run("DELETE FROM alerting_settings WHERE key LIKE 'backup.%'");
        fs.rmSync(folder, { recursive: true, force: true });
      });

      it('is off by default', async () => {
        const key = await enableServer();
        const res = await rpc(key, 'tools/list');
        expect(res.body.result.tools.map((tool) => tool.name)).to.not.include('create_backup');
      });

      it('backs up only the Hawkeye settings', async () => {
        const key = await enableServer();
        await setToolOverrides({ create_backup: true });
        await setBackupPassword('correct horse');
        const result = await callTool(key, 'create_backup', { scope: 'settings' });
        expect(result.isError).to.not.equal(true);
        const backup = JSON.parse(result.content[0].text);
        expect(backup.file).to.match(/^hawkeye-backup-\d{8}-\d{6}-mcp\.hkb$/);
        expect(backup.deployments).to.deep.equal([]);
        expect(backup.settings).to.equal(true);
        expect(backup.size).to.be.above(0);
        expect(fs.existsSync(path.join(folder, backup.file))).to.equal(true);
      });

      it('names no secret in its answer', async () => {
        const key = await enableServer();
        await setToolOverrides({ create_backup: true });
        await setBackupPassword('correct horse');
        await createDeployment({
          pm2Name: 'backup-app',
          repoUrl: 'https://github.com/example/backup-app.git',
          branch: 'main',
          deployPath: path.join(config.DEPLOY_BASE_DIR, 'backup-app'),
          startScript: 'index.js',
          installCmd: 'npm install',
          envVars: { API_TOKEN: 'super-secret-value' },
          pm2Options: {},
        });
        const result = await callTool(key, 'create_backup', { scope: 'all' });
        const text = result.content[0].text;
        expect(result.isError).to.not.equal(true);
        expect(JSON.parse(text).deployments).to.deep.equal(['backup-app']);
        expect(text).to.not.contain('super-secret-value');
        expect(text).to.not.contain('correct horse');
      });

      it('asks for names when the scope is deployments', async () => {
        const key = await enableServer();
        await setToolOverrides({ create_backup: true });
        await setBackupPassword('correct horse');
        const result = await callTool(key, 'create_backup', { scope: 'deployments' });
        expect(result.isError).to.equal(true);
        expect(result.content[0].text).to.contain('Name at least one deployment.');
      });

      it('fails without a backup password', async () => {
        const key = await enableServer();
        await setToolOverrides({ create_backup: true });
        const result = await callTool(key, 'create_backup', { scope: 'settings' });
        expect(result.isError).to.equal(true);
        expect(result.content[0].text).to.contain('Set a backup password first.');
      });
    });

    describe('SQL', () => {
      let dir;
      let dbFile;

      beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hawkeye-mcp-sql-'));
        dbFile = path.join(dir, 'app.db');
        const db = new Database(dbFile);
        db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
          INSERT INTO users (name) VALUES ('ada'), ('bob');`);
        db.close();
        await getDb().run('DELETE FROM sql_connections');
      });

      afterEach(async () => {
        await getDb().run('DELETE FROM sql_connections');
        fs.rmSync(dir, { recursive: true, force: true });
      });

      /** Save a SQLite connection to the test file. */
      const sqlite = async (readOnly) =>
        (await createConnection({ name: 'App DB', type: 'sqlite', path: dbFile, readOnly })).connection;

      /** The parsed answer of a tool call that worked. */
      const answer = (result) => {
        expect(result.isError, result.content[0].text).to.not.equal(true);
        return JSON.parse(result.content[0].text);
      };

      it('reads by default and keeps write_database off', async () => {
        const key = await enableServer();
        const names = (await rpc(key, 'tools/list')).body.result.tools.map((tool) => tool.name);
        expect(names).to.include.members(['list_databases', 'query_database']);
        expect(names).to.not.include('write_database');
      });

      it('lists the connections without passwords, and says which tools can use', async () => {
        const key = await enableServer();
        await sqlite(true);
        await createConnection({
          name: 'Shop',
          type: 'postgres',
          host: 'db.internal',
          user: 'shop',
          password: 'pg-secret',
          rememberPassword: 'never',
        });
        const result = await callTool(key, 'list_databases');
        expect(result.content[0].text).to.not.contain('pg-secret');
        const { connections } = answer(result);
        const byName = Object.fromEntries(connections.map((c) => [c.name, c]));
        expect(byName['App DB']).to.include({ type: 'sqlite', path: dbFile, readOnly: true, usableByTools: true });
        expect(byName.Shop).to.include({ type: 'postgres', host: 'db.internal', usableByTools: false });

        const refused = await callTool(key, 'query_database', { connection: 'shop', sql: 'SELECT 1' });
        expect(refused.isError).to.equal(true);
        expect(refused.content[0].text).to.contain('keeps no password');
      });

      it('names the tables and columns of a connection', async () => {
        const key = await enableServer();
        await sqlite(true);
        const { connection, schemas } = answer(await callTool(key, 'list_databases', { connection: 'app db' }));
        expect(connection.name).to.equal('App DB');
        expect(schemas[0].tables).to.deep.equal([
          {
            name: 'users',
            columns: [
              { name: 'id', type: 'INTEGER' },
              { name: 'name', type: 'TEXT' },
            ],
          },
        ]);
      });

      it('query_database reads rows and refuses a statement that writes', async () => {
        const key = await enableServer();
        const { id } = await sqlite(false);
        const rows = answer(
          await callTool(key, 'query_database', {
            connection: id,
            sql: 'SELECT id, name FROM users ORDER BY id',
            limit: 1,
          }),
        );
        expect(rows.rows).to.deep.equal([[1, 'ada']]);
        expect(rows.truncated).to.equal(true);
        expect(rows).to.not.have.property('editable');

        const write = await callTool(key, 'query_database', {
          connection: id,
          sql: "DELETE FROM users WHERE name = 'bob'",
        });
        expect(write.isError).to.equal(true);
        expect(write.content[0].text).to.contain('write_database');
        const unknown = await callTool(key, 'query_database', { connection: 'nope', sql: 'SELECT 1' });
        expect(unknown.content[0].text).to.contain('Connection not found: nope');
      });

      it('write_database changes data once it is on, but not over a read-only connection', async () => {
        const key = await enableServer();
        await setToolOverrides({ write_database: true });
        const tools = (await rpc(key, 'tools/list')).body.result.tools;
        expect(tools.find((tool) => tool.name === 'write_database').annotations.destructiveHint).to.equal(true);

        await sqlite(false);
        const done = answer(
          await callTool(key, 'write_database', {
            connection: 'App DB',
            sql: "UPDATE users SET name = 'eve' WHERE id = 2",
          }),
        );
        expect(done.affected).to.equal(1);

        await getDb().run('DELETE FROM sql_connections');
        await sqlite(true);
        const refused = await callTool(key, 'write_database', { connection: 'App DB', sql: 'DELETE FROM users' });
        expect(refused.isError).to.equal(true);
        expect(refused.content[0].text).to.contain('read only');

        const check = new Database(dbFile, { readonly: true });
        expect(check.prepare('SELECT name FROM users ORDER BY id').pluck().all()).to.deep.equal(['ada', 'eve']);
        check.close();
      });
    });

    it('get_host_metrics returns the current reading and the history', async () => {
      const key = await enableServer();
      const result = await callTool(key, 'get_host_metrics');
      const body = JSON.parse(result.content[0].text);
      expect(body).to.have.property('current');
      expect(body.samples).to.be.an('array');
    });
  });
});
