/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * The status page shown until the database is ready.
 *
 * The HTTP server listens before the database opens. Until then every
 * request, pages, static files, the API and /mcp alike, gets 503 with one
 * sentence: whether Hawkeye waits for its database or cannot start. The page
 * needs no sign-in, so it shows nothing else: no host, no user, no error
 * text, no link, no script. The reasons are in the log.
 */

import { getStartupStatus } from '../service/databaseStartup.js';

/** The one sentence of the status page, by startup status. */
export const STATUS_SENTENCES = Object.freeze({
  waiting: 'Hawkeye is waiting for its database.',
  failed: 'Hawkeye cannot start, see its log.',
});

/**
 * The status page: the sentence and nothing else.
 *
 * @param {string} sentence
 * @returns {string}
 */
function statusPage(sentence) {
  return `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8"><title>${sentence}</title></head>\n<body>${sentence}</body>\n</html>\n`;
}

/**
 * Whether a path is answered with JSON rather than a page.
 *
 * @param {string} urlPath
 * @returns {boolean}
 */
function wantsJson(urlPath) {
  return urlPath === '/api' || urlPath.startsWith('/api/') || urlPath === '/mcp' || urlPath.startsWith('/mcp/');
}

/**
 * Express middleware in front of everything: passes requests on once the
 * startup is `ready`, answers 503 before that, `{ error: <sentence> }` for
 * /api/* and /mcp, the status page for any other path.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
export function statusGate(req, res, next) {
  const status = getStartupStatus();
  if (status === 'ready') return next();
  const sentence = STATUS_SENTENCES[status];
  res.status(503);
  res.setHeader('Cache-Control', 'no-store');
  if (status === 'waiting') res.setHeader('Retry-After', '10');
  if (wantsJson(req.path)) return res.json({ error: sentence });
  res.type('html').send(statusPage(sentence));
}
