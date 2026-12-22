// connectors/delegate/agent/history.js

import { getDelegateHooks } from "../provider_hooks.js";
import { savePreCompactionResult } from "./agent_checkpoint.js";

export const HARD_MAX_STEPS = 30;
export const HISTORY_FULL_DETAIL_STEPS = 3;
export const COMPACTION_CHAR_THRESHOLD = 500;

// Oversized-step guardrails (2026-09-02, plan.md Section 9 root cause fix):
// a single step batching many tool calls and/or large truncated file reads
// bloats that step's contents turn, which in turn makes the FOLLOWING
// outbound LLM call (sending that bloated history back to bai/Gemini) slow
// enough to routinely exceed Vercel's 300s hard function timeout -- a
// platform kill that bypasses this repo's own retry/dead-letter logic
// entirely (see agent_worker.js's retryCount comment). These two caps bound
// a single step's contribution to context size directly, independent of
// per-call truncation (sliceFileContentForModel's own 30000/100000-char
// limits), since per-call limits alone don't stop the model from batching
// many calls -- each individually within its own limit -- into one step.
// MAX_TOOL_CALLS_PER_STEP bounds fan-out (a step that batched 13 calls was
// the reproduction in plan.md Section 7); MAX_STEP_RESULT_CHARS bounds the
// aggregate payload size actually appended to `contents` regardless of call
// count. Both are deliberately conservative but not tiny -- ordinary steps
// (1-3 calls, one moderate file read) are far under either cap and are
// completely unaffected.
export const MAX_TOOL_CALLS_PER_STEP = 8;
// CONFIRMED UNSAFE AT 300000 (2026-09-02, plan.md §6 item 9 follow-up): the
// 60000 -> 100000 raise was live-timing-tested and confirmed comfortably
// safe (invocation gaps 15-26s, ~5-9% of Vercel's 300s ceiling). The
// further raise, 100000 -> 300000, was NOT confirmed safe -- two
// independent live reproductions (forcing step 1's aggregate payload past
// 300000 chars) each produced a genuine step-2 stall, root-caused against
// real Vercel runtime-error timestamps (not just an inferred QStash error
// string) to `Vercel Runtime Timeout Error: Task timed out after 300
// seconds`, route `/api/agent-worker`. See plan.md §6 item 9 for the full
// timestamped evidence from both runs.
// DECISION (2026-09-02): lowered to 270000 rather than re-testing 200000
// first -- there is zero live data anywhere between the confirmed-safe
// 100000 floor and the confirmed-unsafe 300000 ceiling, so 200000 needs
// the same live validation 270000 does before either can be trusted; pick
// the value closer to the original target and validate that one. This is
// an UNTESTED value pending the same live-timing validation 100000
// received before being trusted -- see plan.md §6 for the test plan and
// results once run. If 270000 also proves unsafe, fall back to the
// confirmed-safe 100000 floor rather than continuing to iterate upward on
// this constant without a different way to bound the outbound payload
// (e.g. compressing/summarizing large file reads instead of just capping
// raw chars).
export const MAX_STEP_RESULT_CHARS = 270000;
export const BULKY_TOOL_NAMES = new Set([
  "github_read_file",
  "github_get_file_at_commit",
  "github_get_file_tree",
  "cf_query_logs",
  "cf_workers_get_worker_code",
  "github_get_workflow_run_logs",
  "github_get_job_logs",
  "context7_get_library_docs",
  "notion_get_page",
  "github_get_pull_request",
  "github_search_issues",
  "github_diff_files",
  "github_search_code",
]);

// History compaction (2026-08-27): reduces token usage on long multi-step
// investigations by replacing bulky older tool results with short summary
// pointers in place.
//
// Hard constraints:
// 1. Do NOT delete, reorder, or remove any turns/messages from contents.
// 2. Do NOT break functionCall/functionResponse id pairing or role alternation.
// 3. Only edit the text inside an existing functionResponse part in place.
//
// Gated on getDelegateHooks(provider).historyCompactionEnabled (see
// connectors/delegate/provider_hooks.js) so non-opted-in providers (like
// default gemini) remain completely unaffected byte-for-byte -- which
// providers are opted in is bai's own concern (connectors/bai/
// delegate_hooks.js), not something this file branches on directly.

