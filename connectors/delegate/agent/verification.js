// connectors/delegate/agent/verification.js

import { getPreCompactionResults } from "./agent_checkpoint.js";
import { FUNCTIONS } from "./functions.js";

// Tool-call-leakage backstop (bai-only, plan.md Section 18/20 fix): on a
// withholdTools turn (final step, stuck-loop force, or the verification
// pass -- all cases where NO real function call is structurally possible),
// the model can still emit ordinary text that IMITATES a function call
// instead of giving a real plain-text answer. Observed live twice on bai's
// forced-final step: run 6ea018d5 leaked XML-tag-shaped syntax
// (`<github_read_file><params>...`), run ab8afaa8 leaked bracket-marker-
// shaped syntax (`[Function call: github_read_file with ...]`). The
// existing `finishReason === "MALFORMED_FUNCTION_CALL"` check (see the loop
// below) does NOT catch this -- it only fires when the model returns no
// text at all; both leaks above had non-empty `answer` text, so they took
// the ordinary `if (answer) return finishRun(...)` path untouched.
//
// This is a mechanical, structural check (real FUNCTIONS[] names wrapped in
// call-shaped syntax), not a generic "contains markup" heuristic -- a
// legitimate answer that happens to show an XML example or a JSON snippet
// unrelated to this file's own tool names should never trip it. Only
// matches call-shaped wrappers (an XML tag, a "[Function call: ..."
// marker, or a `"name": "..."` JSON shape) around a name that is ACTUALLY
// one of this file's declared functions.
//
// WHITESPACE NORMALIZATION (fix, plan.md Section 21): the ORIGINAL version
// of these patterns captured `[\w-]*` only -- contiguous identifier chars,
// no spaces -- which looks right for a normal tag/call name. But the actual
// literal text captured in Section 18's run 6ea018d5 was
// `<githu b_read_file>`: the model didn't just wrap a real name in tag
// syntax, it garbled the name itself with an embedded space. Under the old
// pattern that only captures "githu" (stops at the space), which is not a
// real function name, so the backstop silently let that exact case through
// -- the one case it was written specifically to catch. Fixed by allowing
// internal whitespace inside the captured candidate (`[\w\s-]*?`, matched
// non-greedily up to the syntax's own closing token) and then stripping
// ALL whitespace from the captured text before comparing against
// knownFunctionNames, so `<githu b_read_file>` and `<github_read_file>`
// normalize identically. This does not increase the false-positive surface
// -- normalization only feeds into the knownFunctionNames.has(...) check,
// so it still only fires on an ACTUAL real tool name (mangled or not), not
// on arbitrary whitespace-containing text.
const TOOL_CALL_LEAKAGE_PATTERNS = [
  /<\/?\s*([a-zA-Z_][\w\s-]*?)\s*\/?>/g,                                          // XML-tag-shaped: <github_read_file>, </params>, or a space-mangled <githu b_read_file>
  /\[\s*function\s*call\s*:?\s*([a-zA-Z_][\w\s-]*?)(?=\s+with\b|\s*\]|,)/gi,       // bracket-shaped: [Function call: github_read_file ...] (also tolerates a mangled name before "with"/"]"/",")
  /"(?:name|function)"\s*:\s*"([a-zA-Z_][\w\s-]*?)"/gi,                           // JSON-shaped: {"name": "github_read_file", ...}
];

export function detectToolCallLeakage(text, knownFunctionNames) {
  for (const pattern of TOOL_CALL_LEAKAGE_PATTERNS) {
    pattern.lastIndex = 0;
    let m;
    while ((m = pattern.exec(text))) {
      const normalized = m[1].replace(/\s+/g, "");
      if (knownFunctionNames.has(normalized)) return normalized;
    }
  }
  return null;
}

// The actual set of real function names this file declares -- built once
// from FUNCTIONS[] itself (not hand-maintained separately), so it can never
// drift out of sync with the real tool list as FUNCTIONS[] grows/changes.
export const FUNCTION_NAME_SET = new Set(FUNCTIONS.map((f) => f.name));

