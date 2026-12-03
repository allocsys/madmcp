// Embeds chunk text via the Gemini API (gemini-embedding-2), replacing
// the previous OpenAI text-embedding-3-small integration. Uses plain
// fetch (Node 20 ships a global fetch) rather than a new SDK dependency.
//
// outputDimensionality is pinned to 1536 via Gemini's Matryoshka
// Representation Learning support (the model's native output is 3072,
// truncatable to 768/1536/3072, or any value 128-3072) specifically to
// match the existing `chunks.embedding vector(1536)` column in
// db/schema.sql -- this avoids an otherwise-required migration + re-embed
// of anything already scanned. If that column's dimension ever changes,
// update OUTPUT_DIMENSIONALITY here to match.
//
// MULTI-KEY ROTATION: mirrors connectors/gemini/client.js's key-rotation
// cascade (and connectors/repomap/embed.js's simpler single-key-fallback
// sibling for the direct query-embed path) -- see getApiKeys() and
// embedBatchWithRotation() below. Deliberately NOT Redis-backed like
// connectors/shared/cooldown.js: this worker runs as one long-lived
// Render container (not a Vercel serverless function that loses state
// between invocations), so an in-process Map already gives cross-call
// memory for free within this process. Revisit if this worker is ever
// scaled to multiple replicas, since cooldown state wouldn't be shared
// across them.
//
// HARDENING: a 401/403 marks the key dead for DEAD_KEY_COOLDOWN_SECONDS (no
// wasted request per batch); every request has a timeout, and 5xx / network
// errors are retried with backoff; a per-day-quota 429 cools the key until
// the quota reset; optional per-key pacing (GEMINI_EMBED_RPM / GEMINI_EMBED_TPM)
// stays under the rate limit instead of only slowing down after a 429.

export const MODEL = 'gemini-embedding-2';
// gemini-embedding-2 has no task_type: the task goes in the text itself.
// Documents: "title: none | text: ..."; queries: "task: code retrieval | query: ...".
// MUST stay in lockstep with connectors/repomap/embed.js.
const QUERY_PREFIX = 'task: code retrieval | query: ';
const DOC_PREFIX = 'title: none | text: ';
function formatText(text, kind) {
  return (kind === 'query' ? QUERY_PREFIX : DOC_PREFIX) + text;
}
const OUTPUT_DIMENSIONALITY = 1536;
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
// Gemini's batchEmbedContents caps at 100 requests per call.
const BATCH_SIZE = 100;
// Used only when a 429's message doesn't contain a parseable "retry in Ns"
// hint -- Google's actual responses observed so far always include one,
// so this is a conservative fallback, not the common case. Mirrors
// connectors/shared/cooldown.js's DEFAULT_COOLDOWN_SECONDS.
const DEFAULT_COOLDOWN_SECONDS = 60;
// When EVERY key is rate limited, embedBatchWithWait sleeps until the
// soonest cooldown ends and retries, up to this many times. If the soonest
// cooldown is longer than MAX_COOLDOWN_WAIT_SECONDS (e.g. a daily quota), it
// gives up immediately: waiting that long inside a scan isn't useful, and the
// file is retried on the next scan anyway.
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_COOLDOWN_WAIT_SECONDS = 90;
const WAIT_PADDING_MS = 250;
// A 401/403 key is skipped for this long (revoked/invalid keys don't heal on
// their own, but a fixed env var is picked up after a restart anyway).
const DEAD_KEY_COOLDOWN_SECONDS = 3600;
// Per-request timeout; override with GEMINI_EMBED_TIMEOUT_MS.
const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
// 5xx / network / timeout errors: retry the batch this many times with
// exponential backoff (1s, 2s, 4s + jitter).
const MAX_TRANSIENT_RETRIES = 3;
const TRANSIENT_BACKOFF_BASE_MS = 1000;
// Proactive pacing window (RPM/TPM are per minute) and a guard against
// looping forever if the clock never advances.
const PACE_WINDOW_MS = 60000;
const MAX_PACE_WAITS = 20;
// Google resets daily quotas at midnight Pacific time.
const QUOTA_RESET_TIME_ZONE = 'America/Los_Angeles';
// Matches a per-day quota id, e.g. "EmbedContentRequestsPerDayPerProjectPerModel-FreeTier".
const DAILY_QUOTA_RE = /per[\s_-]?day/i;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let sleep = defaultSleep;

// Test-only: swap the sleep used between rate-limit retries (pass nothing to restore).
export function __setSleepForTests(fn) {
  sleep = fn || defaultSleep;
}

