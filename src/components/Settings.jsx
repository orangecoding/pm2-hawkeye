/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { fetchJson, fetchWithCsrf } from '../services/api.js';
import { useDialogFocus } from '../services/dialog.js';
import GeneralSettings from './settings/GeneralSettings.jsx';
import SignInSettings from './settings/SignInSettings.jsx';
import AlertingSettings from './settings/AlertingSettings.jsx';
import McpSettings from './settings/McpSettings.jsx';
import BackupSettings from './settings/BackupSettings.jsx';
import DatabaseSettings from './settings/DatabaseSettings.jsx';
import { migrationActive } from '../services/database.js';
import { X } from './Icon.jsx';

const PAGES = [
  { id: 'General', label: 'General', desc: 'Server, session, retention' },
  { id: 'SignIn', label: 'Sign-in', desc: 'Passkeys, password' },
  { id: 'Alerting', label: 'Alerting', desc: 'When and where to notify' },
  { id: 'MCP', label: 'MCP server', desc: 'Agent access, key, tools' },
  { id: 'Backup', label: 'Backup', desc: 'Backups, schedule, restore' },
  { id: 'Database', label: 'Database', desc: 'SQLite or PostgreSQL, migrate' },
];

/**
 * Settings overlay.
 *
 * Closes on Escape or its close button, never on a click next to it, so a
 * stray click does not throw away what was typed. Unsaved alerting changes are surfaced
 * in the dialog itself rather than through a native window.confirm(), which was
 * the only browser-chrome dialog left in the app and could not be styled or
 * dismissed consistently with everything else.
 *
 * A database migration goes on on the server when the dialog closes (its
 * Copy step says so), so closing is not held up; while one runs, Settings
 * opens on the Database page, where the assistant shows it.
 *
 * @param {{
 *   onClose: () => void,
 *   csrfToken: string | null,
 *   onCsrfRefresh: () => Promise<void>,
 *   initialPage?: 'General' | 'SignIn' | 'Alerting' | 'MCP' | 'Backup' | 'Database',
 *   startAssistant?: boolean,
 *   deployments: { pm2_name: string }[],
 *   restoreState: object | null,
 *   migrationState?: object | null,
 *   wsConnected?: boolean,
 * }} props - `startAssistant` opens the Database page with its migration
 *   assistant at the first step (the first-run card).
 *   `initialPage` is the page shown on open, e.g. Alerting when the Manage
 *   tab links to the alert rules. `deployments` and
 *   `restoreState` (the latest restore progress) feed the Backup page,
 *   `migrationState` (the latest `db_migration_progress`) and `wsConnected`
 *   the Database page.
 */