// SCOPE NOTE (2026-07-27): this file deliberately has NO web access (no
// web_fetch, no Google Search grounding) -- that lives entirely in
// connectors/exa/research_delegate.js, behind the separate delegate_research
// tool. Keeping the two apart is a security boundary, not just a UX split:
// this loop reads private GitHub/Notion/Cloudflare/Context7/Mem0 data, and
// research_delegate.js's Exa call reads untrusted public web content -- a single loop
// with both would let a malicious page or search result Gemini encounters
// mid-investigation try to talk the model into leaking whatever it just
// read from those private systems (e.g. via a crafted outbound fetch to an
// attacker-controlled URL). Neither loop can do that, because neither ever
// has both capabilities available at once. Do NOT re-add web_fetch or a
// google_search tool here -- add web capability to research_delegate.js instead.

// The actual preamble TEXT (verbose/trimmed bodies + the bai-only
// addendum) and the preambleVariant A/B-test selection logic both now live
// in ../shared/preamble.js as buildAgentPreamble(provider, preambleVariant)
// -- see that file's header for why this was relocated (not unified) there
// alongside buildEditorPreamble/buildDesignerPreamble. Called directly at
// this file's own call site below rather than re-declared locally.

// Mechanical-claim extraction (2026-08-27, fix for the confident-wrong-
// constant failure mode found in live testing, runs 3-4: the model asserted `HARD_MAX_STEPS` gated a
// condition when the real gate was `cappedSteps`, confidently and with no
// hedge, and the existing text-only VERIFICATION_PROMPT ("if you're not
// certain, re-check") did not catch it because the model WAS certain -- just
// wrong. "Are you sure?" cannot fix miscalibrated confidence; "can you paste
// the exact line?" can. This turns that into a checkable, structural gate
// instead of a request the model can silently skip.
//
// Deliberately a cheap regex pre-filter, not a real parser: it flags two
// shapes of mechanical claim worth double-checking --
//   (a) SCREAMING_SNAKE_CASE identifiers (constants/thresholds -- exactly
//       the shape of the HARD_MAX_STEPS/cappedSteps confusion), and
//       camelCase/PascalCase multi-word identifiers of the kind used for
//       variables/functions in this codebase, and
//   (b) backtick-quoted inline code spans, since the model already uses
//       those for exactly this class of claim in its own answers (see this
//       file's own comments/prompts for the convention).
// False positives (an English word that happens to be ALL_CAPS, a backtick
// span that's genuinely just a value already quoted correctly) are fine --
// the cost of over-flagging is one extra check against text already in the
// transcript, not a wrong answer.
const IDENTIFIER_CLAIM_PATTERN = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b|\b[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*\b|`[^`\n]+`/g;

export function extractMechanicalClaims(answerText) {
  const claims = new Set();
  for (const m of answerText.matchAll(IDENTIFIER_CLAIM_PATTERN)) {
    const raw = m[0].startsWith("`") ? m[0].slice(1, -1) : m[0];
    // Skip trivially short/common matches that are noise, not claims worth
    // re-verifying (e.g. a stray 2-letter camelCase-looking fragment).
    if (raw.length >= 4) claims.add(raw);
  }
  return [...claims];
}

// Scans `contents` for functionResponse parts whose text has already been
// replaced by compactHistoryInPlace's marker string, and returns the ids of
// those that `preCompactionResults` (the in-memory Map) doesn't have text
// for -- compaction only ever replaces the TEXT of a functionResponse part,
// never its `id` (see compactHistoryInPlace's hard constraints), so the id
// is always still readable straight off `contents` even once compacted.
// This is the exact "ids needed for this pass" set that the side-store
// fallback batches a single MGET across, instead of fetching speculatively
// or one id at a time.
function findCompactedIdsMissingFromMap(contents, preCompactionResults) {
  const missing = new Set();
  for (const turn of contents) {
    if (turn.role !== "user" || !Array.isArray(turn.parts)) continue;
    for (const part of turn.parts) {
      if (!part.functionResponse) continue;
      const result = part.functionResponse.response?.result;
      if (typeof result === "string" && result.startsWith("[Earlier tool result compacted:")) {
        const id = part.functionResponse.id;
        if (id && !preCompactionResults.has(id)) missing.add(id);
      }
    }
  }
  return [...missing];
}

