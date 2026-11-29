// test/orphaned-jobs.test.js -- failOrphanedJobs from src/db/queries.js. No DB:
// the query function is injected.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { failOrphanedJobs } from '../src/db/queries.js';

describe('failOrphanedJobs', () => {
  test('passes the worker id and stale seconds, returns the failed job ids', async () => {
    const calls = [];
    const fakeQuery = async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ id: 106 }, { id: 107 }] };
    };

    const ids = await failOrphanedJobs({ workerId: 'w-1', staleSeconds: 300 }, fakeQuery);

    assert.deepEqual(ids, [106, 107]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].params, ['w-1', 300]);
  });

  test('only touches running jobs claimed by another worker with no recent progress', async () => {
    let sql = '';
    await failOrphanedJobs({ workerId: 'w-1', staleSeconds: 300 }, async (s) => {
      sql = s;
      return { rows: [] };
    });

    assert.match(sql, /status = 'running'/);
    assert.match(sql, /claimed_by IS DISTINCT FROM \$1/);
    assert.match(sql, /COALESCE\(progress_at, started_at\) < now\(\) - make_interval\(secs => \$2::int\)/);
    assert.match(sql, /SET status = 'failed'/);
    assert.match(sql, /RETURNING id/);
  });

  test('returns an empty list when nothing is orphaned', async () => {
    const ids = await failOrphanedJobs({ workerId: 'w-1', staleSeconds: 300 }, async () => ({ rows: [] }));
    assert.deepEqual(ids, []);
  });
});
