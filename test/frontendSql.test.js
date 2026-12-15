/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import {
  MAX_TABS,
  buildPostgresUrl,
  cellEditProblem,
  cellEditRequest,
  cleanStatement,
  completionSchema,
  isNumericType,
  nextQueryName,
  otherDatabase,
  parsePostgresUrl,
  quoteIdent,
  restoreTabs,
  schemaKey,
  splitStatements,
  statementAt,
  tabTitle,
  tableQuery,
  toCsv,
  toTsv,
  withCell,
} from '../src/services/sql.js';
import {
  cpuLevel,
  filterAndSortProcesses,
  formatCpuTime,
  formatUptime,
  killQuestion,
  nextSort,
  processRowKey,
} from '../src/services/systemProcesses.js';
import { readPreference, writePreference } from '../src/services/preferences.js';
import { SQL_EXPLORER_KEY, isViewKey } from '../src/services/views.js';

/**
 * A Storage stand-in backed by a Map.
 *
 * @returns {Storage}
 */
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
}

describe('SQL Explorer helpers', () => {
  describe('splitStatements', () => {
    it('splits at semicolons and drops empty statements', () => {
      const parts = splitStatements('SELECT 1;\n\nSELECT 2;\n  ;');
      expect(parts.map((p) => p.text.trim())).to.deep.equal(['SELECT 1;', 'SELECT 2;']);
    });

    it('ignores semicolons in strings, quoted names and comments', () => {
      const sql = "SELECT 'a;b', \"x;y\" -- c;d\nFROM t /* e;f */;\nSELECT 'it''s; fine';";
      const parts = splitStatements(sql);
      expect(parts).to.have.length(2);
      expect(parts[1].text.trim()).to.equal("SELECT 'it''s; fine';");
    });

    it('ignores semicolons in dollar quotes', () => {
      const sql =
        'CREATE FUNCTION f() RETURNS int AS $body$ BEGIN RETURN 1; END; $body$ LANGUAGE plpgsql;\nSELECT f();';
      const parts = splitStatements(sql);
      expect(parts).to.have.length(2);
      expect(parts[0].text).to.contain('END; $body$');
    });

    it('drops a part that only holds comments', () => {
      expect(splitStatements('-- only a note\n/* and another */')).to.deep.equal([]);
    });

    it('keeps a last statement without semicolon', () => {
      const parts = splitStatements('SELECT 1;\nSELECT 2');
      expect(parts[1]).to.include({ start: 9, end: 18 });
    });
  });

  describe('statementAt', () => {
    const sql = 'SELECT 1;\n\nSELECT 2;\n';

    it('picks the statement the cursor is in', () => {
      expect(statementAt(sql, 3).text.trim()).to.equal('SELECT 1;');
      expect(statementAt(sql, 14).text.trim()).to.equal('SELECT 2;');
    });

    it('picks the statement before when the cursor is in blank space after it', () => {
      expect(statementAt(sql, 10).text.trim()).to.equal('SELECT 1;');
      expect(statementAt(sql, sql.length).text.trim()).to.equal('SELECT 2;');
    });

    it('picks the first statement for a cursor before any code', () => {
      expect(statementAt('\n\nSELECT 1;', 0).text.trim()).to.equal('SELECT 1;');
    });

    it('returns null without code', () => {
      expect(statementAt('  -- nothing', 3)).to.equal(null);
    });
  });

  it('cleanStatement trims and drops the final semicolon', () => {
    expect(cleanStatement('\n  SELECT 1 ;  \n')).to.equal('SELECT 1');
    expect(cleanStatement("SELECT ';'")).to.equal("SELECT ';'");
  });

  describe('PostgreSQL URLs', () => {
    it('reads every part of a URL', () => {
      expect(parsePostgresUrl('postgresql://chriz:s%40cret@db.example:15432/app?sslmode=require')).to.deep.equal({
        host: 'db.example',
        port: 15432,
        user: 'chriz',
        password: 's@cret',
        database: 'app',
        ssl: 'require',
      });
    });

    it('fills defaults and maps the ssl modes', () => {
      const url = parsePostgresUrl('postgres://localhost');
      expect(url).to.include({ port: 5432, database: 'postgres', ssl: 'disable', user: '', password: '' });
      expect(parsePostgresUrl('postgres://h/db?sslmode=verify-ca').ssl).to.equal('verify-full');
      expect(parsePostgresUrl('postgres://h/db?sslmode=prefer').ssl).to.equal('require');
    });

    it('reads an IPv6 host', () => {
      expect(parsePostgresUrl('postgresql://[::1]:5433/x').host).to.equal('::1');
    });

    it('refuses anything that is no PostgreSQL URL', () => {
      expect(parsePostgresUrl('mysql://localhost/db')).to.equal(null);
      expect(parsePostgresUrl('not a url')).to.equal(null);
      expect(parsePostgresUrl('jdbc:postgresql://localhost/db')).to.equal(null);
    });

    it('refuses a URL with a % that starts no escape instead of throwing', () => {
      expect(parsePostgresUrl('postgres://u:50%off@db/x')).to.equal(null);
      expect(parsePostgresUrl('postgres://50%off@db/x')).to.equal(null);
      expect(parsePostgresUrl('postgres://u@db/sales%zz')).to.equal(null);
      expect(parsePostgresUrl('postgres://u@d%zzb/x')).to.equal(null);
      expect(parsePostgresUrl('postgres://u:50%25off@db/x').password).to.equal('50%off');
    });

    it('builds a URL without password', () => {
      expect(
        buildPostgresUrl({ host: 'localhost', port: 15432, user: 'chriz', database: 'postgres', ssl: 'disable' }),
      ).to.equal('postgresql://chriz@localhost:15432/postgres');
      expect(buildPostgresUrl({ host: '::1', port: '', user: '', database: 'a b', ssl: 'require' })).to.equal(
        'postgresql://[::1]:5432/a%20b?sslmode=require',
      );
    });
  });

  describe('tabs', () => {
    it('takes the title from a leading comment', () => {
      expect(tabTitle('\n-- Open orders\nSELECT 1', 'Query 1')).to.equal('Open orders');
      expect(tabTitle('SELECT 1\n-- later', 'Query 1')).to.equal('Query 1');
      expect(tabTitle(`-- ${'x'.repeat(60)}`, 'Q')).to.have.length(40);
    });

    it('numbers new tabs after the highest one', () => {
      expect(nextQueryName([])).to.equal('Query 1');
      expect(nextQueryName([{ name: 'Query 2' }, { name: 'users' }, { name: 'Query 7' }])).to.equal('Query 8');
    });

    it('restores stored tabs and drops malformed ones', () => {
      const restored = restoreTabs({
        tabs: [
          { id: 'a', sql: 'SELECT 1', name: '', connectionId: 5 },
          { id: 'b' },
          null,
          { id: 'c', sql: '', name: 'Q', database: 'shop' },
        ],
        activeId: 'missing',
      });
      expect(restored.tabs).to.deep.equal([
        { id: 'a', name: 'Query', connectionId: null, database: null, sql: 'SELECT 1' },
        { id: 'c', name: 'Q', connectionId: null, database: 'shop', sql: '' },
      ]);
      expect(restored.activeId).to.equal('a');
      expect(restoreTabs(null)).to.deep.equal({ tabs: [], activeId: null });
    });

    it('keeps at most MAX_TABS tabs', () => {
      const tabs = Array.from({ length: MAX_TABS + 5 }, (_, i) => ({ id: String(i), sql: '' }));
      expect(restoreTabs({ tabs }).tabs).to.have.length(MAX_TABS);
    });
  });

  it("tells another database of a PostgreSQL server from the connection's own", () => {
    const pg = { type: 'postgres', database: 'postgres' };
    expect(otherDatabase(pg, 'shop')).to.equal('shop');
    expect(otherDatabase(pg, 'postgres')).to.equal(null);
    expect(otherDatabase(pg, null)).to.equal(null);
    expect(otherDatabase({ type: 'sqlite' }, 'shop')).to.equal(null);
    expect(otherDatabase(null, 'shop')).to.equal(null);
    expect(schemaKey('c1', null)).to.equal('c1');
    expect(schemaKey('c1', 'shop')).to.equal('c1/d:shop');
  });

  it('quotes identifiers and builds the table query', () => {
    expect(quoteIdent('we"ird')).to.equal('"we""ird"');
    expect(tableQuery('public', 'users')).to.equal('SELECT * FROM "public"."users"\nLIMIT 100;');
    expect(tableQuery(null, 'logs')).to.equal('SELECT * FROM "logs"\nLIMIT 100;');
  });

  it('writes CSV and TSV', () => {
    const columns = [{ name: 'id' }, { name: 'note' }];
    const rows = [
      [1, 'plain'],
      [2, 'a, "b"\nc'],
      [3, null],
    ];
    expect(toCsv(columns, rows)).to.equal('id,note\r\n1,plain\r\n2,"a, ""b""\nc"\r\n3,');
    expect(toTsv(columns, rows)).to.equal('id\tnote\n1\tplain\n2\ta, "b" c\n3\t');
  });

  describe('cell edits', () => {
    const result = {
      editable: { schema: 'main', table: 'settings', columns: ['value', 'key', null], key: [1] },
      rows: [
        ['{"a":1}', 'mcp.tools', 2],
        ['urgent', 'priority', 2],
      ],
    };

    it('says why a cell cannot be edited', () => {
      expect(cellEditProblem(result, 0, false)).to.equal(null);
      expect(cellEditProblem(result, 2, false)).to.match(/computed, not a column of settings/);
      expect(cellEditProblem(result, 0, true)).to.match(/read only/);
      expect(cellEditProblem({ editable: null }, 0, false)).to.match(/one table/);
      expect(cellEditProblem(null, 0, false)).to.match(/one table/);
    });

    it('sends the key of the row and the value the cell showed', () => {
      expect(cellEditRequest(result, 1, 0, 'high')).to.deep.equal({
        schema: 'main',
        table: 'settings',
        column: 'value',
        key: [{ column: 'key', value: 'priority' }],
        shown: 'urgent',
        value: 'high',
      });
    });

    it('replaces one cell and leaves the old result alone', () => {
      const next = withCell(result, 1, 0, 'high');
      expect(next.rows[1]).to.deep.equal(['high', 'priority', 2]);
      expect(next.rows[0]).to.equal(result.rows[0]);
      expect(result.rows[1][0]).to.equal('urgent');
      expect(next.editable).to.equal(result.editable);
    });
  });

  it('knows numeric column types', () => {
    for (const type of ['int4', 'INTEGER', 'bigint', 'numeric(10,2)', 'double precision', 'REAL']) {
      expect(isNumericType(type), type).to.equal(true);
    }
    for (const type of ['text', 'interval', 'point', null, 'timestamptz']) {
      expect(isNumericType(type), String(type)).to.equal(false);
    }
  });

  it('turns a schema into the completion namespace', () => {
    const schema = {
      schemas: [
        {
          name: 'public',
          tables: [{ name: 'users', columns: [{ name: 'id' }, { name: 'email' }] }],
          views: [{ name: 'active_users', columns: [{ name: 'id' }] }],
        },
      ],
    };
    expect(completionSchema(schema)).to.deep.equal({ public: { users: ['id', 'email'], active_users: ['id'] } });
    expect(completionSchema(null)).to.deep.equal({});
  });
});