// Checks each extracted claim against the RAW tool-result text already
// gathered this run (functionResponse parts in `contents`) -- deliberately
// NOT against the model's own prior turns/text, since matching against its
// own earlier assertions would just let a wrong claim "verify" itself by
// citing itself. A claim is "verified" only if it appears verbatim in
// something an actual tool returned.
//
// `runId` (optional -- omitting it preserves the old Map-only behavior,
// e.g. for the hand-built-array unit tests that don't go through Redis)
// enables a side-store fallback for any compacted id `preCompactionResults`
// doesn't have text for -- a real gap the normal compact-then-verify-same-run
// flow doesn't hit, but which a caller reconstructing state from a
// checkpoint's id-only `preCompactionResultIds` without first re-running
// compactHistoryInPlace would. Batches every missing id into one MGET rather
// than fetching per id.
export async function findUnverifiedClaims(claims, contents, preCompactionResults = new Map(), runId = null) {
  const currentRawToolText = contents
    .flatMap((turn) => turn.parts || [])
    .filter((p) => p.functionResponse)
    .map((p) => p.functionResponse.response?.result || "")
    .join("\n");
  let preCompactionToolText = Array.from(preCompactionResults.values()).join("\n");
  if (runId) {
    const missingIds = findCompactedIdsMissingFromMap(contents, preCompactionResults);
    if (missingIds.length) {
      const fetched = await getPreCompactionResults(runId, missingIds);
      if (fetched.size) preCompactionToolText += "\n" + Array.from(fetched.values()).join("\n");
    }
  }
  const allToolText = currentRawToolText + "\n" + preCompactionToolText;
  return claims.filter((claim) => !allToolText.includes(claim));
}

