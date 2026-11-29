// test/db-retry.test.js -- withDeadlockRetry from src/db/retry.js. No DB.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withDeadlockRetry, isDeadlock } from '../src/db/retry.js';

const deadlock = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });
const noSleep = async () => {};

describe('withDeadlockRetry', () => {
  test('returns the result without retrying on success', async () => {
    let calls = 0;
    const out = await withDeadlockRetry(async () => (calls++, 'ok'), { sleepFn: noSleep });
    assert.equal(out, 'ok');
    assert.equal(calls, 1);
  });

  test('retries a deadlock and then succeeds', async () => {
    let calls = 0;
    const out = await withDeadlockRetry(
      async () => {
        if (++calls < 3) throw deadlock();
        return 'ok';
      },
      { sleepFn: noSleep }
    );
    assert.equal(out, 'ok');
    assert.equal(calls, 3);
  });

  test('rethrows the deadlock once attempts are exhausted', async () => {
    let calls = 0;
    await assert.rejects(
      withDeadlockRetry(async () => { calls++; throw deadlock(); }, { attempts: 3, sleepFn: noSleep }),
      (e) => isDeadlock(e)
    );
    assert.equal(calls, 3);
  });

  test('does not retry other errors', async () => {
    let calls = 0;
    await assert.rejects(
      withDeadlockRetry(async () => { calls++; throw Object.assign(new Error('x'), { code: '23505' }); }, { sleepFn: noSleep }),
      /x/
    );
    assert.equal(calls, 1);
  });

  test('backs off between attempts', async () => {
    const waits = [];
    await assert.rejects(
      withDeadlockRetry(async () => { throw deadlock(); }, { attempts: 3, baseMs: 50, sleepFn: async (ms) => waits.push(ms) })
    );
    assert.equal(waits.length, 2);
    assert.ok(waits[0] >= 50 && waits[0] < 100);
    assert.ok(waits[1] >= 100 && waits[1] < 150);
  });
});
