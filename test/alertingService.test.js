/*
 * Copyright (c) 2026 by Christian Kellner.
 * Licensed under Apache-2.0 with Commons Clause and Attribution/Naming Clause
 */

/**
 * Unit tests for alertingService.js.
 *
 * Uses the optional `_reporters` injection parameter to avoid triggering
 * real HTTP requests and to control which reporters are enabled.
 */

import { strict as assert } from 'node:assert';
import {
  ALERTING_LOG_TAG,
  DEDUP_MAX_ALERTS,
  DEDUP_WINDOW_MS,
  alertFingerprint,
  evaluateAndDispatch,
  matchesIgnorePattern,
  applyIgnorePatternChange,
  normalizeIgnorePattern,
  resetAlertDedup,
} from '../lib/service/alertingService.js';
import { setSetting, setSettings } from '../lib/storage/alertingSettingsStorage.js';
import { addMonitored, setAlertIgnorePatterns, setAlertsEnabled } from '../lib/storage/monitoringStorage.js';
import { getDb } from '../lib/storage/db.js';

/** Remove all rows from alerting and monitoring tables between tests. */
async function cleanDb() {
  await getDb().run('DELETE FROM alerting_settings');
  await getDb().run('DELETE FROM log_entries');
  await getDb().run('DELETE FROM metrics_history');
  await getDb().run('DELETE FROM monitored_processes');
}

/**
 * Wait until a condition holds, polling every 5 ms for up to 2 s.
 *
 * @param {() => boolean} condition
 * @returns {Promise<void>}
 */
