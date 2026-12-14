/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Preferences kept in this browser only (localStorage), such as whether the
 * sidebar is collapsed. Every access tolerates a browser that blocks
 * storage: reads fall back to the default, writes are dropped.
 */

/** Keys of the stored preferences, in one place so none collide. */
export const PREFERENCE_KEYS = Object.freeze({
  sidebarCollapsed: 'hawkeye.sidebarCollapsed',
  sqlTabs: 'hawkeye.sql.tabs',
});

/**
 * Read a JSON preference.
 *
 * @template T
 * @param {string} key
 * @param {T} fallback - Returned when nothing is stored or it cannot be read.
 * @param {Storage} [storage]
 * @returns {T}
 */
export function readPreference(key, fallback, storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Store a JSON preference.
 *
 * @param {string} key
 * @param {unknown} value
 * @param {Storage} [storage]
 */
export function writePreference(key, value, storage = globalThis.localStorage) {
  try {
    storage?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage blocked or full: the preference only lasts for this page.
  }
}
