/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../../services/api.js';
import { PREFERENCE_KEYS, readPreference, writePreference } from '../../services/preferences.js';
import {
  MAX_TABS,
  ROW_LIMITS,
  cellEditRequest,
  cleanStatement,
  completionSchema,
  nextQueryName,
  otherDatabase,
  restoreTabs,
  schemaKey,
  statementAt,
  tabTitle,
  tableQuery,
  withCell,
} from '../../services/sql.js';
import { Play, Plus, X } from '../Icon.jsx';
import ConnectionTree from './ConnectionTree.jsx';
import ConnectionModal from './ConnectionModal.jsx';
import ResultPanel from './ResultPanel.jsx';
import SqlEditor from './SqlEditor.jsx';

/** Height of the editor, and its limits when the user drags the divider. */
const EDITOR_HEIGHT = { initial: 240, min: 96, max: 720 };

/** A new tab id. */
const newId = () => `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * The tabs this browser kept, or one empty tab.
 *
 * @returns {{ tabs: object[], activeId: string }}
 */
function initialTabs() {
  const restored = restoreTabs(readPreference(PREFERENCE_KEYS.sqlTabs, null));
  if (restored.tabs.length > 0) return restored;
  const id = newId();
  return { tabs: [{ id, name: 'Query 1', connectionId: null, database: null, sql: '' }], activeId: id };
}

/**
 * The SQL Explorer page: connections on the left, query tabs on the right,
 * each tab with its own connection, database, editor and result.
 *
 * Like the Settings pages it keeps its own state and requests; the query
 * tabs and their SQL are kept in this browser, the results are not. A
 * password a connection does not keep stays in this page until reload.
 *
 * @param {{ onCsrfRefresh: () => Promise<string> }} props
 */
export default function SqlExplorer({ onCsrfRefresh }) {
  const [connections, setConnections] = useState([]);
  const [loaded, setLoaded] = useState(false);
  /** @type {[Record<string, object>, Function]} schema state by schemaKey(connection, database) */
  const [schemas, setSchemas] = useState({});
  const [expanded, setExpanded] = useState(() => new Set());
  const [filter, setFilter] = useState('');
  /** Passwords typed on this page, by connection id. */
  const passwordsRef = useRef({});
  const [{ tabs, activeId }, setTabState] = useState(initialTabs);
  /** @type {[Record<string, object>, Function]} last run by tab id */
  const [runs, setRuns] = useState({});
  const [limit, setLimit] = useState(500);
  const [modal, setModal] = useState(null);
  const [cursor, setCursor] = useState({ line: 1, column: 1 });
  const [editorHeight, setEditorHeight] = useState(EDITOR_HEIGHT.initial);
  const [pageError, setPageError] = useState('');
  const viewRef = useRef(null);

  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const byId = useMemo(() => new Map(connections.map((c) => [c.id, c])), [connections]);
  const activeConnection = activeTab ? (byId.get(activeTab.connectionId) ?? null) : null;
  /** Database of the open tab when it is not its connection's own one. */
  const activeDatabase = otherDatabase(activeConnection, activeTab?.database);
  const activeSchemaKey = activeConnection ? schemaKey(activeConnection.id, activeDatabase) : null;

  // Keep the tabs in this browser.
  useEffect(() => {
    writePreference(PREFERENCE_KEYS.sqlTabs, { tabs, activeId });
  }, [tabs, activeId]);

  const loadConnections = useCallback(
    () =>
      fetchJson('/api/sql/connections')
        .then((payload) => {
          setConnections(payload.connections);
          setLoaded(true);
          return payload.connections;
        })
        .catch((loadError) => {
          setPageError(`Failed to load the connections: ${loadError.message}`);
          return [];
        }),
    [],
  );

  useEffect(() => {
    loadConnections();
  }, [loadConnections]);

  // A tab without a connection (new, or its connection was deleted) takes
  // the first one.
  useEffect(() => {
    if (connections.length === 0) return;
    setTabState((state) => {
      const fallback = connections[0].id;
      let changed = false;
      const next = state.tabs.map((t) => {
        if (t.connectionId && connections.some((c) => c.id === t.connectionId)) return t;
        changed = true;
        return { ...t, connectionId: fallback, database: null };
      });
      return changed ? { ...state, tabs: next } : state;
    });
  }, [connections]);

  /**
   * Load the schema of a connection, or of another database on its server,
   * for the tree and the completion. The connection's own schema also names
   * the server's databases.
   *
   * @param {object} connection
   * @param {string|null} [database] - Another database of a PostgreSQL server.
   */
  const loadSchema = useCallback((connection, database = null) => {
    const key = schemaKey(connection.id, database);
    setSchemas((prev) => ({ ...prev, [key]: { status: 'loading', connectionId: connection.id, database } }));
    const password = passwordsRef.current[connection.id];
    const query = database ? `?database=${encodeURIComponent(database)}` : '';
    fetchJson(`/api/sql/connections/${connection.id}/schema${query}`, {
      headers: password ? { 'X-Db-Password': password } : {},
    })
      .then(({ result }) => {
        const entry = { connectionId: connection.id, database };
        setSchemas((prev) => ({
          ...prev,
          [key]:
            result.status === 'ok'
              ? { ...entry, status: 'ok', data: result }
              : { ...entry, status: result.status, error: result.error },
        }));
        if (result.status !== 'ok') return;
        // Open the way to the tables of the default schema.
        const base = connection.type === 'sqlite' ? `c:${connection.id}` : `c:${connection.id}/d:${result.database}`;
        const main = connection.type === 'sqlite' ? 'main' : 'public';
        setExpanded((prev) => {
          const next = new Set(prev);
          if (connection.type === 'postgres' && !database) next.add(base);
          if (result.schemas.some((s) => s.name === main)) {
            next.add(`${base}/s:${main}`);
            next.add(`${base}/s:${main}/tables`);
          }
          return next;
        });
      })
      .catch((loadError) =>
        setSchemas((prev) => ({
          ...prev,
          [key]: { connectionId: connection.id, database, status: 'error', error: loadError.message },
        })),
      );
  }, []);

  // The open tab gets the schema of its database, for the completion, and
  // of its connection's own database, which names the databases to pick from.
  useEffect(() => {
    if (!activeConnection) return;
    if (!schemas[activeConnection.id]) loadSchema(activeConnection);
    if (activeDatabase && !schemas[activeSchemaKey]) loadSchema(activeConnection, activeDatabase);
  }, [activeConnection, activeDatabase, activeSchemaKey, schemas, loadSchema]);

  const toggle = useCallback((key) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const toggleConnection = (connection) => {
    toggle(`c:${connection.id}`);
    const state = schemas[connection.id];
    if (!state || state.status === 'error') loadSchema(connection);
  };

  const toggleDatabase = (connection, database) => {
    toggle(`c:${connection.id}/d:${database}`);
    const other = otherDatabase(connection, database);
    const state = schemas[schemaKey(connection.id, other)];
    if (!state || state.status === 'error') loadSchema(connection, other);
  };

  /**
   * Change one tab.
   *
   * @param {string} id
   * @param {object} patch
   */
  const updateTab = (id, patch) =>
    setTabState((state) => ({ ...state, tabs: state.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t)) }));

  /**
   * Open a new tab and switch to it. Without a connection it takes the one
   * and the database of the open tab.
   *
   * @param {{ name?: string, connectionId?: string|null, database?: string|null, sql?: string }} [init]
   * @returns {string} The id of the tab.
   */
  const addTab = (init = {}) => {
    const id = newId();
    setTabState((state) => {
      const tab = {
        id,
        name: init.name ?? nextQueryName(state.tabs),
        connectionId: init.connectionId ?? activeTab?.connectionId ?? connections[0]?.id ?? null,
        database: init.connectionId ? (init.database ?? null) : (activeTab?.database ?? null),
        sql: init.sql ?? '',
      };
      // Past the limit the oldest tab other than the open one goes.
      const kept = state.tabs.length >= MAX_TABS ? state.tabs.filter((t) => t.id !== state.tabs[0].id) : state.tabs;
      return { tabs: [...kept, tab], activeId: id };
    });
    return id;
  };

  const closeTab = (id) => {
    setRuns((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setTabState((state) => {
      const index = state.tabs.findIndex((t) => t.id === id);
      const rest = state.tabs.filter((t) => t.id !== id);
      if (rest.length === 0) {
        const fresh = {
          id: newId(),
          name: 'Query 1',
          connectionId: state.tabs[index]?.connectionId ?? null,
          database: state.tabs[index]?.database ?? null,
          sql: '',
        };
        return { tabs: [fresh], activeId: fresh.id };
      }
      const activeIdNext = state.activeId === id ? rest[Math.max(0, index - 1)].id : state.activeId;
      return { tabs: rest, activeId: activeIdNext };
    });
  };

  /**
   * Run a statement for a tab and keep its result.
   *
   * @param {string} tabId
   * @param {object} connection
   * @param {string|null} database - Another database of a PostgreSQL server, or null.
   * @param {string} sql
   * @param {{ confirmWrite?: boolean, offset?: number }} [options] - `offset` is where the
   *   statement starts in the editor, to put the cursor on an error.
   */
  const execute = async (tabId, connection, database, sql, { confirmWrite = false, offset = null } = {}) => {
    const target =
      connection.type === 'postgres' ? `${connection.name} / ${database ?? connection.database}` : connection.name;
    const base = { sql, offset, connectionId: connection.id, database, connectionName: target };
    setRuns((prev) => ({ ...prev, [tabId]: { ...base, running: true, result: prev[tabId]?.result ?? null } }));
    let result;
    try {
      const payload = await fetchWithCsrf(`/api/sql/connections/${connection.id}/query`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sql,
          limit,
          confirmWrite,
          password: passwordsRef.current[connection.id],
          ...(database ? { database } : {}),
        }),
        onCsrfRefresh,
      });
      result = payload.result;
    } catch (runError) {
      result = { status: 'error', error: runError.message };
    }
    setRuns((prev) => ({ ...prev, [tabId]: { ...base, running: false, result, at: Date.now() } }));

    // Put the cursor where PostgreSQL found the error.
    const view = viewRef.current;
    if (result.status === 'error' && result.position && offset !== null && view && tabId === activeId) {
      const at = Math.min(offset + result.position - 1, view.state.doc.length);
      view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
      view.focus();
    }
    // A finished write may have changed tables, so the tree is read again.
    if (result.status === 'ok' && confirmWrite) loadSchema(connection, database);
  };

  /**
   * Change one cell of a tab's result in the database, and in the result
   * once the database took it.
   *
   * @param {string} tabId
   * @param {number} row
   * @param {number} column
   * @param {string} value
   * @returns {Promise<string|null>} What went wrong, or null.
   */
  const editCell = async (tabId, row, column, value) => {
    const tabRun = runs[tabId];
    const connection = tabRun ? byId.get(tabRun.connectionId) : null;
    if (!connection || !tabRun.result?.editable) return 'Run the query again.';
    let answer;
    try {
      const payload = await fetchWithCsrf(`/api/sql/connections/${connection.id}/cell`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...cellEditRequest(tabRun.result, row, column, value),
          password: passwordsRef.current[connection.id],
          ...(tabRun.database ? { database: tabRun.database } : {}),
        }),
        onCsrfRefresh,
      });
      answer = payload.result;
    } catch (editError) {
      return editError.message;
    }
    if (answer.status === 'password') return 'The connection needs its password. Run the query again to enter it.';
    if (answer.status !== 'ok') return [answer.error, answer.detail].filter(Boolean).join(' ');
    setRuns((prev) => {
      const current = prev[tabId];
      // A newer run replaced the result meanwhile.
      if (current?.at !== tabRun.at || !current.result) return prev;
      return { ...prev, [tabId]: { ...current, result: withCell(current.result, row, column, answer.value) } };
    });
    return null;
  };

  /** Run the selection, or the statement at the cursor, of the open tab. */
  const runActive = () => {
    const view = viewRef.current;
    if (!activeTab || !activeConnection || !view) return;
    const doc = view.state.doc.toString();
    const selection = view.state.selection.main;
    let text;
    let offset;
    if (!selection.empty) {
      text = doc.slice(selection.from, selection.to);
      offset = selection.from;
    } else {
      const statement = statementAt(doc, selection.head);
      if (!statement) return;
      text = statement.text;
      offset = statement.start;
    }
    const sql = cleanStatement(text);
    if (!sql) return;
    execute(activeTab.id, activeConnection, activeDatabase, sql, {
      offset: offset + (text.length - text.trimStart().length),
    });
  };

  /**
   * Show the first rows of a table, in its own tab.
   *
   * @param {object} connection
   * @param {string|null} database - Another database of a PostgreSQL server, or null.
   * @param {string|null} schema
   * @param {string} table
   */
  const openTable = (connection, database, schema, table) => {
    const sql = tableQuery(schema, table);
    const existing = tabs.find(
      (t) => t.name === table && t.connectionId === connection.id && otherDatabase(connection, t.database) === database,
    );
    let tabId;
    if (existing) {
      tabId = existing.id;
      setTabState((state) => ({
        tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, sql, database } : t)),
        activeId: tabId,
      }));
    } else {
      tabId = addTab({ name: table, connectionId: connection.id, database, sql });
    }
    execute(tabId, connection, database, cleanStatement(sql), { offset: 0 });
  };

  /**
   * Remember a password typed for a connection and load again every
   * database of it that waited for one.
   *
   * @param {object} connection
   * @param {string} password
   * @param {string|null} [database] - The database it was typed for.
   */
  const supplyPassword = (connection, password, database = null) => {
    passwordsRef.current[connection.id] = password;
    const waiting = Object.values(schemas).filter(
      (state) => state.connectionId === connection.id && state.status === 'password' && state.database !== database,
    );
    loadSchema(connection, database);
    for (const state of waiting) loadSchema(connection, state.database);
  };

  const onSaved = async (saved) => {
    setModal(null);
    delete passwordsRef.current[saved.id];
    await loadConnections();
    // Host or database may have changed: every schema of it is read again.
    setSchemas((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([, state]) => state.connectionId !== saved.id)),
    );
    setExpanded((prev) => new Set(prev).add(`c:${saved.id}`));
    if (activeTab && !activeTab.connectionId) updateTab(activeTab.id, { connectionId: saved.id });
  };

  const onDeleted = async (id) => {
    setModal(null);
    delete passwordsRef.current[id];
    await loadConnections();
  };

  /** Drag the divider between editor and result. */
  const startResize = (event) => {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = editorHeight;
    const move = (e) =>
      setEditorHeight(Math.min(EDITOR_HEIGHT.max, Math.max(EDITOR_HEIGHT.min, startHeight + e.clientY - startY)));
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  };

  const run = activeTab ? runs[activeTab.id] : undefined;
  const schemaState = activeSchemaKey ? schemas[activeSchemaKey] : undefined;
  const completion = useMemo(() => completionSchema(schemaState?.data ?? null), [schemaState]);
  // The databases to pick from: those on the server, and at least the tab's own.
  const databaseChoices = useMemo(() => {
    if (activeConnection?.type !== 'postgres') return [];
    const listed = schemas[activeConnection.id]?.data?.databases ?? [];
    const current = activeDatabase ?? activeConnection.database;
    return listed.includes(current) ? listed : [current, ...listed];
  }, [activeConnection, activeDatabase, schemas]);

  return (
    <div className="sql-explorer fade-in">
      <ConnectionTree
        connections={connections}
        loaded={loaded}
        schemas={schemas}
        expanded={expanded}
        activeConnectionId={activeConnection?.id ?? null}
        filter={filter}
        onFilter={setFilter}
        onToggle={toggle}
        onToggleConnection={toggleConnection}
        onToggleDatabase={toggleDatabase}
        onOpenTable={openTable}
        onEdit={(connection) => setModal({ connection })}
        onNew={() => setModal({ connection: null })}
        onPassword={supplyPassword}
        onReload={loadSchema}
      />

      <section className="sql-workspace" aria-label="Queries">
        <div className="sql-tabs" role="tablist" aria-label="Query tabs">
          {tabs.map((tab) => {
            const connection = byId.get(tab.connectionId);
            const selected = tab.id === activeTab?.id;
            // A PostgreSQL tab names its database, a SQLite tab its connection.
            const target =
              connection?.type === 'postgres'
                ? (otherDatabase(connection, tab.database) ?? connection.database)
                : connection?.name;
            return (
              <div key={tab.id} className="sql-tab" data-selected={selected}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="sql-tab-button"
                  onClick={() => setTabState((state) => ({ ...state, activeId: tab.id }))}
                >
                  <span className="sql-tab-title">{tabTitle(tab.sql, tab.name)}</span>
                  {connection && (
                    <span
                      className="sql-tab-conn"
                      title={connection.type === 'postgres' ? `${connection.name} / ${target}` : connection.name}
                    >
                      {target}
                    </span>
                  )}
                  {runs[tab.id]?.running && <span className="sql-tab-running" title="Running" />}
                </button>
                <button
                  type="button"
                  className="sql-tab-close"
                  aria-label={`Close ${tabTitle(tab.sql, tab.name)}`}
                  onClick={() => closeTab(tab.id)}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="sql-tab-add"
            aria-label="New query tab"
            title="New query tab"
            onClick={() => addTab()}
          >
            <Plus size={13} />
          </button>
        </div>

        {pageError && (
          <div className="action-result sql-page-error" data-ok="false">
            <span>{pageError}</span>
            <button type="button" className="btn btn--sm btn--quiet" onClick={() => setPageError('')}>
              Dismiss
            </button>
          </div>
        )}

        {activeTab && (
          <>
            <div className="sql-toolbar">
              <label className="sql-toolbar-label">
                Run on
                <select
                  className="select sql-toolbar-select"
                  value={activeTab.connectionId ?? ''}
                  disabled={connections.length === 0}
                  onChange={(e) => updateTab(activeTab.id, { connectionId: e.target.value, database: null })}
                >
                  {connections.length === 0 && <option value="">No connection yet</option>}
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
              {activeConnection?.type === 'postgres' && (
                <label className="sql-toolbar-label">
                  Database
                  <select
                    className="select sql-toolbar-select sql-toolbar-select--db"
                    value={activeDatabase ?? activeConnection.database}
                    onChange={(e) =>
                      updateTab(activeTab.id, { database: otherDatabase(activeConnection, e.target.value) })
                    }
                  >
                    {databaseChoices.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {activeConnection && !activeConnection.readOnly && (
                <span className="tag tag--warning" title="INSERT, UPDATE and DELETE run after a confirmation">
                  Writes allowed
                </span>
              )}
              <span className="sql-spacer" />
              <label className="sql-toolbar-label">
                Limit
                <select
                  className="select sql-toolbar-select sql-toolbar-select--small"
                  value={limit}
                  onChange={(e) => setLimit(Number(e.target.value))}
                >
                  {ROW_LIMITS.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                disabled={!activeConnection || run?.running}
                title="Run the selection, or the statement at the cursor (Cmd/Ctrl + Enter)"
                onClick={runActive}
              >
                <Play size={11} weight="fill" />
                Run
                <span className="sql-kbd">⌘↵</span>
              </button>
            </div>

            <div className="sql-editor-wrap" style={{ height: editorHeight }}>
              <SqlEditor
                key={activeTab.id}
                value={activeTab.sql}
                onChange={(sql) => updateTab(activeTab.id, { sql })}
                onRun={runActive}
                onCursor={(line, column) => setCursor({ line, column })}
                dialect={activeConnection?.type ?? null}
                schema={completion}
                viewRef={viewRef}
              />
            </div>
            <div
              className="sql-divider"
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize the editor"
              onPointerDown={startResize}
            />

            <ResultPanel
              run={run}
              readOnly={run ? (byId.get(run.connectionId)?.readOnly ?? true) : true}
              onEditCell={(row, column, value) => editCell(activeTab.id, row, column, value)}
              onConfirmWrite={() => {
                const connection = byId.get(run.connectionId);
                if (connection) {
                  execute(activeTab.id, connection, run.database ?? null, run.sql, {
                    confirmWrite: true,
                    offset: run.offset,
                  });
                }
              }}
              onDismiss={() =>
                setRuns((prev) => ({ ...prev, [activeTab.id]: { ...prev[activeTab.id], result: null } }))
              }
              onPassword={(password) => {
                const connection = byId.get(run.connectionId);
                passwordsRef.current[run.connectionId] = password;
                if (connection) {
                  execute(activeTab.id, connection, run.database ?? null, run.sql, { offset: run.offset });
                  // The tree waited for the same password.
                  for (const state of Object.values(schemas)) {
                    if (state.connectionId === connection.id && state.status === 'password') {
                      loadSchema(connection, state.database);
                    }
                  }
                }
              }}
            />

            <div className="sql-status">
              {activeConnection ? (
                <>
                  <span className="sql-status-conn" data-state={schemaState?.status ?? 'none'}>
                    <span className="sql-status-dot" />
                    {schemaState?.status === 'ok'
                      ? 'Connected'
                      : schemaState?.status === 'error'
                        ? 'Not connected'
                        : schemaState?.status === 'password'
                          ? 'Needs a password'
                          : 'Connecting'}
                  </span>
                  {schemaState?.data?.version && <span>{schemaState.data.version}</span>}
                  <span className="num sql-status-target">
                    {activeConnection.type === 'sqlite'
                      ? activeConnection.path
                      : `${activeConnection.user}@${activeConnection.host}:${activeConnection.port}/${activeDatabase ?? activeConnection.database}`}
                  </span>
                </>
              ) : (
                <span>No connection</span>
              )}
              <span className="sql-spacer" />
              <span className="num">
                Ln {cursor.line}, Col {cursor.column}
              </span>
            </div>
          </>
        )}
      </section>

      {modal && (
        <ConnectionModal
          connection={modal.connection}
          onClose={() => setModal(null)}
          onSaved={onSaved}
          onDeleted={onDeleted}
          onCsrfRefresh={onCsrfRefresh}
        />
      )}
    </div>
  );
}