async function until(condition) {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Build a mock reporter that records calls.
 *
 * @param {object} [configOverride]
 * @returns {{ send: Function, config: object, calls: object[] }}
 */
function mockReporter(configOverride = {}) {
  const calls = [];
  return {
    name: 'mock',
    config: configOverride,
    send: async (_config, payload) => {
      calls.push(payload);
    },
    calls,
  };
}

describe('alertingService', () => {
  beforeEach(async () => {
    await cleanDb();
    resetAlertDedup();
    // Default: error threshold, every mode.
    await setSettings({
      'alert.mode': 'every',
      'alert.logLevelThreshold': '["error"]',
    });
    // Add a default monitored process.
    await addMonitored('test-app');
  });

  it('does not dispatch when no reporters are provided', async () => {
    await evaluateAndDispatch('test-app', 'error', 'boom', []);
    // No assertion needed - just must not throw.
  });

  it('does not dispatch when getAlertsEnabled is false', async () => {
    await setAlertsEnabled('test-app', false);
    const reporter = mockReporter();
    await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
    assert.strictEqual(reporter.calls.length, 0);
  });

  it('does not dispatch when log level is not in threshold', async () => {
    const reporter = mockReporter();
    await evaluateAndDispatch('test-app', 'info', 'informational message', [reporter]);
    assert.strictEqual(reporter.calls.length, 0);
  });

  it('dispatches when log level is in threshold', async () => {
    const reporter = mockReporter();
    await evaluateAndDispatch('test-app', 'error', 'something broke', [reporter]);
    assert.strictEqual(reporter.calls.length, 1);
    assert.strictEqual(reporter.calls[0].log_level, 'error');
    assert.strictEqual(reporter.calls[0].process_name, 'test-app');
    assert.strictEqual(reporter.calls[0].log, 'something broke');
  });

  it("never alerts on Hawkeye's own alerting lines, so a failing reporter cannot feed itself", async () => {
    await setSetting('alert.logLevelThreshold', '["error","warn"]');
    const reporter = mockReporter();
    const line = `2026-11-15T09:12:11: [2026-11-15 09:12:11] WARN: ${ALERTING_LOG_TAG} Reporter "alerta" failed for test-app: fetch failed`;

    await evaluateAndDispatch('test-app', 'warn', line, [reporter]);

    assert.strictEqual(reporter.calls.length, 0);
  });

  it('does not dispatch an entry that matches an ignore pattern of the process', async () => {
    await setAlertIgnorePatterns('test-app', ['%Registration%not yet started%']);
    const reporter = mockReporter();
    const entry = [
      '2026-12-07T05:59:37: [2026-12-07 05:59:37] ERROR: GraphQL request failed errors: [',
      '2026-12-07T05:59:37:       {',
      '2026-12-07T05:59:37:         "message": "This event can not yet be registered for. Registration has not yet started",',
    ].join('\n');

    await evaluateAndDispatch('test-app', 'error', entry, [reporter]);
    await evaluateAndDispatch('test-app', 'error', 'something else broke', [reporter]);

    assert.strictEqual(reporter.calls.length, 1);
    assert.strictEqual(reporter.calls[0].log, 'something else broke');
  });

  it('keeps the ignore patterns of one process away from another', async () => {
    await addMonitored('other-app');
    await setAlertIgnorePatterns('other-app', ['boom']);
    const reporter = mockReporter();

    await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);

    assert.strictEqual(reporter.calls.length, 1);
  });

  it('dispatches for both error and warn with multi-value threshold', async () => {
    await setSetting('alert.logLevelThreshold', '["error","warn"]');
    const reporter = mockReporter();

    await evaluateAndDispatch('test-app', 'error', 'error line', [reporter]);
    await evaluateAndDispatch('test-app', 'warn', 'warn line', [reporter]);

    assert.strictEqual(reporter.calls.length, 2);
    assert.strictEqual(reporter.calls[0].log_level, 'error');
    assert.strictEqual(reporter.calls[1].log_level, 'warn');
  });

  it('uses "info" as effective level when logLevel is null', async () => {
    await setSetting('alert.logLevelThreshold', '["info"]');
    const reporter = mockReporter();
    await evaluateAndDispatch('test-app', null, 'no level line', [reporter]);
    assert.strictEqual(reporter.calls.length, 1);
    assert.strictEqual(reporter.calls[0].log_level, 'info');
  });

  describe('throttle mode', () => {
    it('an ignored entry does not start the throttle window', async () => {
      await addMonitored('throttle-ignore-app');
      await setAlertIgnorePatterns('throttle-ignore-app', ['expected']);
      await setSettings({
        'alert.mode': 'throttle',
        'alert.throttleMinutes': '60',
        'alert.logLevelThreshold': '["error"]',
      });
      const reporter = mockReporter();

      await evaluateAndDispatch('throttle-ignore-app', 'error', 'expected failure', [reporter]);
      await evaluateAndDispatch('throttle-ignore-app', 'error', 'real failure', [reporter]);

      assert.strictEqual(reporter.calls.length, 1);
      assert.strictEqual(reporter.calls[0].log, 'real failure');
    });

    // Use a unique process name per throttle test to avoid shared throttle state.
    it('first call dispatches; second call within window is skipped', async () => {
      await addMonitored('throttle-app-1');
      await setSettings({
        'alert.mode': 'throttle',
        'alert.throttleMinutes': '60',
        'alert.logLevelThreshold': '["error"]',
      });
      const reporter = mockReporter();

      await evaluateAndDispatch('throttle-app-1', 'error', 'first', [reporter]);
      await evaluateAndDispatch('throttle-app-1', 'error', 'second', [reporter]);

      assert.strictEqual(reporter.calls.length, 1, 'only the first call should dispatch');
    });

    it('every mode dispatches on every qualifying call', async () => {
      await addMonitored('every-app-1');
      await setSettings({
        'alert.mode': 'every',
        'alert.logLevelThreshold': '["error"]',
      });
      const reporter = mockReporter();

      await evaluateAndDispatch('every-app-1', 'error', 'first', [reporter]);
      await evaluateAndDispatch('every-app-1', 'error', 'second', [reporter]);

      assert.strictEqual(reporter.calls.length, 2);
    });

    it('does not throttle a later alert when every reporter failed', async () => {
      await addMonitored('throttle-failure-app');
      await setSettings({
        'alert.mode': 'throttle',
        'alert.throttleMinutes': '60',
        'alert.logLevelThreshold': '["error"]',
      });
      let attempts = 0;
      const reporter = {
        name: 'failing',
        config: {},
        send: async () => {
          attempts += 1;
          throw new Error('network timeout');
        },
      };

      await evaluateAndDispatch('throttle-failure-app', 'error', 'first', [reporter]);
      await evaluateAndDispatch('throttle-failure-app', 'error', 'second', [reporter]);

      assert.strictEqual(attempts, 2);
    });

    it('serializes concurrent alerts so only one dispatches inside the throttle window', async () => {
      await addMonitored('throttle-concurrent-app');
      await setSettings({
        'alert.mode': 'throttle',
        'alert.throttleMinutes': '60',
        'alert.logLevelThreshold': '["error"]',
      });
      let releaseFirst;
      const firstPending = new Promise((resolve) => {
        releaseFirst = resolve;
      });
      let attempts = 0;
      const reporter = {
        name: 'slow',
        config: {},
        send: async () => {
          attempts += 1;
          await firstPending;
        },
      };

      const first = evaluateAndDispatch('throttle-concurrent-app', 'error', 'first', [reporter]);
      const second = evaluateAndDispatch('throttle-concurrent-app', 'error', 'second', [reporter]);
      // The settings are read from the database first, so wait for the send.
      await until(() => attempts > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(attempts, 1);

      releaseFirst();
      await Promise.all([first, second]);
      assert.equal(attempts, 1);
    });

    it('coalesces concurrent alerts into one attempt when the reporter fails', async () => {
      await addMonitored('throttle-concurrent-failure');
      await setSettings({
        'alert.mode': 'throttle',
        'alert.throttleMinutes': '60',
        'alert.logLevelThreshold': '["error"]',
      });
      let release;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      let attempts = 0;
      const reporter = {
        name: 'slow-failure',
        config: {},
        send: async () => {
          attempts += 1;
          await pending;
          throw new Error('network timeout');
        },
      };

      const alerts = Array.from({ length: 20 }, (_, index) =>
        evaluateAndDispatch('throttle-concurrent-failure', 'error', `event ${index}`, [reporter]),
      );
      // Let the first send start and the others reach the queue behind it.
      await until(() => attempts > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await Promise.all(alerts);

      assert.equal(attempts, 1);
    });
  });

  it('reporter promise rejection is caught and does not throw', async () => {
    const failingReporter = {
      name: 'failing',
      config: {},
      send: async () => {
        throw new Error('network timeout');
      },
    };
    // Must not throw.
    await evaluateAndDispatch('test-app', 'error', 'boom', [failingReporter]);
  });

  it('payload has expected fields', async () => {
    const reporter = mockReporter();
    const before = Date.now();
    await evaluateAndDispatch('test-app', 'error', 'test log text', [reporter]);
    const after = Date.now();

    const payload = reporter.calls[0];
    assert.strictEqual(payload.log_level, 'error');
    assert.strictEqual(payload.log, 'test log text');
    assert.strictEqual(payload.process_name, 'test-app');

    const payloadTime = new Date(payload.time).getTime();
    assert.ok(payloadTime >= before && payloadTime <= after, 'time should be close to now');
  });

  describe('repeated messages', () => {
    /** Two lines of one error, as they come in from a burst: other IP, other second. */
    const occurrence = (ip, second) =>
      `2026-12-11T17:00:0${second}: [error]: tracking: error receiving metrics {"ip":"${ip}"}\n` +
      `2026-12-11T17:00:0${second}:     err: AbortError: This operation was aborted`;

    it('sends the same message at most three times', async () => {
      const reporter = mockReporter();
      for (let i = 0; i < 5; i++) {
        await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
      }
      assert.strictEqual(reporter.calls.length, DEDUP_MAX_ALERTS);
    });

    it('counts entries that differ only in numbers and ids as the same message', async () => {
      const reporter = mockReporter();
      await evaluateAndDispatch('test-app', 'error', occurrence('94.31.67.184', 5), [reporter]);
      await evaluateAndDispatch('test-app', 'error', occurrence('104.131.121.89', 5), [reporter]);
      await evaluateAndDispatch('test-app', 'error', occurrence('51.68.123.10', 6), [reporter]);
      await evaluateAndDispatch('test-app', 'error', occurrence('81.88.147.66', 6), [reporter]);

      assert.strictEqual(reporter.calls.length, 3);
      assert.match(reporter.calls[2].log, /51\.68\.123\.10/, 'the alert carries the entry as it was logged');
    });

    it('keeps different messages and different processes apart', async () => {
      await addMonitored('other-app');
      const reporter = mockReporter();
      for (let i = 0; i < 4; i++) {
        await evaluateAndDispatch('test-app', 'error', 'storage failed', [reporter]);
      }
      await evaluateAndDispatch('test-app', 'error', 'tracking failed', [reporter]);
      await evaluateAndDispatch('other-app', 'error', 'storage failed', [reporter]);

      assert.strictEqual(reporter.calls.length, 5);
    });

    it('lets a burst of concurrent entries through only three times', async () => {
      const reporter = mockReporter();
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          evaluateAndDispatch('test-app', 'error', occurrence(`10.0.0.${i}`, 5), [reporter]),
        ),
      );
      assert.strictEqual(reporter.calls.length, 3);
    });

    it('sends the message again once the oldest alert left the window', async () => {
      const reporter = mockReporter();
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        for (let i = 0; i < 3; i++) {
          await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
          now += 60 * 1000;
        }
        await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
        assert.strictEqual(reporter.calls.length, 3, 'fourth one inside the window is dropped');

        // The first alert was sent 3 minutes ago and leaves the window 10 minutes after it was sent.
        now += DEDUP_WINDOW_MS - 3 * 60 * 1000 - 1;
        await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
        assert.strictEqual(reporter.calls.length, 3, 'one millisecond before the first alert leaves the window');

        now += 1;
        await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
        assert.strictEqual(reporter.calls.length, 4);
      } finally {
        Date.now = realNow;
      }
    });

    it('does not count an alert no reporter accepted', async () => {
      let attempts = 0;
      const reporter = {
        name: 'failing',
        config: {},
        send: async () => {
          attempts += 1;
          throw new Error('network timeout');
        },
      };
      for (let i = 0; i < 5; i++) {
        await evaluateAndDispatch('test-app', 'error', 'boom', [reporter]);
      }
      assert.strictEqual(attempts, 5);
    });

    it('does not count an entry the throttle held back', async () => {
      await addMonitored('throttle-dedup-app');
      await setSettings({
        'alert.mode': 'throttle',
        'alert.throttleMinutes': '1',
        'alert.logLevelThreshold': '["error"]',
      });
      const reporter = mockReporter();
      const realNow = Date.now;
      let now = realNow();
      Date.now = () => now;
      try {
        await evaluateAndDispatch('throttle-dedup-app', 'error', 'boom', [reporter]);
        // Held back by the one-minute throttle: these must not use up the three slots.
        for (let i = 0; i < 5; i++) {
          await evaluateAndDispatch('throttle-dedup-app', 'error', 'boom', [reporter]);
        }
        now += 61 * 1000;
        await evaluateAndDispatch('throttle-dedup-app', 'error', 'boom', [reporter]);
        now += 61 * 1000;
        await evaluateAndDispatch('throttle-dedup-app', 'error', 'boom', [reporter]);
        now += 61 * 1000;
        await evaluateAndDispatch('throttle-dedup-app', 'error', 'boom', [reporter]);

        assert.strictEqual(reporter.calls.length, 3);
      } finally {
        Date.now = realNow;
      }
    });
  });
});

