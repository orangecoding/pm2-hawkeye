/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useId, useState } from 'react';

/**
 * Ask for the password of a connection that keeps none. The password stays
 * in this page until it is reloaded; the server keeps it only for a
 * connection set to remember it until Hawkeye restarts.
 *
 * @param {{ label: string, error?: string, submitLabel?: string, onSubmit: (password: string) => void }} props
 *   - `error` says why the last password failed.
 */
export default function PasswordPrompt({ label, error, submitLabel = 'Connect', onSubmit }) {
  const [password, setPassword] = useState('');
  const id = useId();
  return (
    <form
      className="sql-password"
      onSubmit={(e) => {
        e.preventDefault();
        if (password) onSubmit(password);
      }}
    >
      <label htmlFor={id} className="sql-password-label">
        {label}
      </label>
      <div className="sql-password-row">
        <input
          id={id}
          className="input"
          type="password"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button type="submit" className="btn btn--sm btn--primary" disabled={!password}>
          {submitLabel}
        </button>
      </div>
      {error && <p className="sql-password-error">{error}</p>}
    </form>
  );
}
