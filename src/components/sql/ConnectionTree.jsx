/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React from 'react';
import {
  ArrowClockwise,
  CaretDown,
  CaretRight,
  Columns,
  Database,
  File,
  Function as FunctionIcon,
  MagnifyingGlass,
  PencilSimple,
  Plus,
  Table,
} from '../Icon.jsx';
import { schemaKey } from '../../services/sql.js';
import PasswordPrompt from './PasswordPrompt.jsx';

/**
 * Indentation of a tree row.
 *
 * @param {number} depth
 * @returns {React.CSSProperties}
 */
const indent = (depth) => ({ '--depth': depth });

/**
 * Where a connection points, for the second line of its row.
 *
 * @param {object} connection
 * @returns {string}
 */
function connectionTarget(connection) {
  if (connection.type === 'sqlite') {
    const parts = String(connection.path ?? '').split('/');
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : connection.path;
  }
  return `${connection.host}:${connection.port}`;
}

/**
 * A caret that folds a branch of the tree.
 *
 * @param {{ open: boolean }} props
 */
function Caret({ open }) {
  return open ? (
    <CaretDown size={10} weight="bold" className="sql-tree-caret" />
  ) : (
    <CaretRight size={10} weight="bold" className="sql-tree-caret" />
  );
}

/**
 * Tables, views and functions of one schema.
 *
 * @param {{
 *   connection: object,
 *   database: string|null,
 *   schema: { name: string, tables: object[], views: object[], functions: string[] },
 *   base: string,
 *   depth: number,
 *   expanded: Set<string>,
 *   query: string,
 *   onToggle: (key: string) => void,
 *   onOpenTable: (connection: object, database: string|null, schema: string|null, table: string) => void,
 * }} props - `database` is null for the connection's own database; `base`
 *   is the key prefix of this schema's nodes.
 */