// `functionResponse.id` only needs to be unique WITHIN a single turn for Gemini's
// own call/response pairing -- nothing in this codebase or in Gemini's contract
// guarantees it stays unique ACROSS the whole multi-step run. `compactHistoryInPlace`
// currently keys `preCompactionResults` directly by that id via a plain `.set()` call;
// if two different steps' calls ever reused the same id, a later compaction would
// silently overwrite an earlier turn's saved text, permanently dropping it from
// `findUnverifiedClaims`'s coverage. This collision-safe helper stores a value
// under `id` normally, but if `id` already maps to a DIFFERENT existing value,
// stores the new value under a disambiguated key instead (`${id}#2`, etc.) rather
// than ever overwriting a differing prior entry.
function setPreCompactionResult(preCompactionResults, id, text) {
  if (!preCompactionResults.has(id) || preCompactionResults.get(id) === text) {
    preCompactionResults.set(id, text);
    return id;
  }
  let suffix = 2;
  let altKey = `${id}#${suffix}`;
  while (preCompactionResults.has(altKey) && preCompactionResults.get(altKey) !== text) {
    suffix++;
    altKey = `${id}#${suffix}`;
  }
  preCompactionResults.set(altKey, text);
  return altKey;
}

export async function compactHistoryInPlace(contents, currentStep, preCompactionResults, {
  fullDetailSteps = HISTORY_FULL_DETAIL_STEPS,
  charThreshold = COMPACTION_CHAR_THRESHOLD,
  bulkyTools = BULKY_TOOL_NAMES,
  provider,
  runId,
} = {}) {
  const isEnabled = provider ? getDelegateHooks(provider).historyCompactionEnabled : false;
  if (!isEnabled || !Array.isArray(contents)) return;

  // Side-store writes (addressing state-checkpoint bloat): every
  // first-time compaction below also persists its full text to Redis via
  // savePreCompactionResult, not just the in-memory `preCompactionResults`
  // Map -- meta's checkpoint blob only carries the Map, which is what made
  // the now-removed 2eea726 eviction "necessary" in the first place. The
  // writes are collected here and fired at the end (see the Promise.all
  // below) rather than awaited inline, so every synchronous mutation to
  // `contents`/`preCompactionResults` in the loop below still completes
  // before this function's first `await` -- callers (and every existing
  // test, none of which await this call) that only care about those
  // synchronous mutations keep working unchanged; only callers that want to
  // know the side-store writes have actually landed need to await this.
  const sideStoreWrites = [];

  let modelTurnStack = [];
  let stepIndex = 0;
  for (const turn of contents) {
    if (turn.role === "model") {
      modelTurnStack.push(turn);
    } else if (turn.role === "user" && Array.isArray(turn.parts)) {
      const hasFunctionResponses = turn.parts.some((p) => p.functionResponse);
      if (hasFunctionResponses) {
        stepIndex++;
        const recentModelTurn = modelTurnStack[modelTurnStack.length - 1];
        // At this point in the loop, `contents` holds completed response turns for steps `1..currentStep-1`.
        // `currentStep` represents the step number about to be attempted (1-indexed).
        // Since `contents` contains completed turns only up to `currentStep - 1`, we use
        // `(currentStep - 1)` as the basis to apply the "keep last `fullDetailSteps` steps" rule.
        if (stepIndex <= (currentStep - 1) - fullDetailSteps) {
          for (const part of turn.parts) {
            if (part.functionResponse && bulkyTools.has(part.functionResponse.name)) {
              const res = part.functionResponse.response;
              if (res && typeof res.result === "string" && res.result.length > charThreshold) {
                // Store original text before compacting -- collision-safe, see setPreCompactionResult above.
                const storedKey = setPreCompactionResult(preCompactionResults, part.functionResponse.id, res.result);
                if (runId) {
                  sideStoreWrites.push(savePreCompactionResult(runId, storedKey, res.result));
                }

                const originalLength = res.result.length;
                const toolName = part.functionResponse.name;
                let target = "";
                if (recentModelTurn && recentModelTurn.parts) {
                  const call = recentModelTurn.parts.find(p => p.functionCall?.id === part.functionResponse.id);
                  if (call) {
                    const args = call.functionCall.args || {};
                    target = args.path || args.pull_number || args.query || args.run_id || args.job_id || "";
                  }
                }
                const targetDisplay = target ? ` (${target})` : "";
                res.result = `[Earlier tool result compacted: ${toolName}${targetDisplay}, originally ${originalLength} chars — call the tool again if the exact content is needed; resultCache will serve it without a new network round trip.]`;
              }
            }
          }
        }
      }
    }
  }

  if (sideStoreWrites.length) await Promise.all(sideStoreWrites);
}

// 429 (rate limit) and 503 (overloaded/high demand) are the documented
// transient HTTP statuses -- see client.js's own model-fallback cascade,
// which deliberately only retries a different model on a 429 for the same
// reason. This also retries anything the adapter layer has explicitly
// flagged via `err.transient === true`, independent of `err.status` --
// that flag lets a provider adapter (e.g. bai's) mark its own errors as
// safe to retry without this file needing to know that provider's
// specific status-code conventions. Everything else (400 malformed
// request, 401/403 auth, 404 unknown model, or no err.status/err.transient
// at all -- e.g. "GEMINI_API_KEY is not set" thrown locally in client.js,
// or "Gemini returned no candidates" from a safety/recitation block) is a
// config or request problem that will reproduce identically on a resume,
// not something retrying fixes.
export function isTransientGeminiError(err) {
  return err?.status === 429 || err?.status === 503 || err?.transient === true;
}

