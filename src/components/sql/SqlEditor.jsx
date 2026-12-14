/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useEffect, useRef } from 'react';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from '@codemirror/view';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { PostgreSQL, SQLite, StandardSQL, sql } from '@codemirror/lang-sql';
import { HighlightStyle, bracketMatching, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import { tags } from '@lezer/highlight';

/** Syntax colours from the design tokens: keywords, strings, numbers, comments. */
const HIGHLIGHT = HighlightStyle.define([
  { tag: tags.keyword, color: 'var(--info)' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--success)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--warning)' },
  { tag: [tags.comment, tags.lineComment, tags.blockComment], color: 'var(--muted)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.operator, tags.punctuation], color: 'var(--text-dim)' },
]);

/** The editor in the app's tokens, so it reads as part of the page. */
const THEME = EditorView.theme(
  {
    '&': { height: '100%', backgroundColor: 'var(--bg-0)', color: 'var(--text)', fontSize: '0.8125rem' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.25rem' },
    '.cm-content': { caretColor: 'var(--accent)', padding: 'var(--s-3) 0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
    '.cm-gutters': { backgroundColor: 'var(--bg-0)', color: 'var(--muted)', border: 'none' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 var(--s-3) 0 var(--s-2)', minWidth: '2.25rem' },
    '.cm-activeLine': { backgroundColor: 'var(--bg-1)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text-dim)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
      backgroundColor: 'var(--accent-line)',
    },
    '.cm-matchingBracket': { backgroundColor: 'var(--bg-3)', outline: 'none' },
    '.cm-placeholder': { color: 'var(--muted)' },
    '.cm-tooltip': {
      backgroundColor: 'var(--bg-2)',
      border: '1px solid var(--border-strong)',
      borderRadius: 'var(--r-1)',
      boxShadow: 'var(--shadow-tooltip)',
    },
    '.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)', fontSize: '0.75rem' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: 'var(--accent-soft)',
      color: 'var(--text)',
    },
  },
  { dark: true },
);

/**
 * The language extension for a connection type and its schema.
 *
 * @param {'postgres'|'sqlite'|null} dialect
 * @param {Record<string, Record<string, string[]>>} schema
 */
function language(dialect, schema) {
  const chosen = { postgres: PostgreSQL, sqlite: SQLite }[dialect] ?? StandardSQL;
  return sql({
    dialect: chosen,
    schema,
    defaultSchema: dialect === 'sqlite' ? 'main' : 'public',
    upperCaseKeywords: true,
  });
}

/**
 * SQL editor of one query tab (CodeMirror 6): highlighting, completion of
 * tables and columns from the connection's schema, and Cmd/Ctrl+Enter to run.
 *
 * Mount it with the tab id as `key`, so every tab has its own undo history.
 *
 * @param {{
 *   value: string,
 *   onChange: (value: string) => void,
 *   onRun: () => void,
 *   onCursor?: (line: number, column: number) => void,
 *   dialect: 'postgres'|'sqlite'|null,
 *   schema: Record<string, Record<string, string[]>>,
 *   viewRef: React.MutableRefObject<EditorView|null>,
 * }} props - `viewRef` receives the CodeMirror view, so the page can read
 *   the selection and move the cursor to an error.
 */
export default function SqlEditor({ value, onChange, onRun, onCursor, dialect, schema, viewRef }) {
  const hostRef = useRef(null);
  const languageRef = useRef(new Compartment());
  const handlersRef = useRef({ onChange, onRun, onCursor });
  handlersRef.current = { onChange, onRun, onCursor };

  useEffect(() => {
    // CodeMirror adds its styles at runtime. In the document it would write a
    // <style> element, which the CSP (style-src 'self') blocks; in a shadow
    // root it uses a constructed stylesheet, which the CSP allows. Custom
    // properties inherit into the shadow tree, so THEME still reads the tokens.
    const host = hostRef.current;
    const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const view = new EditorView({
      parent: root,
      root,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(),
          highlightActiveLineGutter(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          autocompletion(),
          highlightActiveLine(),
          placeholder('Write SQL here. Cmd/Ctrl + Enter runs the statement at the cursor, or the selection.'),
          Prec.highest(
            keymap.of([
              {
                key: 'Mod-Enter',
                run: () => {
                  handlersRef.current.onRun();
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
          languageRef.current.of(language(dialect, schema)),
          syntaxHighlighting(HIGHLIGHT),
          THEME,
          EditorView.contentAttributes.of({ 'aria-label': 'SQL editor' }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) handlersRef.current.onChange(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) {
              const head = update.state.selection.main.head;
              const line = update.state.doc.lineAt(head);
              handlersRef.current.onCursor?.(line.number, head - line.from + 1);
            }
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
    // The view is created once per mount; later props reach it through the
    // effects below and handlersRef.
  }, []);

  // Text set from outside (a table opened into this tab) replaces the document.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current !== value) view.dispatch({ changes: { from: 0, to: current.length, insert: value } });
  }, [value, viewRef]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: languageRef.current.reconfigure(language(dialect, schema)) });
  }, [dialect, schema, viewRef]);

  return <div ref={hostRef} className="sql-editor" />;
}