function SchemaGroups({ connection, database, schema, base, depth, expanded, query, onToggle, onOpenTable }) {
  const matches = (name) => !query || name.toLowerCase().includes(query);
  const schemaName = connection.type === 'sqlite' ? null : schema.name;
  const groups = [
    { id: 'tables', label: 'Tables', items: schema.tables.filter((t) => matches(t.name)), icon: Table },
    { id: 'views', label: 'Views', items: schema.views.filter((v) => matches(v.name)), icon: Table },
  ];
  const functions = schema.functions.filter(matches);

  return (
    <>
      {groups.map((group) => {
        if (query && group.items.length === 0) return null;
        if (!query && group.id === 'views' && group.items.length === 0) return null;
        const key = `${base}/${group.id}`;
        const open = Boolean(query) || expanded.has(key);
        return (
          <li key={group.id}>
            <button
              type="button"
              className="sql-tree-row"
              style={indent(depth)}
              aria-expanded={open}
              onClick={() => onToggle(key)}
            >
              <Caret open={open} />
              {group.label}
              <span className="sql-tree-count num">{group.items.length}</span>
            </button>
            {open && (
              <ul className="sql-tree-list">
                {group.items.map((relation) => {
                  const relationKey = `${key}/${relation.name}`;
                  const showColumns = expanded.has(relationKey);
                  const Icon = group.icon;
                  return (
                    <li key={relation.name}>
                      <div className="sql-tree-relation" style={indent(depth + 1)}>
                        <button
                          type="button"
                          className="sql-tree-fold"
                          aria-expanded={showColumns}
                          aria-label={`Columns of ${relation.name}`}
                          onClick={() => onToggle(relationKey)}
                        >
                          <Caret open={showColumns} />
                        </button>
                        <button
                          type="button"
                          className="sql-tree-open"
                          title={`Open the first 100 rows of ${relation.name}`}
                          onClick={() => onOpenTable(connection, database, schemaName, relation.name)}
                        >
                          <Icon size={12} />
                          <span className="sql-tree-name">{relation.name}</span>
                        </button>
                      </div>
                      {showColumns && (
                        <ul className="sql-tree-list">
                          {relation.columns.map((column) => (
                            <li key={column.name} className="sql-tree-column" style={indent(depth + 3)}>
                              <Columns size={11} />
                              <span className="sql-tree-name">{column.name}</span>
                              {column.type && <span className="sql-tree-type">{column.type}</span>}
                            </li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
      {functions.length > 0 && (
        <li>
          <button
            type="button"
            className="sql-tree-row"
            style={indent(depth)}
            aria-expanded={Boolean(query) || expanded.has(`${base}/functions`)}
            onClick={() => onToggle(`${base}/functions`)}
          >
            <Caret open={Boolean(query) || expanded.has(`${base}/functions`)} />
            Functions
            <span className="sql-tree-count num">{functions.length}</span>
          </button>
          {(Boolean(query) || expanded.has(`${base}/functions`)) && (
            <ul className="sql-tree-list">
              {functions.map((name) => (
                <li key={name} className="sql-tree-column" style={indent(depth + 1)}>
                  <FunctionIcon size={11} />
                  <span className="sql-tree-name">{name}</span>
                </li>
              ))}
            </ul>
          )}
        </li>
      )}
    </>
  );
}

/**
 * Whether a loaded database has a table or view whose name holds the filter.
 *
 * @param {{ schemas: { tables: object[], views: object[] }[] }} data
 * @param {string} query
 * @returns {boolean}
 */
function hasMatch(data, query) {
  return data.schemas.some((s) => [...s.tables, ...s.views].some((r) => r.name.toLowerCase().includes(query)));
}

/**
 * Why a schema is not shown yet: it is loading, needs a password, or failed.
 *
 * @param {{ connection: object, database: string|null, state: object|undefined,
 *   onPassword: Function, onReload: Function }} props - `database` is null for the
 *   connection's own database.
 */
function StateNote({ connection, database, state, onPassword, onReload }) {
  if (state?.status === 'password') {
    return (
      <div className="sql-tree-note">
        <PasswordPrompt
          label={`Password for ${connection.name}`}
          error={state.error}
          onSubmit={(password) => onPassword(connection, password, database)}
        />
      </div>
    );
  }
  if (state?.status === 'error') {
    return (
      <div className="sql-tree-note sql-tree-error">
        <p>{state.error}</p>
        <button type="button" className="btn btn--sm btn--quiet" onClick={() => onReload(connection, database)}>
          <ArrowClockwise size={12} />
          Try again
        </button>
      </div>
    );
  }
  return <p className="sql-tree-note">Loading the schema…</p>;
}

/**
 * The schemas of one PostgreSQL database, each unfolding into its groups.
 *
 * @param {{ connection: object, database: string|null, data: object, base: string, depth: number,
 *   expanded: Set<string>, query: string, onToggle: Function, onOpenTable: Function }} props
 */
function SchemaList({ connection, database, data, base, depth, expanded, query, onToggle, onOpenTable }) {
  const shown = query
    ? data.schemas.filter((s) => [...s.tables, ...s.views].some((r) => r.name.toLowerCase().includes(query)))
    : data.schemas;
  if (shown.length === 0) {
    return (
      <li className="sql-tree-column" style={indent(depth)}>
        No schemas you may read.
      </li>
    );
  }
  return shown.map((schema) => {
    const key = `${base}/s:${schema.name}`;
    const open = Boolean(query) || expanded.has(key);
    return (
      <li key={schema.name}>
        <button
          type="button"
          className="sql-tree-row"
          style={indent(depth)}
          aria-expanded={open}
          onClick={() => onToggle(key)}
        >
          <Caret open={open} />
          {schema.name}
        </button>
        {open && (
          <ul className="sql-tree-list">
            <SchemaGroups
              connection={connection}
              database={database}
              schema={schema}
              base={key}
              depth={depth + 1}
              expanded={expanded}
              query={query}
              onToggle={onToggle}
              onOpenTable={onOpenTable}
            />
          </ul>
        )}
      </li>
    );
  });
}

/**
 * What an open connection shows. A SQLite file shows its tables directly. A
 * PostgreSQL connection lists every database on the server it may connect
 * to: its own one is loaded with the connection, any other when it is
 * opened, since PostgreSQL needs a connection per database.
 *
 * @param {{ connection: object, schemas: Record<string, object>, expanded: Set<string>, query: string,
 *   onToggle: Function, onToggleDatabase: Function, onOpenTable: Function, onPassword: Function,
 *   onReload: Function }} props
 */
function ConnectionContent({
  connection,
  schemas,
  expanded,
  query,
  onToggle,
  onToggleDatabase,
  onOpenTable,
  onPassword,
  onReload,
}) {
  const state = schemas[connection.id];
  if (state?.status !== 'ok') {
    return (
      <StateNote connection={connection} database={null} state={state} onPassword={onPassword} onReload={onReload} />
    );
  }

  const base = `c:${connection.id}`;
  if (connection.type === 'sqlite') {
    return (
      <ul className="sql-tree-list">
        <SchemaGroups
          connection={connection}
          database={null}
          schema={state.data.schemas[0]}
          base={`${base}/s:main`}
          depth={1}
          expanded={expanded}
          query={query}
          onToggle={onToggle}
          onOpenTable={onOpenTable}
        />
      </ul>
    );
  }

  const own = state.data.database;
  const names = state.data.databases?.length ? state.data.databases : [own];
  const databases = names.map((name) => {
    const other = name === own ? null : name;
    return { name, other, state: other ? schemas[schemaKey(connection.id, other)] : state };
  });
  // A filter searches the databases that are loaded; the others have no tables to match yet.
  const shown = query ? databases.filter((d) => d.state?.status === 'ok' && hasMatch(d.state.data, query)) : databases;

  return (
    <ul className="sql-tree-list">
      {shown.map((database) => {
        const key = `${base}/d:${database.name}`;
        const open = Boolean(query) || expanded.has(key);
        return (
          <li key={database.name}>
            <button
              type="button"
              className="sql-tree-row"
              style={indent(1)}
              aria-expanded={open}
              onClick={() => onToggleDatabase(connection, database.name)}
            >
              <Caret open={open} />
              <Database size={12} />
              <span className="sql-tree-name">{database.name}</span>
              {!database.other && (
                <span className="sql-tree-count" title="The database set in the connection">
                  default
                </span>
              )}
            </button>
            {open &&
              (database.state?.status === 'ok' ? (
                <ul className="sql-tree-list">
                  <SchemaList
                    connection={connection}
                    database={database.other}
                    data={database.state.data}
                    base={key}
                    depth={2}
                    expanded={expanded}
                    query={query}
                    onToggle={onToggle}
                    onOpenTable={onOpenTable}
                  />
                </ul>
              ) : (
                <StateNote
                  connection={connection}
                  database={database.other}
                  state={database.state}
                  onPassword={onPassword}
                  onReload={onReload}
                />
              ))}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Left column of the SQL Explorer: every connection, each unfolding into
 * its databases (PostgreSQL), schemas, tables, views and functions. A click
 * on a table opens its first rows in a query tab; the caret next to it lists
 * its columns.
 *
 * @param {{
 *   connections: object[],
 *   loaded: boolean,
 *   schemas: Record<string, { status: 'loading'|'ok'|'error'|'password', data?: object, error?: string }>,
 *   expanded: Set<string>,
 *   activeConnectionId: string|null,
 *   filter: string,
 *   onFilter: (value: string) => void,
 *   onToggle: (key: string) => void,
 *   onToggleConnection: (connection: object) => void,
 *   onToggleDatabase: (connection: object, database: string) => void,
 *   onOpenTable: (connection: object, database: string|null, schema: string|null, table: string) => void,
 *   onEdit: (connection: object) => void,
 *   onNew: () => void,
 *   onPassword: (connection: object, password: string, database: string|null) => void,
 *   onReload: (connection: object, database: string|null) => void,
 * }} props - `schemas` is keyed by schemaKey(); a `database` of null is the
 *   connection's own one.
 */
export default function ConnectionTree({
  connections,
  loaded,
  schemas,
  expanded,
  activeConnectionId,
  filter,
  onFilter,
  onToggle,
  onToggleConnection,
  onToggleDatabase,
  onOpenTable,
  onEdit,
  onNew,
  onPassword,
  onReload,
}) {
  const query = filter.trim().toLowerCase();
  return (
    <section className="sql-connections" aria-label="Connections">
      <div className="sql-connections-head">
        <p className="section-label">
          Connections <span className="num sql-connections-count">{connections.length}</span>
        </p>
        <button
          type="button"
          className="btn btn--icon btn--sm"
          aria-label="New connection"
          title="New connection"
          onClick={onNew}
        >
          <Plus size={14} />
        </button>
      </div>

      {connections.length > 0 && (
        <label className="sql-filter">
          <MagnifyingGlass className="sql-filter-icon" size={12} weight="bold" />
          <input
            className="input"
            type="text"
            value={filter}
            placeholder="Filter tables"
            aria-label="Filter tables"
            onChange={(e) => onFilter(e.target.value)}
          />
        </label>
      )}

      {loaded && connections.length === 0 && (
        <div className="sql-connections-empty">
          <p className="hint">No connections yet. Add a PostgreSQL server or a SQLite file.</p>
          <button type="button" className="btn btn--sm" onClick={onNew}>
            <Plus size={13} />
            Add a connection
          </button>
        </div>
      )}

      <ul className="sql-tree">
        {connections.map((connection) => {
          const open = expanded.has(`c:${connection.id}`);
          const state = schemas[connection.id];
          return (
            <li key={connection.id}>
              <div className="sql-tree-conn" data-active={connection.id === activeConnectionId}>
                <button
                  type="button"
                  className="sql-tree-conn-button"
                  aria-expanded={open}
                  onClick={() => onToggleConnection(connection)}
                >
                  <Caret open={open} />
                  {connection.type === 'postgres' ? (
                    <Database size={15} className="sql-tree-conn-icon" data-type="postgres" />
                  ) : (
                    <File size={15} className="sql-tree-conn-icon" />
                  )}
                  <span className="sql-tree-conn-text">
                    <span className="sql-tree-name">{connection.name}</span>
                    <span className="sql-tree-sub">{connectionTarget(connection)}</span>
                  </span>
                  {connection.readOnly && <span className="tag">Read only</span>}
                  {state?.status === 'ok' && <span className="sql-tree-dot" title="Connected" />}
                  {state?.status === 'error' && <span className="sql-tree-dot" data-error="true" title="Failed" />}
                </button>
                <button
                  type="button"
                  className="btn btn--icon btn--sm sql-tree-edit"
                  aria-label={`Edit ${connection.name}`}
                  title="Edit"
                  onClick={() => onEdit(connection)}
                >
                  <PencilSimple size={13} />
                </button>
              </div>
              {open && (
                <ConnectionContent
                  connection={connection}
                  schemas={schemas}
                  expanded={expanded}
                  query={query}
                  onToggle={onToggle}
                  onToggleDatabase={onToggleDatabase}
                  onOpenTable={onOpenTable}
                  onPassword={onPassword}
                  onReload={onReload}
                />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