export default function Settings({
  onClose,
  csrfToken,
  onCsrfRefresh,
  initialPage = 'General',
  startAssistant = false,
  deployments,
  restoreState,
  migrationState = null,
  wsConnected = false,
}) {
  const [activePage, setActivePage] = useState(() => (migrationActive(migrationState) ? 'Database' : initialPage));
  /** Title the Database page sets while its assistant is open. */
  const [databaseTitle, setDatabaseTitle] = useState(null);
  const [alertingSettings, setAlertingSettings] = useState({});
  const [alertingSettingsLoaded, setAlertingSettingsLoaded] = useState(false);
  const [isDirty, setIsDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [saveSuccess, setSaveSuccess] = useState(false);
  /** True once the user has tried to close with unsaved alerting changes. */
  const [confirmingClose, setConfirmingClose] = useState(false);
  const modalRef = useRef(null);

  // Load alerting settings once on mount.
  useEffect(() => {
    fetchJson('/api/alerting/settings')
      .then((payload) => {
        setAlertingSettings(payload.settings ?? {});
        setAlertingSettingsLoaded(true);
      })
      .catch((loadError) => {
        setSaveError(`Failed to load alerting settings: ${loadError.message}`);
        setAlertingSettingsLoaded(true);
      });
  }, []);

  /**
   * Attempt to close. With unsaved alerting changes the first attempt arms an
   * in-dialog prompt instead of closing.
   */
  const handleClose = useCallback(() => {
    if (isDirty) {
      setConfirmingClose(true);
      return;
    }
    onClose();
  }, [isDirty, onClose]);

  useDialogFocus(modalRef, handleClose);

  /**
   * Handle alerting settings form changes.
   *
   * @param {Record<string, string>} updated
   */
  function handleAlertingChange(updated) {
    setAlertingSettings(updated);
    setIsDirty(true);
    setSaveSuccess(false);
  }

  /**
   * Save alerting settings to the backend.
   */
  async function handleAlertingSave() {
    if (!csrfToken) return;
    setSaving(true);
    setSaveError(null);
    setSaveSuccess(false);
    try {
      await fetchWithCsrf('/api/alerting/settings', {
        onCsrfRefresh,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: alertingSettings }),
      });
      setIsDirty(false);
      setSaveSuccess(true);
    } catch (err) {
      setSaveError(err.message ?? 'Save failed.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label="Settings">
      <div ref={modalRef} className="modal modal--settings" tabIndex={-1}>
        <nav className="settings-sidebar">
          <p className="section-label settings-sidebar-title">Settings</p>
          {PAGES.map((page) => (
            <button
              key={page.id}
              className={`settings-nav-item${activePage === page.id ? ' active' : ''}`}
              type="button"
              onClick={() => setActivePage(page.id)}
            >
              <span className="settings-nav-label">{page.label}</span>
              <span className="settings-nav-desc">{page.desc}</span>
            </button>
          ))}
        </nav>

        <div className="settings-main">
          <div className="modal-header">
            <span className="modal-title">
              {(activePage === 'Database' && databaseTitle) ||
                (PAGES.find((page) => page.id === activePage)?.label ?? activePage)}
            </span>
            {confirmingClose ? (
              <span className="confirm">
                <span className="confirm-label">Discard unsaved changes?</span>
                <span className="confirm-actions">
                  <button type="button" className="btn btn--sm btn--danger" onClick={onClose}>
                    Discard
                  </button>
                  <button type="button" className="btn btn--sm btn--quiet" onClick={() => setConfirmingClose(false)}>
                    Keep editing
                  </button>
                </span>
              </span>
            ) : (
              <button type="button" className="btn btn--icon" aria-label="Close settings" onClick={handleClose}>
                <X size={15} />
              </button>
            )}
          </div>

          <div className="settings-body">
            {saveSuccess && activePage === 'Alerting' && (
              <div className="settings-notice settings-notice--success">Alerting settings saved.</div>
            )}

            {activePage === 'General' && (
              <GeneralSettings csrfToken={csrfToken} onCsrfRefresh={onCsrfRefresh} onOpenPage={setActivePage} />
            )}

            {activePage === 'SignIn' && <SignInSettings csrfToken={csrfToken} onCsrfRefresh={onCsrfRefresh} />}

            {activePage === 'MCP' && <McpSettings csrfToken={csrfToken} onCsrfRefresh={onCsrfRefresh} />}

            {activePage === 'Backup' && (
              <BackupSettings
                csrfToken={csrfToken}
                onCsrfRefresh={onCsrfRefresh}
                deployments={deployments}
                restoreState={restoreState}
              />
            )}

            {activePage === 'Database' && (
              <DatabaseSettings
                csrfToken={csrfToken}
                onCsrfRefresh={onCsrfRefresh}
                migrationState={migrationState}
                wsConnected={wsConnected}
                onTitle={setDatabaseTitle}
                startAssistant={startAssistant}
              />
            )}

            {activePage === 'Alerting' && alertingSettingsLoaded && (
              <AlertingSettings
                settings={alertingSettings}
                onChange={handleAlertingChange}
                onSave={handleAlertingSave}
                saving={saving}
                saveError={saveError}
                csrfToken={csrfToken}
                onCsrfRefresh={onCsrfRefresh}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