// Conditional/comparison-expression claims (2026-08-27, fix for a Run 5
// gap: extractMechanicalClaims/findUnverifiedClaims
// check whether each individual identifier TOKEN appears verbatim in raw
// tool output, but not whether the specific COMBINATION/relationship
// asserted between two real tokens (e.g. "step is compared against
// max_steps - 1") matches what the source actually shows. Both `step` and
// `max_steps` are real identifiers that really do appear in the file, so a
// token-level check passes even when the composed expression citing them
// together is fabricated -- confirmed live, Run 5: the model asserted
// `step < max_steps - 1` when the real code is `step < cappedSteps`, and
// both `step` and `max_steps` are genuine tokens present in fetched source;
// only the RELATIONSHIP between them was invented.
//
// This flags claims shaped like a conditional/comparison expression --
// containing a comparison/logical operator (<, >, <=, >=, ===, !==, &&, ||)
// either inside a backtick-quoted span or as bare identifier-op-identifier
// text -- since these need stricter treatment than a bare identifier check:
// not "does this token appear somewhere", but "quote me the EXACT source
// line this composed expression came from" (see the LINE_QUOTE mechanism
// below), because a token-level verbatim check cannot catch a fabricated
// relationship between two real, individually-verifiable tokens.
const CONDITIONAL_CLAIM_PATTERN = /`[^`\n]*(?:<=|>=|===|!==|&&|\|\||[<>])[^`\n]*`|\b[a-zA-Z_$][\w$]*\s*(?:<=|>=|===|!==|&&|\|\||[<>])\s*[\w$.]+(?:\s*[-+]\s*\w+)?/g;

export function extractConditionalClaims(answerText) {
  const claims = new Set();
  for (const m of answerText.matchAll(CONDITIONAL_CLAIM_PATTERN)) {
    const raw = (m[0].startsWith("`") ? m[0].slice(1, -1) : m[0]).trim();
    if (raw.length >= 4) claims.add(raw);
  }
  return [...claims];
}

// Mechanical (NOT LLM-judged) check that a model-quoted source line is a
// literal substring of the raw tool-result text already gathered this run.
// Deliberately a plain JS .includes() call, per the research backing this
// fix: self-verification via LLM judgment is weak, mechanical/structural
// verification against ground truth is what actually catches fabrication --
// asking the model itself "is this line real?" would just be another
// LLM-judgment call with the same miscalibrated-confidence failure mode
// this whole mechanism exists to route around.
//
// Now also checks pre-compaction text to support long-running investigations
// where historical tool results have been compacted.
//
// `runId` (optional, same contract as findUnverifiedClaims above):
// side-store fallback, batched via one MGET, for any compacted id
// `preCompactionResults` doesn't have text for.
export async function lineIsVerbatimInToolResults(quotedLine, contents, preCompactionResults = new Map(), runId = null) {
  const currentRawToolText = contents
    .flatMap((turn) => turn.parts || [])
    .filter((p) => p.functionResponse)
    .map((p) => p.functionResponse.response?.result || "")
    .join("\n");
  let preCompactionToolText = Array.from(preCompactionResults.values()).join("\n");
  if (runId) {
    const missingIds = findCompactedIdsMissingFromMap(contents, preCompactionResults);
    if (missingIds.length) {
      const fetched = await getPreCompactionResults(runId, missingIds);
      if (fetched.size) preCompactionToolText += "\n" + Array.from(fetched.values()).join("\n");
    }
  }
  const allToolText = currentRawToolText + "\n" + preCompactionToolText;
  return allToolText.includes(quotedLine.trim());
}

// Parses `LINE_QUOTE: <text>` markers (see the structural line-quote ask in
// the verification prompt below) out of a model response -- the exact-line
// quotes the model was asked to produce for each flagged conditional/
// comparison claim, one per line, in a fixed format specifically so they
// can be parsed and checked programmatically rather than trusting the model
// to have actually done the check just because it says so in prose.
const LINE_QUOTE_PATTERN = /^LINE_QUOTE:\s*(.+)$/gm;

export function extractLineQuotes(answerText) {
  const quotes = [];
  for (const m of answerText.matchAll(LINE_QUOTE_PATTERN)) {
    quotes.push(m[1].trim());
  }
  return quotes;
}

// Strips LINE_QUOTE: marker lines out of a final answer before it's ever
// returned to a caller -- they're an internal verification artifact for
// this loop to parse, not something a caller asked for or should see.
export function stripLineQuoteMarkers(answerText) {
  return answerText.replace(LINE_QUOTE_PATTERN, "").replace(/\n{3,}/g, "\n\n").trim();
}

// One-time self-check appended after the model's first draft final answer
// (see the verification-pass logic in the loop below). Targets a specific,
// observed failure (2026-08-27: gave a verifiably wrong answer that
// appears to have trusted a later, narrower github_search_code result
// over the complete file it had already read) that the SYSTEM_PREAMBLE
// rules above are meant to prevent DURING synthesis -- this is the backstop
// for when they don't: a forced second pass, after the draft answer already
// exists as concrete text to check claim-by-claim, rather than trusting the
// first synthesis attempt to have applied its own instructions correctly
// under a single pass.
//
// Tools stay available this turn (see withholdTools in the loop below,
// 2026-08-27 fix) -- an earlier no-tools version of this prompt asked the
// model to catch its own mechanical mistakes purely by re-reading scrollback
// from memory, which is the same failure mode in miniature: a live test
// ("Live verification test", runs 2-3) found it confidently
// re-asserting the WRONG one of two similar constants during a no-tools
// verification pass, rather than catching the error. Explicitly telling the
// model to re-fetch when unsure, instead of just re-reading its own
// transcript, is the actual fix.
export const VERIFICATION_PROMPT =
  "[SYSTEM NOTE -- verification pass] Before your answer above is treated as final, check it against " +
  "the evidence you already gathered in this conversation. Go back through the RAW tool results already " +
  "in this conversation -- not your own summary of them -- and confirm every specific factual claim in " +
  "your answer (file paths, line numbers, function/variable names, log entries, statuses, dates, " +
  "verdicts like 'consistent' or 'stale') is directly supported by something you actually retrieved. " +
  "You have tool access again this turn -- if you are not certain a claim is correct from what's " +
  "already in the transcript (for example, you are recalling a variable/constant name or an exact " +
  "condition rather than seeing it verbatim above), re-read the specific file or re-run the specific " +
  "search rather than guessing from memory. Do not rely on remembering scrollback further back in this " +
  "conversation when you can just look again. If a full/direct read of a file or page conflicts with a " +
  "narrower or derived result (a search snippet, a grep match) that your answer relied on, the " +
  "full/direct read is the more authoritative source -- prefer it and correct your answer accordingly. " +
  "If you find anything unsupported or contradicted, fix it now. Once you are done checking, respond " +
  "with the corrected final answer (or the same answer, if it already holds up under this check) as " +
  "plain text with no further function calls.";
