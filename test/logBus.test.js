/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { strict as assert } from 'node:assert';
import { createBoundedQueue } from '../lib/service/logBus.js';
import logger from '../lib/service/logger.js';

describe('createBoundedQueue', () => {
  let warnings;
  let originalWarn;

  beforeEach(() => {
    warnings = [];
    originalWarn = logger.warn;
    logger.warn = (message) => warnings.push(message);
  });

  afterEach(() => {
    logger.warn = originalWarn;
  });

  it('runs jobs in call order', async () => {
    const queue = createBoundedQueue({ limit: 10 });
    const done = [];
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    queue(async () => {
      await gate;
      done.push('first');
    });
    queue(async () => {
      done.push('second');
    });
    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(done, ['first', 'second']);
  });

  it('drops the packet beyond 1000 pending ones and warns once', async () => {
    let clock = 0;
    const queue = createBoundedQueue({ now: () => clock });
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    let ran = 0;
    for (let i = 0; i < 1000; i++) {
      assert.equal(
        queue(async () => {
          await gate;
          ran += 1;
        }),
        true,
      );
    }
    assert.equal(
      queue(async () => {}),
      false,
    );
    clock += 1000;
    assert.equal(
      queue(async () => {}),
      false,
    );
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[LOG_BUS\].*dropped 1 /);

    clock += 60_000;
    assert.equal(
      queue(async () => {}),
      false,
    );
    assert.equal(warnings.length, 2);
    assert.match(warnings[1], /dropped 2 /);

    release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(ran, 1000);
    assert.equal(
      queue(async () => {}),
      true,
    );
  });
});
