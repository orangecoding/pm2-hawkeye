/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Small controls the Settings pages share: a copy button and a toggle switch.
 */

import React, { useEffect, useState } from 'react';
import { copyText } from '../../services/clipboard.js';
import { Check, Copy } from '../Icon.jsx';

/** How long a copy button shows its result before it resets. */
const COPY_FEEDBACK_MS = 1600;

/**
 * Copy button with its own short-lived "Copied" state.
 *
 * @param {{ text: string, label: string, iconOnly?: boolean }} props - `label`
 *   is the accessible name; the icon-only variant shows no text.
 */
export function CopyButton({ text, label, iconOnly = false }) {
  const [result, setResult] = useState(null);

  useEffect(() => {
    if (!result) return undefined;
    const timer = setTimeout(() => setResult(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [result]);

  async function copy() {
    setResult((await copyText(text)) ? 'copied' : 'failed');
  }

  const icon = result === 'copied' ? <Check size={iconOnly ? 15 : 13} /> : <Copy size={iconOnly ? 15 : 13} />;
  const state = result ? ` copy-btn--${result}` : '';

  if (iconOnly) {
    return (
      <button
        type="button"
        className={`btn btn--icon copy-btn${state}`}
        aria-label={label}
        title={label}
        onClick={copy}
      >
        {icon}
      </button>
    );
  }
  return (
    <button
      type="button"
      className={`btn btn--sm copy-btn copy-btn--overlay${state}`}
      aria-label={label}
      onClick={copy}
    >
      {icon}
      {result === 'copied' ? 'Copied' : result === 'failed' ? 'Copy failed' : 'Copy'}
    </button>
  );
}

/**
 * Toggle switch in the app's `.toggle` markup.
 *
 * @param {{ checked: boolean, onChange: (checked: boolean) => void, label: string, text?: string, disabled?: boolean }} props
 *   `label` is the accessible name, `text` an optional visible state label.
 */
export function Toggle({ checked, onChange, label, text, disabled = false }) {
  return (
    <label className="toggle">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="toggle-track" />
      {text && <span className="toggle-label">{text}</span>}
    </label>
  );
}