describe('System process helpers', () => {
  const processes = [
    { pid: 30, user: 'root', command: '/sbin/init', cpu: 0.5, mem: 0.1, pm2: null, startedAt: 1 },
    { pid: 12, user: 'chriz', command: 'node server.js', cpu: 12, mem: 2, pm2: { name: 'shop-api' }, startedAt: 2 },
    { pid: 20, user: 'chriz', command: 'postgres: writer', cpu: 12, mem: 1, pm2: null, startedAt: 3 },
  ];

  it('sorts by CPU and breaks ties by pid', () => {
    expect(filterAndSortProcesses(processes).map((p) => p.pid)).to.deep.equal([12, 20, 30]);
    expect(filterAndSortProcesses(processes, { sort: 'command', dir: 1 }).map((p) => p.pid)).to.deep.equal([
      30, 12, 20,
    ]);
    expect(filterAndSortProcesses(processes, { sort: 'pid', dir: -1 }).map((p) => p.pid)).to.deep.equal([30, 20, 12]);
  });

  it('filters by text and owner', () => {
    expect(filterAndSortProcesses(processes, { query: 'SHOP' }).map((p) => p.pid)).to.deep.equal([12]);
    expect(filterAndSortProcesses(processes, { query: '30' }).map((p) => p.pid)).to.deep.equal([30]);
    expect(filterAndSortProcesses(processes, { onlyUser: 'chriz' })).to.have.length(2);
  });

  it('does not reorder the input array', () => {
    const copy = [...processes];
    filterAndSortProcesses(copy, { sort: 'pid', dir: 1 });
    // filter() returns a new array, so the sort never touches the caller's list.
    expect(copy.map((p) => p.pid)).to.deep.equal([30, 12, 20]);
  });

  it('flips the direction on the same column and starts fresh on another', () => {
    expect(nextSort({ sort: 'cpu', dir: -1 }, 'cpu')).to.deep.equal({ sort: 'cpu', dir: 1 });
    expect(nextSort({ sort: 'cpu', dir: 1 }, 'command')).to.deep.equal({ sort: 'command', dir: 1 });
    expect(nextSort({ sort: 'pid', dir: 1 }, 'mem')).to.deep.equal({ sort: 'mem', dir: -1 });
  });

  it('asks the kill question that fits the process', () => {
    expect(killQuestion({ pid: 1, kind: 'self', pm2: null })).to.equal('End Hawkeye itself?');
    expect(killQuestion({ pid: 2, kind: 'pm2-daemon', pm2: null })).to.equal('End PM2 and all its apps?');
    expect(killQuestion({ pid: 3, kind: 'pm2', pm2: { name: 'shop' } })).to.equal('End shop? PM2 restarts it.');
    expect(killQuestion({ pid: 4, kind: null, pm2: null })).to.equal('End PID 4?');
  });

  it('formats CPU time and uptime like htop', () => {
    expect(formatCpuTime(5.5)).to.equal('0:05.50');
    expect(formatCpuTime(125.25)).to.equal('2:05.25');
    expect(formatCpuTime(3723)).to.equal('1:02:03');
    expect(formatUptime(3 * 86_400 + 3 * 3600 + 12 * 60)).to.equal('3 d 03:12');
    expect(formatUptime(59)).to.equal('00:00');
  });

  it('keys rows by pid and start time', () => {
    expect(processRowKey({ pid: 7, startedAt: 99 })).to.equal('7:99');
  });

  it('rates CPU pressure', () => {
    expect(cpuLevel(10)).to.equal('normal');
    expect(cpuLevel(50)).to.equal('warn');
    expect(cpuLevel(120)).to.equal('critical');
  });
});

describe('browser preferences and views', () => {
  it('stores and reads JSON values', () => {
    const storage = memoryStorage();
    writePreference('k', { a: 1 }, storage);
    expect(readPreference('k', null, storage)).to.deep.equal({ a: 1 });
    expect(readPreference('missing', 'fallback', storage)).to.equal('fallback');
  });

  it('falls back when storage is blocked or broken', () => {
    const blocked = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    expect(readPreference('k', false, blocked)).to.equal(false);
    expect(() => writePreference('k', true, blocked)).to.not.throw();
    const storage = memoryStorage();
    storage.setItem('bad', '{not json');
    expect(readPreference('bad', 1, storage)).to.equal(1);
  });

  it('tells view keys from process selections', () => {
    expect(isViewKey(SQL_EXPLORER_KEY)).to.equal(true);
    expect(isViewKey(3)).to.equal(false);
    expect(isViewKey('deployment:abc')).to.equal(false);
    expect(isViewKey(null)).to.equal(false);
  });
});
