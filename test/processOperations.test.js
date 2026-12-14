/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

import { expect } from 'chai';
import { planLifecycle } from '../lib/service/processOperations.js';

describe('Process operations (processOperations.js)', () => {
  describe('planLifecycle', () => {
    const instances = [
      { pm_id: 1, pm2_env: { status: 'online' } },
      { pm_id: 2, pm2_env: { status: 'errored' } },
      { pm_id: 3, pm2_env: { status: 'stopped' } },
    ];

    it('restarts and stops every instance of an app, in pm_id order', () => {
      expect(planLifecycle(instances, 'restart')).to.deep.equal([1, 2, 3]);
      expect(planLifecycle(instances, 'stop')).to.deep.equal([1, 2, 3]);
    });

    it('starts only the instances that do not run, since PM2 restarts one that does', () => {
      expect(planLifecycle(instances, 'start')).to.deep.equal([2, 3]);
    });
  });
});
