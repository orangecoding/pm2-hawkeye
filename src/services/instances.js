/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Helpers for apps that run several PM2 instances under one name (cluster
 * mode). The server sends one process list item per app, with its instances
 * listed under `instances`; see `summarizeApp` in lib/service/pm2Service.js.
 */

/**
 * Count the instances of an app by state. An orphan (no PM2 process left)
 * has none.
 *
 * @param {{ status?: string, instances?: { status: string }[] }} app - Process list item or details `process`.
 * @returns {{ total: number, online: number, errored: number }}
 */
export function countInstances(app) {
  const list = Array.isArray(app?.instances) ? app.instances : [{ status: app?.status }];
  const count = (status) => list.filter((instance) => String(instance.status ?? '').toLowerCase() === status).length;
  return { total: list.length, online: count('online'), errored: count('errored') };
}

/**
 * Short label of the instances of an app for the sidebar and the header:
 * `×3` while all of them run, `2/3` while only some do, null for an app with
 * one instance (nothing to tell).
 *
 * @param {{ total: number, online: number }} counts - See {@link countInstances}.
 * @returns {{ text: string, title: string, degraded: boolean } | null}
 */
export function instancesBadge({ total, online }) {
  if (total < 2) return null;
  if (online === total) return { text: `×${total}`, title: `${total} instances, all running`, degraded: false };
  if (online === 0) return { text: `×${total}`, title: `${total} instances, none running`, degraded: false };
  return { text: `${online}/${total}`, title: `${online} of ${total} instances running`, degraded: true };
}
