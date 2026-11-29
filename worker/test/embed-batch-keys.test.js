// ---------------------------------------------------------------------------
// worker/test/embed-batch-keys.test.js — key-level failure detection used by
// the scan to stop pass 2 early when every Gemini key is unusable.
// ---------------------------------------------------------------------------

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { embedFileChunks, findKeyLevelFailure, isKeyLevelError, planEarlyStop } from '../src/scan/embed_batch.js';

const statusErr = (status) => Object.assign(new Error(`failed (${status})`), { status });

describe('findKeyLevelFailure', () => {
  test('returns null when every file succeeded', () => {
    const results = new Map([['a.js', { embeddings: [[1]] }]]);
    assert.equal(findKeyLevelFailure(results), null);
  });

  test('returns null for content-level failures (e.g. 400 oversized chunk)', () => {
    const results = new Map([['a.js', { error: statusErr(400) }]]);
    assert.equal(findKeyLevelFailure(results), null);
  });

  test('returns the error for 401, 403 and 429 failures', () => {
    for (const status of [401, 403, 429]) {
      const err = statusErr(status);
      const results = new Map([
        ['ok.js', { embeddings: [[1]] }],
        ['bad.js', { error: err }],
      ]);
      assert.equal(findKeyLevelFailure(results), err);
      assert.equal(isKeyLevelError(err), true);
    }
  });

  test('embedFileChunks surfaces a key-level failure without per-file retries', async () => {
    let calls = 0;
    const embed = async () => {
      calls++;
      throw statusErr(429);
    };
    const results = await embedFileChunks(
      [
        { path: 'a.js', chunks: [{ content: 'x' }] },
        { path: 'b.js', chunks: [{ content: 'y' }] },
      ],
      embed
    );
    assert.equal(calls, 1);
    assert.ok(findKeyLevelFailure(results));
  });
});

describe('planEarlyStop', () => {
  const ok = new Map([['a.js', { embeddings: [[1]] }]]);
  const down = new Map([
    ['a.js', { embeddings: [[1]] }],
    ['b.js', { error: statusErr(429) }],
  ]);

  test('returns null (keep scanning) when no file hit a key-level failure', () => {
    assert.equal(planEarlyStop(ok, { windowStart: 0, windowSize: 16, total: 100 }), null);
    const contentOnly = new Map([['a.js', { error: statusErr(400) }]]);
    assert.equal(planEarlyStop(contentOnly, { windowStart: 0, windowSize: 16, total: 100 }), null);
  });

  test('stops and counts the files in later windows as not attempted', () => {
    const plan = planEarlyStop(down, { windowStart: 16, windowSize: 16, total: 100 });
    assert.equal(plan.notAttempted, 68); // 100 - (16 + 16)
    assert.match(plan.message, /429/);
    assert.match(plan.note, /^stopped early: Gemini keys unavailable/);
    assert.match(plan.note, /68 more file\(s\) not attempted, will retry next scan/);
  });

  test('on the last window nothing is left to defer', () => {
    const plan = planEarlyStop(down, { windowStart: 96, windowSize: 16, total: 100 });
    assert.equal(plan.notAttempted, 0);
  });
});
