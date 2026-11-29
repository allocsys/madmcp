// ---------------------------------------------------------------------------
// worker/test/embed-batch-keys.test.js — key-level failure detection used by
// the scan to stop pass 2 early when every Gemini key is unusable.
// ---------------------------------------------------------------------------

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { embedFileChunks, findKeyLevelFailure, isKeyLevelError } from '../src/scan/embed_batch.js';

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
