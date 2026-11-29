// Postgres aborts one side of a lock cycle with SQLSTATE 40P01. The aborted
// statement had no effect, so an idempotent statement can simply run again.
const DEADLOCK = '40P01';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isDeadlock(err) {
  return err?.code === DEADLOCK;
}

// Retries fn on deadlock only; any other error (and the last deadlock) rethrows.
// Backoff is jittered so the two colliding sessions don't retry in lockstep.
export async function withDeadlockRetry(fn, { attempts = 3, baseMs = 50, sleepFn = sleep } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isDeadlock(err) || attempt >= attempts) throw err;
      await sleepFn(baseMs * attempt + Math.floor(Math.random() * baseMs));
    }
  }
}
