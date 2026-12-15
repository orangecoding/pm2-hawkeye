/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Serial write queue.
 *
 * The log bus and the samplers write one row per event without waiting for
 * the previous write. On PostgreSQL, where every call may run on its own
 * connection, that would reorder rows (and with them the ids that order log
 * lines). A queue runs the writes of one table one after another, in call
 * order.
 */

/**
 * Create a queue that runs the functions handed to it one after another, in
 * the order they were queued. A function that rejects does not stop the ones
 * behind it; its rejection goes to its own caller only.
 *
 * @returns {<T>(fn: () => Promise<T>) => Promise<T>}
 */
export function createWriteQueue() {
  /** Resolves when everything queued so far is done, never rejects. */
  let tail = Promise.resolve();
  return (fn) => {
    const result = tail.then(fn);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