// Parses GEMINI_API_KEYS (comma-separated) if set, falling back to the
// legacy singular GEMINI_API_KEY -- same shape/precedence as config.js's
// own GEMINI_API_KEYS parsing, duplicated here rather than imported since
// this worker is a separate package (its own package.json/deploy) and
// doesn't import from the root app's connectors/ or config.js.
function getApiKeys() {
  const multi = process.env.GEMINI_API_KEYS;
  if (multi) {
    const keys = multi.split(',').map((k) => k.trim()).filter(Boolean);
    if (keys.length) return keys;
  }
  const single = process.env.GEMINI_API_KEY;
  if (single) return [single];
  throw new Error('GEMINI_API_KEYS (or GEMINI_API_KEY) is not set');
}

// Extracts a retry delay in whole seconds from a Gemini 429 body/message,
// e.g. "...Please retry in 52.395004654s." or RetryInfo's "retryDelay": "52s".
// Returns null if not found.
// Duplicated from connectors/shared/cooldown.js's parseRetryDelaySeconds
// (worker is a separate package and doesn't import root connectors/).
function parseRetryDelaySeconds(message) {
  const text = message || '';
  const match = /retry in ([\d.]+)\s*s/i.exec(text) || /"retryDelay"\s*:\s*"([\d.]+)s"/i.exec(text);
  return match ? Math.ceil(parseFloat(match[1])) : null;
}

// True when a 429 body says a per-day quota was hit. Real Gemini 429s carry a
// google.rpc.QuotaFailure whose violations list each exceeded quotaId (a
// free-tier embedding 429 can list PerMinute and PerDay ids together; any
// PerDay id means waiting for the reset is the only fix). Falls back to a
// text match when the body isn't JSON or has no violations.
function isDailyQuota(body) {
  try {
    const ids = (JSON.parse(body)?.error?.details || []).flatMap((d) => (d?.violations || []).map((v) => String(v?.quotaId || '')));
    if (ids.length) return ids.some((id) => DAILY_QUOTA_RE.test(id));
  } catch {
    // not JSON: fall through to the text match
  }
  return DAILY_QUOTA_RE.test(body || '');
}

// Seconds until the daily quota resets (midnight Pacific) plus a 60s margin.
export function secondsUntilQuotaReset(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: QUOTA_RESET_TIME_ZONE,
    hourCycle: 'h23',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(now);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const elapsed = get('hour') * 3600 + get('minute') * 60 + get('second');
  return 86400 - elapsed + 60;
}

// keyIndex -> epoch ms until which that key is considered cooling down (429).
// Module-scoped so it persists across embedTexts() calls within this
// process (see file header for why that's safe/useful here but wouldn't
// be on a serverless deploy).
const cooldownUntil = new Map();
// keyIndex -> epoch ms until which that key is skipped after a 401/403.
const deadUntil = new Map();
// keyIndex -> why it is unusable, for the all-keys-failed error message.
const cooldownDaily = new Map();
const deadStatus = new Map();
// keyIndex -> [{ t, requests, tokens }] sent within the pacing window.
const paceLog = new Map();
// Rotates which key each embedTexts() call starts its batch loop on, same
// load-spreading rationale as connectors/gemini/client.js's
// keyRotationCounter -- otherwise key 0 would absorb every single call's
// first attempt.
let keyRotationCounter = 0;

// Test-only: clears rotation/cooldown state between test cases so they
// don't leak into each other via this module's intentional cross-call
// state (see file header). Not used by any non-test code path.
export function __resetRotationStateForTests() {
  cooldownUntil.clear();
  deadUntil.clear();
  cooldownDaily.clear();
  deadStatus.clear();
  paceLog.clear();
  keyRotationCounter = 0;
}

function isCoolingDown(keyIndex) {
  const until = cooldownUntil.get(keyIndex);
  return until !== undefined && until > Date.now();
}

function isDead(keyIndex) {
  const until = deadUntil.get(keyIndex);
  return until !== undefined && until > Date.now();
}

function setCooldown(keyIndex, seconds, daily = false) {
  cooldownDaily.set(keyIndex, daily);
  const ttl = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_COOLDOWN_SECONDS;
  cooldownUntil.set(keyIndex, Date.now() + ttl * 1000);
}

function markDead(keyIndex, status) {
  deadStatus.set(keyIndex, status);
  deadUntil.set(keyIndex, Date.now() + DEAD_KEY_COOLDOWN_SECONDS * 1000);
  console.warn(`Gemini embeddings: key #${keyIndex} returned ${status}; skipping it for ${DEAD_KEY_COOLDOWN_SECONDS}s`);
}

// One short entry per configured key (index only, never the key itself), e.g.
// "#0 rejected (401), #1 daily quota (429, 36000s left)".
function describeKeys(apiKeys) {
  const secondsLeft = (until) => Math.ceil((until - Date.now()) / 1000);
  return apiKeys
    .map((_, i) => {
      if (isDead(i)) return `#${i} rejected (${deadStatus.get(i)})`;
      if (isCoolingDown(i)) {
        const kind = cooldownDaily.get(i) ? 'daily quota' : 'rate limited';
        return `#${i} ${kind} (429, ${secondsLeft(cooldownUntil.get(i))}s left)`;
      }
      return `#${i} paced`;
    })
    .join(', ');
}

