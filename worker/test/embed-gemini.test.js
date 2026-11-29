// ---------------------------------------------------------------------------
// worker/test/embed-gemini.test.js — unit tests for worker/src/embed/gemini.js
// Covers:
//   - empty text array short-circuit
//   - missing GEMINI_API_KEYS/GEMINI_API_KEY validation guard
//   - successful batch embedding request shape, headers, and response parsing
//   - single-key error handling on API failure response
//   - multi-key rotation: 429 cooldown + fallback to next key
//   - multi-key rotation: bad key (401/403) + fallback to next key
//   - multi-key rotation: all keys exhausted throws
//   - dead key (401/403) is skipped by later batches (no wasted request)
//   - 5xx / network error / timeout: bounded retry with backoff, no key burned
//   - per-day quota 429 cools the key until the quota reset
//   - optional per-key pacing (GEMINI_EMBED_RPM) waits instead of sending
// ---------------------------------------------------------------------------

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  embedTexts,
  secondsUntilQuotaReset,
  __resetRotationStateForTests,
  __setSleepForTests,
} from '../src/embed/gemini.js';

describe('embedTexts', () => {
  const ORIGINAL_KEY = process.env.GEMINI_API_KEY;
  const ORIGINAL_KEYS = process.env.GEMINI_API_KEYS;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    delete process.env.GEMINI_API_KEYS;
    // cooldownUntil/keyRotationCounter are module-scoped by design (see
    // gemini.js's file header) so they persist across embedTexts() calls
    // within this worker's one long-lived process -- reset between test
    // cases so one test's rotation/cooldown state can't leak into another.
    __resetRotationStateForTests();
    // Never really sleep in tests; the stub doesn't advance the clock, so
    // cooldowns stay active unless a test's stub clears them.
    __setSleepForTests(async () => {});
  });

  afterEach(() => {
    __setSleepForTests();
    if (ORIGINAL_KEY === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = ORIGINAL_KEY;
    if (ORIGINAL_KEYS === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = ORIGINAL_KEYS;
    globalThis.fetch = originalFetch;
  });

  test('the all-keys-failed error lists every key state first, without key values', async () => {
    process.env.GEMINI_API_KEYS = 'secret-a,secret-b,secret-c';
    const responses = {
      'secret-a': { status: 401, body: 'bad key' },
      'secret-b': { status: 429, body: 'Quota exceeded: requests per day' },
      'secret-c': { status: 429, body: 'Please retry in 600s' },
    };
    globalThis.fetch = async (_url, options) => {
      const { status, body } = responses[options.headers['x-goog-api-key']];
      return { ok: false, status, text: async () => body };
    };

    const expected = /^Gemini keys unusable: #0 rejected \(401\), #1 daily quota \(429, \d+s left\), #2 rate limited \(429, \d+s left\)\. /;
    // First call hits the API; the second is served from recorded state.
    for (let call = 0; call < 2; call++) {
      await assert.rejects(embedTexts(['hello']), (err) => {
        assert.match(err.message, expected);
        assert.equal(err.status, 429);
        assert.doesNotMatch(err.message, /secret-/);
        return true;
      });
    }
  });

  test('returns empty array immediately for empty input without calling fetch', async () => {
    let fetchCalled = false;
    globalThis.fetch = async () => {
      fetchCalled = true;
      return { ok: true, json: async () => ({}) };
    };

    const result = await embedTexts([]);
    assert.deepEqual(result, []);
    assert.equal(fetchCalled, false);
  });

  test('throws an error when neither GEMINI_API_KEYS nor GEMINI_API_KEY is set', async () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEYS;
    await assert.rejects(
      async () => await embedTexts(['hello']),
      /GEMINI_API_KEYS \(or GEMINI_API_KEY\) is not set/
    );
  });

  test('successfully sends batch embedding request and parses returned values', async () => {
    const mockEmbeddingsResponse = {
      embeddings: [
        { values: [0.1, 0.2] },
        { values: [0.3, 0.4] },
      ],
    };

    let capturedUrl;
    let capturedOptions;
    globalThis.fetch = async (url, options) => {
      capturedUrl = url;
      capturedOptions = options;
      return {
        ok: true,
        status: 200,
        json: async () => mockEmbeddingsResponse,
      };
    };

    const results = await embedTexts(['text one', 'text two']);

    assert.deepEqual(results, [
      [0.1, 0.2],
      [0.3, 0.4],
    ]);

    assert.match(capturedUrl, /batchEmbedContents/);
    assert.equal(capturedOptions.method, 'POST');
    assert.equal(capturedOptions.headers['x-goog-api-key'], 'test-gemini-key');
    assert.equal(capturedOptions.headers['Content-Type'], 'application/json');

    const body = JSON.parse(capturedOptions.body);
    assert.equal(body.requests.length, 2);
    assert.equal(body.requests[0].model, 'models/gemini-embedding-2');
    assert.equal(body.requests[0].content.parts[0].text, 'title: none | text: text one');
    assert.equal(body.requests[0].outputDimensionality, 1536);
  });

  test("kind 'query' uses the query task prefix", async () => {
    let capturedBody;
    globalThis.fetch = async (_url, options) => {
      capturedBody = JSON.parse(options.body);
      return { ok: true, json: async () => ({ embeddings: [{ values: [0.1] }] }) };
    };

    await embedTexts(['find parser'], { kind: 'query' });
    assert.equal(capturedBody.requests[0].content.parts[0].text, 'task: code retrieval | query: find parser');
  });

  test('throws an error when fetch response is not ok (single key, non-rotation-shaped)', async () => {
    globalThis.fetch = async () => ({
      ok: false,
      status: 400,
      text: async () => 'Invalid argument',
    });

    await assert.rejects(
      async () => await embedTexts(['test']),
      /Gemini embeddings request failed \(400\): Invalid argument/
    );
  });

  test('rotates to the next key on a 429 and records a cooldown', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    const calls = [];
    globalThis.fetch = async (url, options) => {
      const usedKey = options.headers['x-goog-api-key'];
      calls.push(usedKey);
      if (usedKey === 'key-a') {
        return {
          ok: false,
          status: 429,
          text: async () => 'RESOURCE_EXHAUSTED: please retry in 12.5s.',
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ embeddings: [{ values: [1, 1] }] }),
      };
    };

    const results = await embedTexts(['only text']);

    assert.deepEqual(results, [[1, 1]]);
    assert.deepEqual(calls, ['key-a', 'key-b']);
  });

  test('a bad key (401/403) is marked dead: later calls skip it without a request', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    const calls = [];
    globalThis.fetch = async (url, options) => {
      const usedKey = options.headers['x-goog-api-key'];
      calls.push(usedKey);
      if (usedKey === 'key-a') {
        return { ok: false, status: 403, text: async () => 'PERMISSION_DENIED' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ embeddings: [{ values: [2, 2] }] }),
      };
    };

    const results = await embedTexts(['only text']);
    assert.deepEqual(results, [[2, 2]]);
    assert.deepEqual(calls, ['key-a', 'key-b']);

    // Later calls (whichever key the rotation starts on) must never send to
    // the dead key-a again.
    calls.length = 0;
    await embedTexts(['t1']);
    await embedTexts(['t2']);
    await embedTexts(['t3']);
    assert.equal(calls.length, 3);
    assert.ok(calls.every((k) => k === 'key-b'), `dead key was retried: ${calls}`);
  });

  test('throws a 401 without any request once every key is dead', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 401, text: async () => 'API key not valid' };
    };

    await assert.rejects(async () => await embedTexts(['x']), (err) => err.status === 401);
    assert.equal(fetchCalls, 2); // each key tried once, then both are dead

    fetchCalls = 0;
    await assert.rejects(async () => await embedTexts(['x']), (err) => err.status === 401);
    assert.equal(fetchCalls, 0);
  });

  test('throws once all keys are exhausted by 429s', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    globalThis.fetch = async () => ({
      ok: false,
      status: 429,
      text: async () => 'RESOURCE_EXHAUSTED: please retry in 5s.',
    });

    await assert.rejects(
      async () => await embedTexts(['test']),
      /429/
    );
  });

  test('when all keys are rate limited, waits out the cooldown and retries the batch', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    const sleeps = [];
    __setSleepForTests(async (ms) => {
      sleeps.push(ms);
      __resetRotationStateForTests(); // simulate the cooldown having elapsed
    });

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (sleeps.length === 0) {
        return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED: please retry in 5s.' };
      }
      return { ok: true, status: 200, json: async () => ({ embeddings: [{ values: [7, 7] }] }) };
    };

    const results = await embedTexts(['only text']);

    assert.deepEqual(results, [[7, 7]]);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 5000 && sleeps[0] <= 6000);
    assert.equal(fetchCalls, 3); // key-a 429, key-b 429, then success after the wait
  });

  test('does not wait when the soonest cooldown is longer than the wait cap', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    let slept = false;
    __setSleepForTests(async () => {
      slept = true;
    });
    globalThis.fetch = async () => ({
      ok: false,
      status: 429,
      text: async () => 'RESOURCE_EXHAUSTED: please retry in 3600s.',
    });

    await assert.rejects(async () => await embedTexts(['test']), /429/);
    assert.equal(slept, false);
  });

  test('a persistent 5xx is retried with backoff, then throws', async () => {
    process.env.GEMINI_API_KEYS = 'key-a,key-b';
    delete process.env.GEMINI_API_KEY;

    const sleeps = [];
    __setSleepForTests(async (ms) => {
      sleeps.push(ms);
    });
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 503, text: async () => 'Service Unavailable' };
    };

    await assert.rejects(
      async () => await embedTexts(['test']),
      /Gemini embeddings request failed \(503\)/
    );
    // 1 attempt + 3 retries; a 5xx must not burn both keys within one attempt.
    assert.equal(fetchCalls, 4);
    assert.equal(sleeps.length, 3);
    assert.ok(sleeps[0] >= 1000 && sleeps[0] < 1500);
    assert.ok(sleeps[1] >= 2000 && sleeps[1] < 2500);
    assert.ok(sleeps[2] >= 4000 && sleeps[2] < 4500);
  });

  test('a transient 503 followed by success returns the embeddings', async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (fetchCalls === 1) return { ok: false, status: 503, text: async () => 'busy' };
      return { ok: true, status: 200, json: async () => ({ embeddings: [{ values: [5, 5] }] }) };
    };

    assert.deepEqual(await embedTexts(['x']), [[5, 5]]);
    assert.equal(fetchCalls, 2);
  });

  test('a network error / timeout is retried, and every request carries an abort signal', async () => {
    const signals = [];
    let fetchCalls = 0;
    globalThis.fetch = async (_url, options) => {
      signals.push(options.signal);
      fetchCalls++;
      if (fetchCalls === 1) {
        const e = new Error('The operation was aborted due to timeout');
        e.name = 'TimeoutError';
        throw e;
      }
      return { ok: true, status: 200, json: async () => ({ embeddings: [{ values: [6, 6] }] }) };
    };

    assert.deepEqual(await embedTexts(['x']), [[6, 6]]);
    assert.equal(fetchCalls, 2);
    assert.ok(signals.every((sig) => sig instanceof globalThis.AbortSignal));
  });

  test('a persistent timeout throws a descriptive error after the retries', async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      const e = new Error('aborted');
      e.name = 'TimeoutError';
      throw e;
    };

    await assert.rejects(async () => await embedTexts(['x']), /timeout after \d+ms/);
    assert.equal(fetchCalls, 4);
  });

  // Shape of a real free-tier embedding 429 (google.rpc.QuotaFailure listing
  // PerMinute AND PerDay quota ids together), as reported on the Gemini forum.
  const REAL_DAILY_BODY = JSON.stringify({
    error: {
      code: 429,
      message:
        'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.\n* Quota exceeded for metric: generativelanguage.googleapis.com/embed_content_free_tier_requests, limit: 0',
      status: 'RESOURCE_EXHAUSTED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
          violations: [
            {
              quotaMetric: 'generativelanguage.googleapis.com/embed_content_free_tier_requests',
              quotaId: 'EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier',
            },
            {
              quotaMetric: 'generativelanguage.googleapis.com/embed_content_free_tier_requests',
              quotaId: 'EmbedContentRequestsPerDayPerProjectPerModel-FreeTier',
            },
          ],
        },
        { '@type': 'type.googleapis.com/google.rpc.Help', links: [{ description: 'Learn more about Gemini API quotas' }] },
      ],
    },
  });

  test('a per-day quota 429 cools the key until the quota reset (real body shape)', async () => {
    let fetchCalls = 0;
    let slept = false;
    __setSleepForTests(async () => {
      slept = true;
    });
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 429, text: async () => REAL_DAILY_BODY };
    };

    await assert.rejects(async () => await embedTexts(['x']), /429/);
    assert.equal(fetchCalls, 1);
    assert.equal(slept, false); // far beyond the wait cap: fail fast

    // The key is now cooling for hours, not the 60s default: no new request.
    await assert.rejects(async () => await embedTexts(['x']), (err) => err.status === 429);
    assert.equal(fetchCalls, 1);
  });

  test('a daily quota wins even when the body also carries a short retry hint', async () => {
    const body = REAL_DAILY_BODY.replace('limit: 0', 'limit: 50\\nPlease retry in 11.6s.');
    let fetchCalls = 0;
    let slept = false;
    __setSleepForTests(async () => {
      slept = true;
    });
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 429, text: async () => body };
    };
    await assert.rejects(async () => await embedTexts(['x']), /429/);
    assert.equal(slept, false); // not treated as an 11s wait
    await assert.rejects(async () => await embedTexts(['x']), (err) => err.status === 429);
    assert.equal(fetchCalls, 1);
  });

  test('a per-minute-only 429 is NOT treated as a daily quota', async () => {
    const minuteBody = JSON.stringify({
      error: {
        code: 429,
        message: 'You exceeded your current quota. Please retry in 9s.',
        status: 'RESOURCE_EXHAUSTED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{ quotaId: 'EmbedContentRequestsPerMinutePerProjectPerModel-FreeTier' }],
          },
        ],
      },
    });
    const sleeps = [];
    __setSleepForTests(async (ms) => {
      sleeps.push(ms);
      __resetRotationStateForTests();
    });
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (fetchCalls === 1) return { ok: false, status: 429, text: async () => minuteBody };
      return { ok: true, status: 200, json: async () => ({ embeddings: [{ values: [4, 4] }] }) };
    };
    assert.deepEqual(await embedTexts(['x']), [[4, 4]]);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 9000 && sleeps[0] <= 10000);
  });

  test('a Vertex-style 429 without quota ids falls back to the default cooldown', async () => {
    const vertexBody = JSON.stringify({
      error: {
        code: 429,
        message: 'Quota exceeded for aiplatform.googleapis.com/global_embed_content_requests_per_minute_per_base_model',
        status: 'RESOURCE_EXHAUSTED',
      },
    });
    const sleeps = [];
    __setSleepForTests(async (ms) => {
      sleeps.push(ms);
      __resetRotationStateForTests();
    });
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (fetchCalls === 1) return { ok: false, status: 429, text: async () => vertexBody };
      return { ok: true, status: 200, json: async () => ({ embeddings: [{ values: [3, 3] }] }) };
    };
    assert.deepEqual(await embedTexts(['x']), [[3, 3]]);
    // default 60s cooldown is under the 90s wait cap, so it waits once
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 59000 && sleeps[0] <= 61000);
  });

  test('a non-JSON 429 body mentioning a per-day quota is still detected', async () => {
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return { ok: false, status: 429, text: async () => 'RESOURCE_EXHAUSTED: EmbedContentRequestsPerDayPerProjectPerModel exceeded' };
    };
    await assert.rejects(async () => await embedTexts(['x']), /429/);
    await assert.rejects(async () => await embedTexts(['x']), (err) => err.status === 429);
    assert.equal(fetchCalls, 1);
  });

  test('a per-minute 429 with a RetryInfo retryDelay uses that delay', async () => {
    const sleeps = [];
    __setSleepForTests(async (ms) => {
      sleeps.push(ms);
      __resetRotationStateForTests();
    });
    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return {
          ok: false,
          status: 429,
          text: async () =>
            JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ retryDelay: '7s' }] } }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ embeddings: [{ values: [8, 8] }] }) };
    };

    assert.deepEqual(await embedTexts(['x']), [[8, 8]]);
    assert.equal(sleeps.length, 1);
    assert.ok(sleeps[0] >= 7000 && sleeps[0] <= 8000);
  });

  test('secondsUntilQuotaReset counts down to midnight Pacific (+60s margin)', () => {
    // 2026-11-29T07:59:00Z is 23:59:00 PST on 11-28 -> 60s to midnight + 60s margin.
    assert.equal(secondsUntilQuotaReset(new Date('2026-11-29T07:59:00Z')), 120);
    // 08:00:00Z is exactly midnight PST -> a full day + margin.
    assert.equal(secondsUntilQuotaReset(new Date('2026-11-29T08:00:00Z')), 86400 + 60);
  });

  describe('pacing (GEMINI_EMBED_RPM)', () => {
    const ORIGINAL_RPM = process.env.GEMINI_EMBED_RPM;
    afterEach(() => {
      if (ORIGINAL_RPM === undefined) delete process.env.GEMINI_EMBED_RPM;
      else process.env.GEMINI_EMBED_RPM = ORIGINAL_RPM;
    });

    const okResponse = (n) => ({
      ok: true,
      status: 200,
      json: async () => ({ embeddings: Array.from({ length: n }, () => ({ values: [1] })) }),
    });

    test('without limits set, never waits', async () => {
      delete process.env.GEMINI_EMBED_RPM;
      let slept = false;
      __setSleepForTests(async () => {
        slept = true;
      });
      globalThis.fetch = async (_u, o) => okResponse(JSON.parse(o.body).requests.length);
      await embedTexts(Array.from({ length: 250 }, (_, i) => `t${i}`));
      assert.equal(slept, false);
    });

    test('waits for the window to free up before a batch that would exceed the RPM', async () => {
      process.env.GEMINI_EMBED_RPM = '120';
      const sleeps = [];
      __setSleepForTests(async (ms) => {
        sleeps.push(ms);
        __resetRotationStateForTests(); // simulate the window having elapsed
      });
      globalThis.fetch = async (_u, o) => okResponse(JSON.parse(o.body).requests.length);

      // batches of 100 + 50: 150 > 120 within a minute -> one pacing wait.
      const out = await embedTexts(Array.from({ length: 150 }, (_, i) => `t${i}`));
      assert.equal(out.length, 150);
      assert.equal(sleeps.length, 1);
      assert.ok(sleeps[0] > 0 && sleeps[0] <= 60000 + 250);
    });

    test('an oversized batch still goes through on an idle key', async () => {
      process.env.GEMINI_EMBED_RPM = '10';
      let slept = false;
      __setSleepForTests(async () => {
        slept = true;
      });
      globalThis.fetch = async (_u, o) => okResponse(JSON.parse(o.body).requests.length);
      const out = await embedTexts(Array.from({ length: 50 }, (_, i) => `t${i}`));
      assert.equal(out.length, 50);
      assert.equal(slept, false);
    });
  });
});
