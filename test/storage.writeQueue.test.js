/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import { createWriteQueue } from '../lib/storage/writeQueue.js';

/**
 * Resolve after a delay.
 *
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('createWriteQueue', () => {
  it('runs the functions one after another, in call order', async () => {
    const queue = createWriteQueue();
    const done = [];
    await Promise.all([
      queue(async () => {
        await sleep(20);
        done.push('slow');
      }),
      queue(async () => {
        done.push('fast');
      }),
    ]);
    assert.deepEqual(done, ['slow', 'fast']);
  });

  it('hands the result to the caller', async () => {
    const queue = createWriteQueue();
    assert.equal(await queue(async () => 42), 42);
  });

  it('keeps going after a function failed, and rejects only that caller', async () => {
    const queue = createWriteQueue();
    const failed = queue(async () => {
      throw new Error('boom');
    });
    const next = queue(async () => 'ok');
    await assert.rejects(failed, /boom/);
    assert.equal(await next, 'ok');
  });
});