function requestTimeoutMs() {
  const n = Number(process.env.GEMINI_EMBED_TIMEOUT_MS);
  return n > 0 ? n : DEFAULT_REQUEST_TIMEOUT_MS;
}

// --- Proactive pacing (opt-in): GEMINI_EMBED_RPM = texts per minute per key,
// GEMINI_EMBED_TPM = estimated tokens per minute per key. Unset = no pacing.
function paceLimits() {
  const rpm = Number(process.env.GEMINI_EMBED_RPM);
  const tpm = Number(process.env.GEMINI_EMBED_TPM);
  return { rpm: rpm > 0 ? rpm : Infinity, tpm: tpm > 0 ? tpm : Infinity };
}

function batchCost(batch) {
  // ~4 chars/token, plus the task prefix.
  return { requests: batch.length, tokens: batch.reduce((n, t) => n + Math.ceil((t.length + 30) / 4), 0) };
}

// ms until this key can take `cost` without exceeding RPM/TPM (0 = now).
function paceWaitMs(keyIndex, cost) {
  const { rpm, tpm } = paceLimits();
  if (rpm === Infinity && tpm === Infinity) return 0;
  const now = Date.now();
  const log = (paceLog.get(keyIndex) || []).filter((e) => e.t > now - PACE_WINDOW_MS);
  paceLog.set(keyIndex, log);
  if (!log.length) return 0; // an oversized single batch still goes through on an idle key
  let requests = log.reduce((n, e) => n + e.requests, 0);
  let tokens = log.reduce((n, e) => n + e.tokens, 0);
  const fits = () => requests + cost.requests <= rpm && tokens + cost.tokens <= tpm;
  if (fits()) return 0;
  for (const e of log) {
    requests -= e.requests;
    tokens -= e.tokens;
    if (fits()) return Math.max(1, e.t + PACE_WINDOW_MS - now);
  }
  return Math.max(1, log[log.length - 1].t + PACE_WINDOW_MS - now);
}

function recordPace(keyIndex, cost) {
  const log = paceLog.get(keyIndex) || [];
  log.push({ t: Date.now(), ...cost });
  paceLog.set(keyIndex, log);
}

// One HTTP call. Network errors and timeouts become errors flagged
// `transient` so the caller can retry them.
async function postBatch(batch, apiKey, kind) {
  try {
    return await fetch(`${API_BASE}/models/${MODEL}:batchEmbedContents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        requests: batch.map((text) => ({
          model: `models/${MODEL}`,
          content: { parts: [{ text: formatText(text, kind) }] },
          outputDimensionality: OUTPUT_DIMENSIONALITY,
        })),
      }),
      signal: globalThis.AbortSignal.timeout(requestTimeoutMs()),
    });
  } catch (cause) {
    const timedOut = cause?.name === 'TimeoutError' || cause?.name === 'AbortError';
    const err = new Error(
      `Gemini embeddings request failed (${timedOut ? `timeout after ${requestTimeoutMs()}ms` : 'network error'}): ${cause?.message || cause}`
    );
    err.transient = true;
    throw err;
  }
}

function isTransient(err) {
  return err.transient === true || err.status === 408 || (err.status >= 500 && err.status < 600);
}

// Embeds one batch (<=BATCH_SIZE texts), rotating through all configured
// keys. A 429 on a key records a cooldown (until the quota reset for a
// per-day quota; otherwise parsed from the body, or DEFAULT_COOLDOWN_SECONDS)
// and moves to the next key. A 401/403 (bad or revoked key) marks the key
// dead for DEAD_KEY_COOLDOWN_SECONDS and moves on, so later batches skip it.
// A key over its RPM/TPM pace is skipped; if every usable key is paced it
// sleeps until the first one frees up. Any other failure (5xx, network
// error, timeout) is NOT key-rotation-shaped: it throws immediately (the
// caller retries it with backoff) rather than burning through the remaining
// keys on an error that switching credentials won't fix.
async function embedBatchWithRotation(batch, apiKeys, kind) {
  const startOffset = keyRotationCounter++ % apiKeys.length;
  const cost = batchCost(batch);

  for (let paceWaits = 0; ; paceWaits++) {
    let lastErr;
    let rateLimitErr;
    let minPaceMs = Infinity;

    for (let k = 0; k < apiKeys.length; k++) {
      const keyIndex = (startOffset + k) % apiKeys.length;

      if (isDead(keyIndex)) {
        if (!lastErr) {
          lastErr = new Error(`Gemini embeddings: key #${keyIndex} was rejected (401/403) recently and is being skipped.`);
          lastErr.status = 401;
        }
        continue;
      }
      if (isCoolingDown(keyIndex)) {
        if (!rateLimitErr) {
          rateLimitErr = new Error(`Gemini embeddings: key #${keyIndex} is in a recorded cooldown from a recent rate limit (429).`);
          rateLimitErr.status = 429; // same class of failure as a live rate limit
        }
        continue;
      }
      const paceMs = paceWaitMs(keyIndex, cost);
      if (paceMs > 0) {
        minPaceMs = Math.min(minPaceMs, paceMs);
        continue;
      }

      recordPace(keyIndex, cost);
      const res = await postBatch(batch, apiKeys[keyIndex], kind);

      if (res.ok) {
        const { embeddings } = await res.json();
        return embeddings.map((e) => e.values);
      }

      const body = await res.text().catch(() => '');
      const err = new Error(`Gemini embeddings request failed (${res.status}): ${body.slice(0, 500)}`);
      err.status = res.status;

      if (res.status === 401 || res.status === 403) {
        markDead(keyIndex, res.status);
        lastErr = err;
        continue;
      }
      if (res.status === 429) {
        const daily = isDailyQuota(body);
        const seconds = daily ? secondsUntilQuotaReset() : parseRetryDelaySeconds(body);
        setCooldown(keyIndex, seconds, daily);
        rateLimitErr = err;
        continue;
      }
      // 5xx / anything else: not key-rotation-shaped, don't burn remaining keys.
      throw err;
    }

    // Nothing could be sent this pass. If a key is only paced, wait for it.
    if (Number.isFinite(minPaceMs) && paceWaits < MAX_PACE_WAITS) {
      await sleep(minPaceMs + WAIT_PADDING_MS);
      continue;
    }
    // Report every key's state, first in the message: scan notes truncate it.
    const failure = rateLimitErr || lastErr;
    failure.message = `Gemini keys unusable: ${describeKeys(apiKeys)}. ${failure.message}`;
    throw failure;
  }
}

