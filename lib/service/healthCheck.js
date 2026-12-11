/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Health check after a deploy or a rollback.
 *
 * For {@link HEALTH_WINDOW_MS} after the start every PM2 instance of the app
 * has to stay online without a restart. A crash right after the start shows
 * up as a restart, since PM2 brings the process straight back. When the
 * deployment has a health URL, it also has to answer with a 2xx status at
 * least once in that time.
 */

/** How long a freshly started app is watched. */
export const HEALTH_WINDOW_MS = 30_000;

/** Pause between two looks at the app. */
export const HEALTH_POLL_MS = 2_000;

/** Time a single request to the health URL may take. */
const HEALTH_REQUEST_TIMEOUT_MS = 5_000;

/** PM2 states of an instance that does not run and will not come up by itself. */
const DOWN_STATES = new Set(['errored', 'stopped', 'stopping']);

/**
 * Validate the health URL of a deployment.
 *
 * @param {unknown} value - The URL, or empty/null for none.
 * @returns {{ ok: true, url: string | null } | { ok: false, error: string }}
 */
export function normalizeHealthUrl(value) {
  if (value == null || value === '') return { ok: true, url: null };
  if (typeof value !== 'string') return { ok: false, error: 'Health URL must be a string.' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, url: null };
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Health URL is not a valid URL.' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || trimmed.length > 500) {
    return { ok: false, error: 'Health URL has to be an http or https address.' };
  }
  return { ok: true, url: trimmed };
}

/**
 * Restart count and pid of every PM2 instance of an app, taken right after
 * it was started, as the baseline of {@link checkHealth}.
 *
 * @param {object[]} processes - PM2 process list.
 * @param {string} name
 * @returns {Map<number, number>} pm_id → restart count.
 */
export function healthBaseline(processes, name) {
  return new Map(processes.filter((p) => p.name === name).map((p) => [p.pm_id, Number(p.pm2_env?.restart_time ?? 0)]));
}

/**
 * Short reason why a request to the health URL failed.
 *
 * @param {Error} err
 * @returns {string}
 */
function requestError(err) {
  if (err?.name === 'TimeoutError') return `no answer within ${HEALTH_REQUEST_TIMEOUT_MS / 1000} s`;
  return err?.cause?.code || err?.message || 'request failed';
}

/**
 * Watch a freshly started app.
 *
 * @param {{
 *   name: string,
 *   healthUrl?: string | null,
 *   baseline: Map<number, number>,
 *   loadProcessList: () => Promise<object[]>,
 *   fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   windowMs?: number,
 *   pollMs?: number,
 *   now?: () => number,
 * }} opts
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function checkHealth({
  name,
  healthUrl = null,
  baseline,
  loadProcessList,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  windowMs = HEALTH_WINDOW_MS,
  pollMs = HEALTH_POLL_MS,
  now = Date.now,
}) {
  const deadline = now() + windowMs;
  let answered = !healthUrl;
  let lastUrlError = 'no request was made';

  for (;;) {
    const instances = (await loadProcessList()).filter((p) => p.name === name);
    if (instances.length === 0) {
      return { ok: false, reason: `${name} is gone from PM2` };
    }
    for (const instance of instances) {
      const env = instance.pm2_env ?? {};
      if (DOWN_STATES.has(env.status)) {
        return { ok: false, reason: `${name} is ${env.status}` };
      }
      const before = baseline.get(instance.pm_id) ?? 0;
      const restarts = Number(env.restart_time ?? 0) - before;
      if (restarts > 0) {
        return { ok: false, reason: `${name} restarted ${restarts} time${restarts === 1 ? '' : 's'} after the start` };
      }
    }

    if (!answered) {
      try {
        const res = await fetchImpl(healthUrl, {
          redirect: 'manual',
          signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
        });
        await res.body?.cancel?.().catch(() => {});
        if (res.status >= 200 && res.status < 300) {
          answered = true;
        } else {
          lastUrlError = `answered ${res.status}`;
        }
      } catch (err) {
        lastUrlError = requestError(err);
      }
    }

    if (now() >= deadline) break;
    await sleep(Math.min(pollMs, Math.max(deadline - now(), 0)));
  }

  if (!answered) {
    return { ok: false, reason: `${healthUrl} did not answer with 2xx (${lastUrlError})` };
  }
  return { ok: true };
}