// Validates a model-supplied args object against a FUNCTIONS[] entry's own
// declared JSON schema (parameters.properties/required) before execute()
// ever runs. Added after live testing showed a model (GLM, but nothing
// about this is provider-specific -- both providers share this exact
// execute() path) passing a `repo` parameter to github_search_code, a tool
// whose schema has no such property (repo-scoping for that tool is meant
// to go inside the `query` string, per its own description) -- the extra
// property was silently ignored rather than rejected, so the call ran
// unscoped and returned irrelevant results with no signal for the model to
// self-correct, and it repeated the same mistake on every retry.
// Deliberately shallow (top-level property names only, not full JSON
// Schema validation of types/nested shapes) -- this is meant to catch the
// "model invented or omitted a parameter" class of mistake cheaply, not to
// replace real schema validation.
export function validateFunctionArgs(fn, args) {
  const properties = fn.parameters?.properties || {};
  const required   = fn.parameters?.required || [];
  const allowedKeys   = Object.keys(properties);
  const providedKeys  = Object.keys(args || {});

  const missing = required.filter((k) => args?.[k] === undefined || args?.[k] === null || args?.[k] === "");
  const unknown = providedKeys.filter((k) => !allowedKeys.includes(k));

  if (!missing.length && !unknown.length) return null;

  const lines = [`Error: invalid arguments for ${fn.name} -- this call was NOT executed.`];
  if (missing.length) {
    lines.push(`Missing required parameter(s): ${missing.join(", ")}.`);
  }
  if (unknown.length) {
    lines.push(
      `Unknown parameter(s) not accepted by this tool: ${unknown.join(", ")}. ` +
      `Valid parameters for ${fn.name} are: ${allowedKeys.join(", ") || "(none)"}. ` +
      `Re-read this tool's own description for how to express what you intended -- ` +
      `some tools (e.g. github_search_code) expect scoping like "repo:owner/name" embedded ` +
      `directly inside a query string rather than as a separate parameter, and parameter shapes ` +
      `are NOT consistent across every tool in this list.`
    );
  }
  return lines.join(" ");
}

// Repeat-detection signature (fix for redundant/wasted tool calls found in
// live testing 2026-08-27 -- the redundant tool call dedup fix).
// Used by the stuck-loop guard below in place of the old raw
// `${name}:${JSON.stringify(args || {})}` signature, which had two gaps
// that let genuine repeats slip past the dedup cache:
//
// Gap 1 -- key-order sensitivity: JSON.stringify on a plain JS object
// serializes keys in insertion order, not sorted/canonical order. Two
// functionCall args with identical VALUES but different key order in
// Gemini's own emitted JSON (confirmed as a real, observed pattern in
// live-testing transcripts -- Gemini's key order for a given call is not
// guaranteed stable across turns) therefore produced two different
// signature strings and were never recognized as the same call. Fixed
// below by sorting keys before stringifying -- this is a pure JS-semantics
// fix (JSON.stringify key order depends only on insertion order, which is
// enough on its own to explain the gap), independent of the live-transcript
// evidence that motivated looking for it.
//
// Gap 2 -- no cross-tool/ref semantic equivalence: github_read_file(no ref
// or ref: "HEAD") and github_get_file_at_commit(commit: "HEAD") on the same
// path resolve to the exact same content (both are the tip of the default
// branch), but were treated as entirely distinct signatures -- different
// function names, and even different parameter names (ref vs commit) for
// the same concept. This is intentionally a LIGHTWEIGHT fix, not the full
// resolve-to-the-actual-default-branch-SHA normalization described in the
// original handoff: it only collapses the cheap-to-detect case of an
// omitted ref/commit or the literal string "HEAD" across those two
// functions for the same (owner, repo, path). It does NOT resolve a named
// branch (e.g. "main") that happens to currently equal the default branch
// to that same signature -- doing that correctly requires an extra API
// call to look up the default branch before every single dedup check
// (i.e. paying latency/cost on every call to occasionally catch a rarer
// redundant one), which is a bad trade for the common case. If this
// lightweight version doesn't catch enough real-world redundancy, revisit
// with the heavier default-branch-SHA resolution.
// Shared slicing logic for github_read_file/github_get_file_at_commit below.
// Mirrors connectors/github/files.js's sliceFileContent (the MCP-facing
// read_file's helper) but returns a plain string, not { content: [...] }
// blocks -- these execute() results feed back into GEMINI's own
// conversation as a function response, not out to the calling model, so
// there's no MCP content-block wrapping to match. Kept as a distinct copy
// rather than importing the other one: the two tool surfaces are
// deliberately decoupled (see the file-header note on why editing one
// FUNCTIONS entry must never assume it affects the other model's tools),
// and a shared import would blur that boundary for a few lines of logic.
//
// Default (no char_offset/char_limit): matches the old hard-30000-cutoff
// behavior in spirit, but replaces the old bare "...[truncated]" marker
// (which gave Gemini no way to ever see the rest) with an explicit total
// length and the exact char_offset to pass next.
export function sliceFileContentForModel(content, path, { char_offset, char_limit }) {
  const total = content.length;

  if (char_offset === undefined && char_limit === undefined) {
    if (total <= 30000) return content;
    const slice     = content.slice(0, 30000);
    const remaining = total - 30000;
    return (
      `[File: ${path} | Total: ${total} chars | Offset: 0 | Returning: ${slice.length} chars | Remaining: ${remaining} chars]\n` +
      `Pass char_offset=30000 to this same function to keep reading.\n\n${slice}`
    );
  }

  const offset    = char_offset ?? 0;
  const safeLimit = Math.min(char_limit ?? 30000, 200000);
  const slice     = content.slice(offset, offset + safeLimit);
  const remaining = Math.max(0, total - offset - slice.length);
  const header    = `[File: ${path} | Total: ${total} chars | Offset: ${offset} | Returning: ${slice.length} chars | Remaining: ${remaining} chars]\n\n`;
  return header + slice;
}

