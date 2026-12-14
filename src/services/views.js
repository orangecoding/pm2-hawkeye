/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Selection keys of pages that are not a process or a deployment, such as
 * the SQL Explorer. The prefix keeps them apart from pm_ids, process names
 * and `deployment:<id>` keys.
 */

const VIEW_KEY_PREFIX = 'view:';

/** Selection key of the SQL Explorer. */
export const SQL_EXPLORER_KEY = `${VIEW_KEY_PREFIX}sql`;

/**
 * Whether a selection key names a page rather than a process or deployment.
 *
 * @param {unknown} key
 * @returns {boolean}
 */
export function isViewKey(key) {
  return typeof key === 'string' && key.startsWith(VIEW_KEY_PREFIX);
}