// Milliseconds until the soonest-ending key cooldown, or Infinity if no key is cooling down.
function shortestCooldownMs(apiKeys) {
  const now = Date.now();
  let min = Infinity;
  for (let i = 0; i < apiKeys.length; i++) {
    const until = cooldownUntil.get(i);
    if (until !== undefined && until > now) min = Math.min(min, until - now);
  }
  return min;
}

// embedBatchWithRotation plus retries:
//  - every key rate limited (429): wait for the soonest cooldown and retry,
//    up to MAX_RATE_LIMIT_RETRIES; a cooldown longer than
//    MAX_COOLDOWN_WAIT_SECONDS (e.g. a daily quota) throws immediately.
//  - 5xx / network error / timeout: retry up to MAX_TRANSIENT_RETRIES with
//    exponential backoff.
// Everything else (400, all keys dead, ...) throws immediately.
async function embedBatchWithWait(batch, apiKeys, kind) {
  let rateLimitRetries = 0;
  let transientRetries = 0;
  for (;;) {
    try {
      return await embedBatchWithRotation(batch, apiKeys, kind);
    } catch (err) {
      if (err.status === 429) {
        if (rateLimitRetries >= MAX_RATE_LIMIT_RETRIES) throw err;
        const waitMs = shortestCooldownMs(apiKeys);
        if (!Number.isFinite(waitMs) || waitMs > MAX_COOLDOWN_WAIT_SECONDS * 1000) throw err;
        rateLimitRetries++;
        await sleep(waitMs + WAIT_PADDING_MS);
      } else if (isTransient(err)) {
        if (transientRetries >= MAX_TRANSIENT_RETRIES) throw err;
        const backoff = TRANSIENT_BACKOFF_BASE_MS * 2 ** transientRetries + Math.floor(Math.random() * 250);
        transientRetries++;
        await sleep(backoff);
      } else {
        throw err;
      }
    }
  }
}

// Embeds a list of chunk texts and returns embeddings in the same order as
// the input (so callers can zip results back onto their chunk objects by
// index). Returns [] for an empty input without making a network call.
// kind: 'document' (default, chunks/pages) or 'query' (search queries).
export async function embedTexts(texts, { kind = 'document' } = {}) {
  if (!texts.length) return [];

  const apiKeys = getApiKeys();
  const embeddings = new Array(texts.length);

  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch = texts.slice(i, i + BATCH_SIZE);
    const batchEmbeddings = await embedBatchWithWait(batch, apiKeys, kind);
    for (let j = 0; j < batchEmbeddings.length; j++) {
      embeddings[i + j] = batchEmbeddings[j];
    }
  }

  return embeddings;
}