describe('alertFingerprint', () => {
  it('replaces numbers, so timestamps, IPv4 addresses and ports compare equal', () => {
    assert.strictEqual(
      alertFingerprint('2026-12-11T17:00:05: connect to 10.0.0.1:5432 failed'),
      alertFingerprint('2026-12-12T09:13:59: connect to 192.168.178.20:6543 failed'),
    );
  });

  it('replaces hex ids, hashes and IPv6 groups', () => {
    assert.strictEqual(
      alertFingerprint('device 8b41b0d27d483db5 at 2a05:d014:1c06:5f09::1 rejected'),
      alertFingerprint('device 26bef806441e5325 at fe80:abc1:22ff:9e01::7 rejected'),
    );
  });

  it('keeps words, also those made of hex letters', () => {
    assert.notStrictEqual(alertFingerprint('cache miss on feed'), alertFingerprint('cache miss on face'));
    assert.strictEqual(alertFingerprint('a  decade\n\tadded'), 'a decade added');
  });
});

describe('matchesIgnorePattern', () => {
  it('matches a pattern anywhere in the entry, case ignored', () => {
    assert.strictEqual(matchesIgnorePattern('ERROR: Registration Has Not Yet Started', ['registration has']), true);
  });

  it('lets % stand for any text, across line breaks', () => {
    const entry = 'errors: [\n  {\n    "message": "Registration has not yet started"';
    assert.strictEqual(matchesIgnorePattern(entry, ['%errors%not yet started%']), true);
    assert.strictEqual(matchesIgnorePattern(entry, ['%Registration%not%started%']), true);
  });

  it('needs the parts in the order of the pattern', () => {
    assert.strictEqual(matchesIgnorePattern('Registration has not yet started', ['started%Registration']), false);
  });

  it('takes every other character literally', () => {
    assert.strictEqual(matchesIgnorePattern('call a.b(c) failed', ['a.b(c)']), true);
    assert.strictEqual(matchesIgnorePattern('call axb(c) failed', ['a.b(c)']), false);
    assert.strictEqual(matchesIgnorePattern('rate is 50_000', ['50_000']), true);
  });

  it('matches nothing without patterns', () => {
    assert.strictEqual(matchesIgnorePattern('anything', []), false);
  });

  it('takes \\% as a literal percent sign', () => {
    assert.strictEqual(matchesIgnorePattern('disk 5% used', ['disk 5\\% used']), true);
    assert.strictEqual(matchesIgnorePattern('disk 50% used', ['disk 5\\%']), false);
    assert.strictEqual(matchesIgnorePattern('disk 50% used', ['disk 5%']), true);
  });

  it('skips a stored pattern without literal text instead of matching everything', () => {
    assert.strictEqual(matchesIgnorePattern('anything', ['%']), false);
    assert.strictEqual(matchesIgnorePattern('anything', ['']), false);
    assert.strictEqual(matchesIgnorePattern('anything', [' % ']), false);
  });

  it('stays fast with many wildcards on a long entry that does not match', () => {
    const started = Date.now();
    assert.strictEqual(matchesIgnorePattern('a'.repeat(200_000), ['a%a%a%a%a%a%a%a%a%a%b']), false);
    assert.ok(Date.now() - started < 100);
  });
});