const READ_FILE_SIGNATURE_FAMILY = new Set(["github_read_file", "github_get_file_at_commit"]);

export function normalizedSignature(name, args) {
  const a = args || {};
  const sortedArgs = {};
  for (const key of Object.keys(a).sort()) sortedArgs[key] = a[key];

  if (READ_FILE_SIGNATURE_FAMILY.has(name)) {
    const refValue = "ref" in sortedArgs ? sortedArgs.ref : sortedArgs.commit;
    const isHeadLike = refValue === undefined || refValue === null || refValue === "" || refValue === "HEAD";
    if (isHeadLike) {
      const { owner, repo, path, char_offset, char_limit } = sortedArgs;
      // char_offset/char_limit MUST be part of this signature -- omitting them
      // was a real bug (found live, 2026-08-27): every paginated call to the
      // same file (offset 0, 30000, 60000, ...) collapsed to one identical
      // signature and got served the cached FIRST chunk back regardless of
      // the offset actually requested, silently corrupting a multi-step read
      // into N repeats of the same 30000-char slice.
      return `github_read_file_family:${JSON.stringify({ owner, repo, path, ref: "HEAD", char_offset: char_offset ?? null, char_limit: char_limit ?? null })}`;
    }
  }

  return `${name}:${JSON.stringify(sortedArgs)}`;
}

// Minimal line-based diff (LCS backtrace) -- good enough for investigation
// summaries, not a full unified-diff implementation. Capped at 2000 lines
// (so a huge file pair can't blow up the O(n*m) table) unless a specific
// range is requested via start_line/end_line (1-indexed).
export function simpleLineDiff(aText, bText, { start_line, end_line } = {}) {
  const aFull = aText.split("\n");
  const bFull = bText.split("\n");

  const hasRange = start_line !== undefined || end_line !== undefined;

  if (!hasRange && (aFull.length > 2000 || bFull.length > 2000)) {
    if (aText === bText) return "(files identical)";
    return `(files differ — too large for full line diff: file A has ${aFull.length} lines, file B has ${bFull.length} lines. Pass start_line and end_line parameters to request a diff of a specific slice.)`;
  }

  let a = aFull;
  let b = bFull;

  if (hasRange) {
    const start = (start_line ?? 1) - 1;
    const end = (end_line ?? Math.max(a.length, b.length));
    a = a.slice(start, end);
    b = b.slice(start, end);
  }

  if (a.length > 2000 || b.length > 2000) {
    if (a.join("\n") === b.join("\n")) return "(files identical)";
    return `(selected slice too large for line diff — slice has ${a.length} vs ${b.length} lines. Use a narrower start_line/end_line range.)`;
  }

  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { lines.push(`-${a[i]}`); i++; }
    else { lines.push(`+${b[j]}`); j++; }
  }
  while (i < a.length) { lines.push(`-${a[i]}`); i++; }
  while (j < b.length) { lines.push(`+${b[j]}`); j++; }
  return lines.length ? lines.join("\n") : "(files identical)";
}

// ---------------------------------------------------------------------------
// Delegated function declarations -- Gemini's "tools" param (a subset of
// OpenAPI schema: type/properties/required, no $ref/oneOf/etc support).
// Each entry pairs the Gemini-facing declaration with a local `execute`
// that calls the real connector client function.
// ---------------------------------------------------------------------------