describe('normalizeIgnorePattern', () => {
  it('trims the pattern', () => {
    assert.deepStrictEqual(normalizeIgnorePattern(' %a% '), { pattern: '%a%' });
  });

  it('refuses anything but a non-empty string', () => {
    assert.ok('error' in normalizeIgnorePattern(42));
    assert.ok('error' in normalizeIgnorePattern('   '));
  });

  it('refuses a pattern that would ignore every message', () => {
    assert.ok('error' in normalizeIgnorePattern('%'));
    assert.ok('error' in normalizeIgnorePattern('% %'));
  });

  it('accepts an escaped percent sign as literal text', () => {
    assert.deepStrictEqual(normalizeIgnorePattern('\\%'), { pattern: '\\%' });
  });

  it('refuses a too long pattern', () => {
    assert.ok('error' in normalizeIgnorePattern('x'.repeat(501)));
  });
});

describe('applyIgnorePatternChange', () => {
  it('adds a pattern and removes one by its exact text', () => {
    assert.deepStrictEqual(applyIgnorePatternChange(['a'], { add: 'b' }), { patterns: ['a', 'b'] });
    assert.deepStrictEqual(applyIgnorePatternChange(['a', 'b'], { remove: 'a' }), { patterns: ['b'] });
  });

  it('keeps a pattern once in any case', () => {
    assert.deepStrictEqual(applyIgnorePatternChange(['Timeout'], { add: 'timeout' }), { patterns: ['Timeout'] });
  });

  it('refuses more than the allowed number of patterns', () => {
    const full = Array.from({ length: 50 }, (_, i) => `p${i}`);
    assert.ok('error' in applyIgnorePatternChange(full, { add: 'one more' }));
    assert.deepStrictEqual(applyIgnorePatternChange(full, { add: 'p0' }), { patterns: full });
  });
});
