// ---------------------------------------------------------------------------
// connectors/notion/tools.js
// ---------------------------------------------------------------------------

import { z } from "zod";
import { NOTION_INDEX_DATABASE_ID, NOTION_SYNC_PARENT_PAGE_ID, COMMIT_LOG_ENABLED, NOTION_CHANGELOG_ENABLED } from "../../config.js";
import {
  notionRequest, notionPageTitle, notionDatabaseTitle, notionRichTextToString,
  notionBlocksToText, buildMarkerBlocks, statusMarkerBlock, entityMarkerBlock, notionBlockPlainText, parseMarkers,
  buildChangelogEntryText, isChangelogEntryText,
  buildRelationBlocks, parseRelationBlocks,
  buildSyncStartText, buildSyncRangeBlocks, findSyncRange, textBlock,
  buildCheckpointRangeBlocks, findCheckpointRange, buildCheckpointStartText,
  findPageByEntityId, chunkRichText,
  COMMIT_LOG_MARKER_TEXT, isCommitLogMarkerText,
} from "./client.js";
import { findLinkCandidates, extractTags } from "./linking.js";
import { trimCommitLogBlocks } from "./commit_log.js";
import { withLock } from "../shared/lock.js";
import { waitUntil } from "@vercel/functions";
import { triggerNotionEmbed } from "./embed_client.js";
import { findSimilarPages, rerankByQuery, searchPagesByContent } from "./embed_queries.js";
import { fetchPageMarkdown, patchPageMarkdown, parseMarkdownMarkers, splitChangelog, withPreservedMarkers } from "./markdown.js";
import { paginateText } from "../output.js";
import { resolveRange, applyLineEdit, contentToLines } from "./block_range.js";
import { addTodos, setTodoState, listOpenTodos, openTodoCount, clearDoneTodos } from "./todo.js";
import { register as registerChartTool } from "./chart_tool.js";
import { register as registerSkillTool } from "../skill/index.js";

// Phase 2 (plan-madmcp-notion-overhaul on Notion) -- re-reads a page's
// current title+content and fires it at the embed-on-write endpoint.
// Awaited by its caller (doUpdatePage) -- see the 2026-09-27 post-merge
// finding #2 (race condition) on the plan-madmcp-notion-overhaul Notion
// page: within a single batch call, an unawaited embed could still be in
// flight when a later item's fuzzy-dedup check queries Neon, missing a
// duplicate it should have caught. Awaiting here closes that window for
// same-batch update-then-create/update sequences. triggerNotionEmbed
// itself never throws (see embed_client.js), so awaiting it adds latency
// but never risk of failing the update this is attached to.
// Embed-on-write runs OFF the request path by default: a cold Render worker
// can take ~15s, which a single create/update must not wait for. Only a
// multi-item batch awaits it (awaitEmbed), because a later item's fuzzy-dedup
// check could otherwise run before this page's embedding landed. Embed
// functions never throw, so neither branch can fail the write.
function embedAfter(promise, awaitEmbed) {
  if (awaitEmbed) return promise;
  try { waitUntil(promise); } catch { /* no request context: promise still runs */ }
  return undefined;
}

async function triggerEmbedForPage(page_id) {
  try {
    // Markdown covers the whole page, nested blocks included; the block read
    // below only saw the first 100 top-level blocks. Fall back to it if the
    // markdown API is unavailable.
    let text;
    let page;
    try {
      const [p, md] = await Promise.all([notionRequest(`/pages/${page_id}`), fetchPageMarkdown(page_id)]);
      if (md) { page = p; text = splitChangelog(md.markdown).body; }
    } catch { /* fall back below */ }
    if (text === undefined) {
      const [p, blocksData] = await Promise.all([
        notionRequest(`/pages/${page_id}`),
        notionRequest(`/blocks/${page_id}/children?page_size=100`),
      ]);
      page = p;
      text = notionBlocksToText(blocksData.results || []);
    }
    const title = notionPageTitle(page);
    return await triggerNotionEmbed({ page_id, content: [title, text].filter(Boolean).join("\n") });
  } catch {
    // best-effort -- see comment above (covers the re-read failing; the
    // embed call itself already swallows its own failures internally)
  }
}

const STATUS_VALUES = ["open", "resolved", "superseded"];

// ---------------------------------------------------------------------------
// Slug-like-title guard (2026-08-07 bug fix -- workspace audit found 6
// confirmed empty orphan pages: madmcp-cloudflare-workers-migration-plan,
// joblead-liliana-model-n8n, jobreq-liliana-model-n8n-detail,
// candidate-release-plz-release-plz-2130, laborx-scenium-94796,
// madmcp-generate-lockfile-workflow-recreation-2026-07-26). Root cause: the
// caller typed the STRING THEY MEANT AS entity_id into `title` instead,
// leaving entity_id unset (one_off either omitted or set true either way --
// the existing "entity_id or one_off" guard doesn't catch this shape at
// all, since one_off:true alone already satisfies it). Every confirmed
// orphan's title was lowercase, hyphen-separated, no spaces -- i.e. it was
// literally an entity_id, just in the wrong field. This regex mirrors that
// shape: 2+ lowercase/digit/hyphen segments, hyphen-joined, nothing else.
// Deliberately requires 2+ hyphens (not 1) so ordinary short hyphenated
// titles a human might actually type ("follow-up", "day-1") don't trip it --
// every real orphan had 3+ segments.
const SLUG_LIKE_TITLE = /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/;

// ---------------------------------------------------------------------------
// Audit fixes (2026-09-28, N1/N3/N4/N7) -- shared helpers.
//
// N4: Notion caps /blocks/{id}/children at 100 blocks per request, both for
// reads (pagination via has_more/next_cursor) and for appends (max 100
// children per PATCH). Callers that need to see or write a whole page go
// through these instead of a single page_size=100 call. The first request
// path is identical to the old single call (`?page_size=100`), later pages
// add start_cursor. Capped at MAX_BLOCK_PAGES pages (5000 blocks) so a
// pathological page can't loop forever.
const MAX_BLOCK_PAGES = 50;

export async function readAllBlocks(page_id) {
  const blocks = [];
  let cursor;
  for (let i = 0; i < MAX_BLOCK_PAGES; i++) {
    const path = `/blocks/${page_id}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`;
    const data = await notionRequest(path);
    blocks.push(...(data.results || []));
    if (!data.has_more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }
  return blocks;
}

// Appends children in batches of <=100. Without `after`, batches go to the end
// of the page in order. With `after`, batches are sent LAST-to-FIRST, all
// anchored to the same block, so the final order is preserved without having
// to read the new block ids back from each response.
async function appendBlocks(page_id, children, { after } = {}) {
  if (!children.length) return;
  const chunks = [];
  for (let i = 0; i < children.length; i += 100) chunks.push(children.slice(i, i + 100));
  if (after) {
    for (let i = chunks.length - 1; i >= 0; i--) {
      await notionRequest(`/blocks/${page_id}/children`, { method: "PATCH", body: { children: chunks[i], after } });
    }
  } else {
    for (const chunk of chunks) {
      await notionRequest(`/blocks/${page_id}/children`, { method: "PATCH", body: { children: chunk } });
    }
  }
}

// Deletes blocks with small bounded concurrency (Notion rate-limits ~3 req/s).
// A 404 / "archived" error means the block is already gone, which is the
// desired end state, so it is not counted as a failure. Returns the failures.
async function deleteBlocks(ids, concurrency = 3) {
  const failed = [];
  let next = 0;
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        await notionRequest(`/blocks/${id}`, { method: "DELETE" });
      } catch (err) {
        if (notionErrorStatus(err) === 404 || /archived/i.test(err.message)) continue;
        failed.push({ id, error: err.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return failed;
}

// Replaces the content strictly between a range's markers WITHOUT a window in
// which the range is empty: the new blocks are inserted right after the start
// marker first, only then are the old inner blocks deleted, and the start
// marker's timestamp is bumped last. If anything fails midway the old content
// is still there (worst case old + new appear together), and because the
// timestamp is untouched a retry is never skipped as "already up to date".
async function swapRangeContent({ page_id, range, contentBlocks, startText }) {
  await appendBlocks(page_id, contentBlocks, { after: range.startBlockId });
  const failed = await deleteBlocks(range.innerBlockIds);
  if (failed.length) {
    throw new Error(`New content was written, but ${failed.length} of ${range.innerBlockIds.length} old block(s) could not be deleted (${failed[0].error}). The range may show old and new content together -- run the save/sync again to retry.`);
  }
  await notionRequest(`/blocks/${range.startBlockId}`, {
    method: "PATCH",
    body: { paragraph: { rich_text: [{ type: "text", text: { content: startText } }] } },
  });
}

// Runs fn over items with bounded concurrency; returns the failures.
async function runLimited(items, fn, concurrency = 3) {
  const failed = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      try { await fn(item); } catch (err) { failed.push({ id: item.id, error: err.message }); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return failed;
}

// Writes `newLines` (one paragraph per line) into a range by DIFFING against
// the current inner blocks instead of deleting and re-appending all of them:
// unchanged leading/trailing lines are left alone, changed lines in between are
// PATCHed in place, and only the surplus is appended or deleted. A one-line
// change or an append costs ~2 writes instead of ~2N. Order is safe: extra
// blocks are appended first, existing ones patched, surplus deleted last, and
// the start marker's timestamp bumped only at the very end, so a failure
// midway never wipes the saved notes and a retry is never skipped.
// Returns null when the inner blocks are not all plain paragraphs (hand-edited
// range): the caller then falls back to swapRangeContent.
async function diffRangeContent({ page_id, range, blocks, newLines, startText }) {
  const byId = new Map(blocks.map((b) => [b.id, b]));
  const oldInner = range.innerBlockIds.map((id) => byId.get(id));
  if (oldInner.some((b) => !b || b.type !== "paragraph")) return null;
  const oldText = oldInner.map(notionBlockPlainText);
  const n = oldText.length;
  const m = newLines.length;
  let p = 0;
  while (p < n && p < m && oldText[p] === newLines[p]) p++;
  let sfx = 0;
  while (sfx < n - p && sfx < m - p && oldText[n - 1 - sfx] === newLines[m - 1 - sfx]) sfx++;
  const oldMid = oldInner.slice(p, n - sfx);
  const newMid = newLines.slice(p, m - sfx);
  const k = Math.min(oldMid.length, newMid.length);

  if (newMid.length > k) {
    const anchor = k > 0 ? oldMid[k - 1].id : p > 0 ? oldInner[p - 1].id : range.startBlockId;
    await appendBlocks(page_id, newMid.slice(k).map(textBlock), { after: anchor });
  }
  const patchFailed = await runLimited(
    oldMid.slice(0, k).map((b, i) => ({ id: b.id, text: newMid[i] })),
    (it) => notionRequest(`/blocks/${it.id}`, { method: "PATCH", body: { paragraph: { rich_text: chunkRichText(it.text) } } }),
  );
  if (patchFailed.length) {
    throw new Error(`${patchFailed.length} of ${k} changed block(s) could not be updated (${patchFailed[0].error}). The notes may be partly updated -- run the save again to retry.`);
  }
  const surplus = oldMid.slice(k).map((b) => b.id);
  const failed = await deleteBlocks(surplus);
  if (failed.length) {
    throw new Error(`New content was written, but ${failed.length} of ${surplus.length} old block(s) could not be deleted (${failed[0].error}). The range may show old and new content together -- run the save/sync again to retry.`);
  }
  await notionRequest(`/blocks/${range.startBlockId}`, {
    method: "PATCH",
    body: { paragraph: { rich_text: [{ type: "text", text: { content: startText } }] } },
  });
  return { kept: p + sfx, patched: k, appended: newMid.length - k, deleted: surplus.length };
}

// N3: notionRequest errors are `Notion API error (<status>): ...`.
function notionErrorStatus(err) {
  const m = /\((\d{3})\)/.exec(err?.message || "");
  return m ? Number(m[1]) : null;
}

// N7: Notion's page_size max is 100; clamp instead of sending a 400.
function clampPageSize(value, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1), 100);
}

// N1: upsert (not blind append) of an Entity Index row. If a row already
// exists for this entity_id its PageId/Url are updated in place (Tags are left
// alone); otherwise a new row is created via appendIndexEntry. Returns an
// error string or null, same contract as appendIndexEntry.
// knownRowId: undefined = look the row up; null = caller just checked, there is
// none (skips the query); string = update that row.
async function upsertIndexRow({ entity_id, page_id, url, tags, knownRowId }) {
  try {
    let rowId = knownRowId;
    if (rowId === undefined) {
      const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
        method: "POST",
        body: { filter: { property: "EntityId", rich_text: { equals: entity_id } }, page_size: 1 },
      });
      rowId = data?.results?.[0]?.id;
    }
    if (!rowId) return await appendIndexEntry({ entity_id, page_id, url, tags });
    await notionRequest(`/pages/${rowId}`, {
      method: "PATCH",
      body: { properties: {
        PageId: { rich_text: [{ text: { content: page_id } }] },
        Url:    { url: url || null },
        ...(tags?.length ? { Tags: { multi_select: tags.map((name) => ({ name })) } } : {}),
      } },
    });
    return null;
  } catch (err) {
    return err.message;
  }
}

// Records a new entity_id -> page_id mapping as a row in the Entity Index
// database. Best-effort: if this fails, the page itself was still created
// successfully, so we don't throw -- but the caller surfaces the failure in
// its response text since it means the NEXT dedup check for this entity_id
// won't find it. Unlike the old page-based index, this has no pagination
// gap -- database rows aren't capped the way a single page's blocks are.
async function appendIndexEntry({ entity_id, page_id, url, tags }) {
  try {
    await notionRequest("/pages", {
      method: "POST",
      body: {
        parent: { database_id: NOTION_INDEX_DATABASE_ID },
        properties: {
          Name:     { title: [{ text: { content: entity_id } }] },
          EntityId: { rich_text: [{ text: { content: entity_id } }] },
          PageId:   { rich_text: [{ text: { content: page_id } }] },
          Url:      { url: url || null },
          Tags:     { multi_select: (tags || []).map((name) => ({ name })) },
        },
      },
    });
    return null;
  } catch (err) {
    return err.message;
  }
}

// ---------------------------------------------------------------------------
// Backfill/repair path (2026-07-24, index reset -- see Notion plan page
// "Entity Index Migration"). notion_create_page/appendIndexEntry always
// index the page THEY just created -- there was no way to add an index row
// for a page that already exists elsewhere (e.g. after the index database
// was reset empty and existing entity_id-marked pages needed backfilling).
// Reuses appendIndexEntry unchanged, same idempotent skip-if-present check
// as doCreatePage, just without also creating a page.
export async function upsertIndexEntry({ entity_id, page_id, url, tags }) {
  const existing = await findPageByEntityId(entity_id);
  // An ARCHIVED owner doesn't count: its row is stale, so repoint it at the
  // live page (upsertIndexRow updates in place) instead of skipping.
  if (existing && !existing.archived) return { skipped: true, existingId: existing.pageId };
  const error = await upsertIndexRow({ entity_id, page_id, url, tags: tags || [] });
  return { skipped: false, error };
}

// Archiving a page must also archive its Entity Index row(s). Otherwise the
// row keeps pointing at an archived page and findPageByEntityId reports the
// entity_id as taken. Matches rows by PageId (not EntityId) so it also catches
// rows left behind when an entity_id was corrected after creation. Best-effort
// like the other index writes: returns { count, error }.
async function archiveIndexRowsForPage(page_id) {
  try {
    const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
      method: "POST",
      body: { filter: { property: "PageId", rich_text: { equals: page_id } }, page_size: 20 },
    });
    const rows = data?.results || [];
    const failed = await runLimited(rows, (row) => notionRequest(`/pages/${row.id}`, { method: "PATCH", body: { archived: true } }));
    return { count: rows.length - failed.length, error: failed.length ? failed[0].error : null };
  } catch (err) {
    return { count: 0, error: err.message };
  }
}

// Restoring an archived page: re-create/repoint its index row from the
// entity_id marker on the page. Archived rows can't be queried, so a missing
// row is re-created. Never takes over an entity_id that a different LIVE page
// owns now (it may have been re-created after the archive). Checkpoint pages
// get their list tag back, otherwise `checkpoint list` would no longer show
// them. One block read + one index query (+ one page read only when the row
// points at another page). Returns an error/warning string or null.
async function restoreIndexRowForPage(page) {
  try {
    const blocks = await readAllBlocks(page.id);
    const { entity_id } = parseMarkers(blocks);
    if (!entity_id) return null;
    const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
      method: "POST",
      body: { filter: { property: "EntityId", rich_text: { equals: entity_id } }, page_size: 1 },
    });
    const row = data?.results?.[0];
    const ownerId = row ? notionRichTextToString(row.properties?.PageId?.rich_text || []) : "";
    if (ownerId && ownerId !== page.id) {
      let owner = null;
      try {
        owner = await notionRequest(`/pages/${ownerId}`);
      } catch (err) {
        if (!/\(404\)/.test(err.message)) throw err; // deleted owner = stale row
      }
      if (owner && owner.archived !== true && owner.in_trash !== true) {
        return `entity_id "${entity_id}" now belongs to another live page (${ownerId}), so its index row was not restored`;
      }
    }
    const tags = findCheckpointRange(blocks) ? [CHECKPOINT_INDEX_TAG] : [];
    if (ownerId === page.id && !tags.length) return null; // row already points here
    return await upsertIndexRow({ entity_id, page_id: page.id, url: page.url, tags, knownRowId: row ? row.id : null });
  } catch (err) {
    return err.message;
  }
}

// ---------------------------------------------------------------------------
// Shared create-page logic (2026-07-17, gap #6 -- see mem0 entity_id:
// madmcp-notion-connector-gaps-roadmap). Extracted out of notion_create_page's
// handler so notion_create_pages_batch can reuse the exact same dedup +
// marker + index-recording behavior per item, mirroring how mem/tools.js's
// mem0_add and mem0_add_batch share logic. Returns a plain result object
// instead of an MCP content block -- callers format the response.
// 2026-07-18: NOT a hard entity_id requirement -- forcing entity_id on
// every page would pollute the index with genuine scratch/one-off content
// (test pages, quick notes) that was never meant to be deduped or tracked,
// which defeats the index's purpose and doesn't match the same tradeoff
// mem0_add already makes (entity_id optional there too, for the same
// reason). Instead: require an EXPLICIT choice. Omitting entity_id AND
// one_off is the actual failure mode worth catching -- someone forgetting
// to track a thing that should be tracked -- so that case now throws
// instead of silently creating an untracked page. Passing one_off: true is
// the deliberate opt-out for real one-offs.
// Cross-instance duplicate backstop. The lock in doCreatePage covers callers
// that share a process, but Notion itself has no unique constraint,
// so two creates that still slip through (separate serverless instances)
// would each write an index row. After our own index write, look at every row
// for this entity_id; the OLDEST row wins deterministically for everyone. If
// ours isn't the winner we archive our page and row and report the winner,
// so the duplicate disappears instead of lingering. Best-effort: Notion query
// consistency is not guaranteed instant, so a miss here is possible but the
// next create for that entity_id is then caught by the dedup check.
async function reconcileEntityIndex({ entity_id, page_id }) {
  const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
    method: "POST",
    body: {
      filter: { property: "EntityId", rich_text: { equals: entity_id } },
      sorts: [{ timestamp: "created_time", direction: "ascending" }],
      page_size: 10,
    },
  });
  const rows = (data?.results || [])
    .map((r) => ({ rowId: r.id, pageId: (r.properties?.PageId?.rich_text || []).map((t) => t.plain_text || "").join("") }))
    .filter((r) => r.pageId);
  if (rows.length < 2) return null;
  const winner = rows[0];
  if (winner.pageId === page_id) return null;
  for (const row of rows.filter((r) => r.pageId === page_id)) {
    await notionRequest(`/pages/${row.rowId}`, { method: "PATCH", body: { archived: true } });
  }
  await notionRequest(`/pages/${page_id}`, { method: "PATCH", body: { archived: true } });
  const winnerPage = await notionRequest(`/pages/${winner.pageId}`);
  return { pageId: winner.pageId, url: winnerPage?.url, title: notionPageTitle(winnerPage || {}) };
}

// Public entry point. Entity-tracked creates run under a per-entity_id lock so
// the dedup check -> create -> index write sequence is atomic with respect to
// other creates for the same entity_id (concurrent tool calls, client retries).
export async function doCreatePage(args) {
  if (!args.entity_id) return doCreatePageUnlocked(args);
  return withLock(`notion-create:${args.entity_id}`, () => doCreatePageUnlocked(args));
}

// lean: skip the fuzzy-dedup and link-candidate searches (mem0 sync creates
// pages from titles only, where both would be noise and cost ~6+ calls).
async function doCreatePageUnlocked({ parent_id, parent_type, title, content, entity_id, status, relations, one_off, properties, awaitEmbed, lean, index_tags, skipEmbed }) {
  if (!entity_id && !one_off) {
    throw new Error(`Refusing to create "${title}" without a tracking decision -- pass either entity_id (if this represents an ongoing/stable thing that should be deduped and indexed) or one_off: true (if it's genuinely disposable, e.g. a scratch note or test page). This is a deliberate choice, not a bug -- see notion_create's entity_id and one_off param descriptions.`);
  }
  // See SLUG_LIKE_TITLE comment above -- this fires regardless of one_off,
  // since the observed bug happened with one_off both set and unset. A
  // title this shaped is almost never a real human-readable title.
  if (!entity_id && SLUG_LIKE_TITLE.test(title)) {
    throw new Error(`Refusing to create a page titled "${title}" -- this looks like an entity_id (lowercase, hyphen-separated, no spaces), not a human-readable title, and entity_id is unset. This is almost always a mistake: pass this exact string as entity_id instead, and give "title" an actual readable name (e.g. title: "Cloudflare Workers migration plan", entity_id: "${title}"). If "${title}" is genuinely, deliberately meant to be the literal page title, pass entity_id explicitly (it can be any string, including this same one) to confirm that's intentional -- entity_id is still required or one_off must be true per the check above.`);
  }
  if (entity_id) {
    const existing = await findPageByEntityId(entity_id);
    // An archived page does not own its entity_id: continue and let
    // upsertIndexRow below repoint the stale row at the new page.
    if (existing && !existing.archived) {
      return { skipped: true, entity_id, existingId: existing.pageId, existingTitle: existing.title, existingUrl: existing.url };
    }
  }

  // Phase 2 fuzzy-dedup check (2026-09-27 decision) -- catches near-
  // duplicate pages that exact-match entity_id dedup can't see (see the
  // Notion plan page for the confirmed real examples this targets: two
  // "Job Requirement: ... Liliana Model" pages, two "plan-madmcp-code-
  // graph-tool" pages). Best-effort and non-blocking: a hit is surfaced as
  // `possibleDuplicates` on the result for the caller to review, not a hard
  // block -- a false positive here would otherwise prevent creating a
  // legitimately new page over an unrelated semantic near-match. Only runs
  // for entity_id-tracked pages, matching exact-match dedup's own scope --
  // one_off pages have explicitly opted out of dedup entirely.
  // The two lookups are independent, so run them together.
  let possibleDuplicates = [];
  let linkCandidates = { strong: [], medium: [] };
  if (!lean) {
    const [dups, links] = await Promise.all([
      entity_id
        ? findSimilarPages([title, content].filter(Boolean).join("\n")).catch(() => [])
        : Promise.resolve([]),
      findLinkCandidates({ title, content }).catch(() => linkCandidates),
    ]);
    possibleDuplicates = dups;
    linkCandidates = links;
  }
  const explicitRelations = relations || [];
  const explicitTargets   = new Set(explicitRelations.map((r) => r.to_entity_id));
  const autoRelations = linkCandidates.strong
    .filter((c) => c.entity_id && c.entity_id !== entity_id && !explicitTargets.has(c.entity_id))
    .map((c) => ({ to_entity_id: c.entity_id, relation: "relates_to" }));
  const mergedRelations = [...explicitRelations, ...autoRelations];

  const parent         = parent_type === "database" ? { database_id: parent_id } : { page_id: parent_id };
  const pageProperties = parent_type === "database"
    ? { Name:  { title: chunkRichText(title) }, ...(properties || {}) }
    : { title: { title: chunkRichText(title) } };
  const markerBlocks   = buildMarkerBlocks({ entity_id, status });
  const relationBlocks = buildRelationBlocks(mergedRelations);
  const contentBlocks = content
    ? content.split("\n").filter(Boolean).map(textBlock)
    : [];
  const children = [...markerBlocks, ...relationBlocks, ...contentBlocks];

  // Notion's page-create endpoint rejects more than 100 children blocks in
  // a single call (live failure 2026-07-25: a long delegate_agent
  // transcript produced 199 blocks and got a 400 "body.children.length
  // should be <= 100"). Create the page with the first 100, then PATCH the
  // rest on afterward in further batches of <=100 -- same post-creation
  // append pattern appendChangelogEntry/replaceSyncedRange already use --
  // instead of silently truncating long content.
  const firstBatch = children.slice(0, 100);
  const remainingBatches = [];
  for (let i = 100; i < children.length; i += 100) {
    remainingBatches.push(children.slice(i, i + 100));
  }
  const data = await notionRequest("/pages", {
    method: "POST",
    body: { parent, properties: pageProperties, children: firstBatch },
  });

  // If a later batch fails (rate limit, network blip), the page ITSELF
  // still exists on Notion at this point -- letting the error propagate
  // immediately, before the index write below, would orphan it from the
  // dedup index. A retry with the same entity_id would then find nothing
  // and create a genuine duplicate page, exactly the failure mode the index
  // exists to prevent. So: capture the failure, still record the index
  // entry (the page really was created), then surface the partial-content
  // failure with the page's id/url so the caller can finish it via
  // notion_update_page instead of losing track of it.
  let batchError = null;
  for (const batch of remainingBatches) {
    try {
      await notionRequest(`/blocks/${data.id}/children`, { method: "PATCH", body: { children: batch } });
    } catch (err) {
      batchError = err;
      break;
    }
  }

  let indexError = null;
  if (entity_id) {
    // Upsert, not blind append: a stale row (its page was deleted outside
    // these tools) would otherwise sit next to a new row for the same
    // entity_id, and findPageByEntityId reads only the first match -- so it
    // could keep landing on the stale row and creating a new page every time.
    // Re-check right before writing: if another create for this entity_id
    // finished first and its page is live, we lost the race. Never overwrite
    // its index row -- archive our page and report theirs.
    let knownRowId;
    if (!batchError) {
      // One index query. Only when a row points at a DIFFERENT page do we pay
      // for the full liveness check (page GET).
      let rowPageId = "";
      try {
        const q = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
          method: "POST",
          body: { filter: { property: "EntityId", rich_text: { equals: entity_id } }, page_size: 1 },
        });
        const row = q?.results?.[0];
        knownRowId = row ? row.id : null;
        rowPageId = row ? (row.properties?.PageId?.rich_text || []).map((t) => t.plain_text || "").join("") : "";
      } catch {
        knownRowId = undefined; // lookup failed: let upsertIndexRow retry it
      }
      const winner = rowPageId && rowPageId !== data.id ? await findPageByEntityId(entity_id) : null;
      if (winner && !winner.archived && winner.pageId !== data.id) {
        await notionRequest(`/pages/${data.id}`, { method: "PATCH", body: { archived: true } });
        return { skipped: true, entity_id, existingId: winner.pageId, existingTitle: winner.title, existingUrl: winner.url };
      }
    }
    indexError = await upsertIndexRow({ entity_id, page_id: data.id, url: data.url, tags: [...new Set([...extractTags(content || ""), ...(index_tags || [])])], knownRowId });
    if (!indexError && !batchError) {
      try {
        const lost = await reconcileEntityIndex({ entity_id, page_id: data.id });
        if (lost) {
          return { skipped: true, entity_id, existingId: lost.pageId, existingTitle: lost.title, existingUrl: lost.url };
        }
      } catch (err) {
        console.warn(`[notion-create] duplicate reconciliation failed for "${entity_id}": ${err.message}`);
      }
    }
  }

  if (batchError) {
    throw new Error(
      `Page "${title}" was created (id: ${data.id}, url: ${data.url}) but is missing some content -- a later content batch failed: ${batchError.message}. ` +
      (entity_id
        ? `It IS recorded in the dedup index${indexError ? ` (though that index write also failed: ${indexError})` : ""}, so retrying notion_create with the same entity_id will find this page rather than creating a duplicate -- use notion_update (append_content) on id ${data.id} to add the missing content instead.`
        : `No entity_id was set, so there's no dedup protection -- check the page at the URL above before retrying, to avoid creating a duplicate, and use notion_update (append_content) on id ${data.id} to add the missing content.`)
    );
  }

  // Embed-on-write (Phase 2) -- awaited (2026-09-27 race-condition fix,
  // see triggerEmbedForPage's header comment): closes the window where a
  // later item in the same notion_create batch runs its fuzzy-dedup check
  // before this page's embedding has landed in Neon. This text is already
  // fully in hand here (unlike doUpdatePage, which has to re-read the
  // page), so no extra Notion round trip is needed to embed it -- the only
  // added cost is waiting on the worker+Gemini call itself.
  // skipEmbed: checkpoints are session notes, not search targets, and later saves never re-embed, so a vector written here would only go stale.
  if (!skipEmbed) await embedAfter(triggerNotionEmbed({ page_id: data.id, content: [title, content].filter(Boolean).join("\n") }), awaitEmbed);

  return { skipped: false, id: data.id, url: data.url, title, markerCount: markerBlocks.length, relationCount: relationBlocks.length, entity_id, status, indexError, linkCandidates, autoRelations, possibleDuplicates };
}

// Sequential batch runner, mimicking Promise.allSettled's per-item
// {status, value|reason} shape so callers don't need to change their
// result-formatting code. NOT run in parallel -- BUG FOUND 2026-07-17 live
// testing: notion_create_pages_batch originally used Promise.allSettled,
// which let two items sharing the same entity_id both pass
// findPageByEntityId's dedup check concurrently (neither had written its
// index entry yet when the other checked), creating two pages for one
// entity_id in a single batch call. Running strictly in order guarantees
// each item's dedup check sees every earlier item's completed index write.
// Trades batch throughput for correctness -- acceptable at this tool's
// scale (personal/small-team usage, not high-volume bulk import).
async function runSequentially(items, fn) {
  const results = [];
  for (const item of items) {
    try {
      const value = await fn(item);
      results.push({ status: "fulfilled", value });
    } catch (reason) {
      results.push({ status: "rejected", reason });
    }
  }
  return results;
}

// Max lazy-backfill embeds queued by one notion_find search.
const LAZY_EMBED_CAP = 2;
// Max content-only (semantic) hits added to one search; each costs a page read.
const CONTENT_HIT_CAP = 5;

const bareId = (id) => String(id || "").replace(/-/g, "");

// Entity Index rows are pages titled with an entity_id: bookkeeping, not results.
const isIndexRow = (r) => bareId(r.parent?.database_id) === bareId(NOTION_INDEX_DATABASE_ID);

function titleHasAllWords(title, query) {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const haystack = title.toLowerCase();
  return words.length > 0 && words.every((w) => haystack.includes(w));
}

// Pages found by content similarity that Notion's title search did not return.
// Best-effort: any failure is logged and yields fewer (or no) hits.
async function findContentHits(query, known) {
  try {
    const hits = await searchPagesByContent(query, { limit: CONTENT_HIT_CAP + known.size });
    const fresh = (hits || []).filter((h) => !known.has(bareId(h.pageId))).slice(0, CONTENT_HIT_CAP);
    const pages = await Promise.all(fresh.map(async (h) => {
      try {
        const page = await notionRequest(`/pages/${h.pageId}`);
        if (page.archived || page.in_trash || isIndexRow(page)) return null;
        console.log(`[notion-find] content hit ${h.pageId} distance=${h.distance}`);
        return { result: page, distance: h.distance };
      } catch (err) {
        console.warn(`[notion-find] content hit ${h.pageId} could not be read: ${err.message}`);
        return null;
      }
    }));
    return pages.filter(Boolean);
  } catch (err) {
    console.warn(`[notion-find] content search failed: ${err.message}`);
    return [];
  }
}

const EDITABLE_BLOCK_TYPES = ["paragraph", "heading_1", "heading_2", "heading_3", "bulleted_list_item", "numbered_list_item", "to_do"];

// ---------------------------------------------------------------------------
// Synced-range block replace (2026-07-18, mem0->Notion Sync Tool spec --
// see mem0 entity_id: mem0-notion-sync-tool-spec). See client.js's
// "Synced-range marker convention" comment for the marker format and why
// this exists (protecting manual edits from being clobbered by a re-sync).
// Pages are read in full (readAllBlocks paginates), so ranges past the first
// 100 blocks are found.
// Generic marker-range replace -- shared logic behind replaceSyncedRange
// (below) and replaceCheckpointRange (further down this file). Both
// maintain a marker-delimited block range (start marker carrying a
// timestamp / content / end marker) and, on a re-write, only ever touch
// blocks strictly between the two markers. They differ only in which
// marker convention they read/write (client.js's sync vs. checkpoint
// markers) and whether an unchanged timestamp should skip the write
// entirely (sync: yes, avoids no-op rewrite + changelog spam; checkpoint:
// no, a save is meant to reflect "now" and has no meaningful "already up
// to date" case) -- both differences are parameterized here rather than
// duplicating this whole read/delete/insert/patch sequence twice, which is
// what this codebase did until 2026-09-27.
async function replaceMarkerRange({ page_id, contentLines, timestamp, findRange, getTimestamp, buildRangeBlocks, buildStartText, skipIfUnchanged, blocks: preloaded }) {
  // preloaded: caller already read the page's blocks (saves one paginated read).
  const blocks = preloaded || await readAllBlocks(page_id);
  const range = findRange(blocks);

  if (!range) {
    const children = buildRangeBlocks({ timestamp, contentLines });
    await appendBlocks(page_id, children);
    return { action: "created", blockCount: children.length };
  }

  if (skipIfUnchanged && getTimestamp(range) === timestamp) {
    return { action: "skipped", reason: `already up to date (timestamp: ${timestamp})` };
  }

  // Insert the new content right after the start marker (Notion's `after`
  // cursor), then delete only the old blocks strictly between the markers --
  // never the markers themselves, never anything past the end marker -- then
  // bump the start marker's timestamp. Insert-first so a mid-way failure
  // can't leave the range empty. See swapRangeContent.
  const contentBlocks = (contentLines || []).filter(Boolean).map(textBlock);
  await swapRangeContent({ page_id, range, contentBlocks, startText: buildStartText(timestamp) });

  return { action: "updated", removed: range.innerBlockIds.length, added: contentBlocks.length, previousTimestamp: getTimestamp(range) };
}

// Thin wrapper over replaceMarkerRange above -- see its comment for the
// shared mechanics; this just supplies the sync-marker functions and the
// skip-if-unchanged behavior, and maps the generic previousTimestamp field
// back to previousSyncedAt for existing callers (notion_sync_content).
export async function replaceSyncedRange({ page_id, contentLines, synced_at, blocks }) {
  const result = await replaceMarkerRange({
    page_id, contentLines, timestamp: synced_at, blocks,
    findRange: findSyncRange,
    getTimestamp: (range) => range.synced_at,
    buildRangeBlocks: ({ timestamp, contentLines }) => buildSyncRangeBlocks({ synced_at: timestamp, contentLines }),
    buildStartText: buildSyncStartText,
    skipIfUnchanged: true,
  });
  return result.action === "updated" ? { ...result, previousSyncedAt: result.previousTimestamp } : result;
}

// Best-effort changelog append (gap #4) -- swallows its own errors rather
// than throwing, since a failed history write shouldn't roll back or block
// an otherwise-successful page update. Returns an error string (for the
// caller to optionally surface) or null on success.
async function appendChangelogEntry(page_id, summary) {
  if (!NOTION_CHANGELOG_ENABLED) return null;
  try {
    await notionRequest(`/blocks/${page_id}/children`, {
      method: "PATCH",
      body: { children: [{
        object: "block", type: "paragraph",
        paragraph: { rich_text: chunkRichText(buildChangelogEntryText(summary)) },
      }] },
    });
    return null;
  } catch (err) {
    return err.message;
  }
}

// ---------------------------------------------------------------------------
// Shared update-page logic (2026-07-17, gap #6 -- mirrors doCreatePage above).
// Extracted out of notion_update_page's handler so notion_update_pages_batch
// can reuse the exact same title/append_content/archived/replacements/status
// behavior per item. Returns an array of result strings on success, or
// THROWS on any abort condition (ambiguous/missing replacement match,
// unsupported block type) -- the single-item tool catches this to preserve
// its existing isError response shape; the batch tool lets Promise.allSettled
// catch it per item, same pattern as mem/tools.js.
// Blocks block_edits must never delete or overwrite: the entity_id / status
// markers, relation lines, changelog entries, the commit-log marker, and
// everything inside a mem0 sync range (start marker through end marker).
function protectedBlockIds(blocks) {
  const ids = new Set();
  const markers = parseMarkers(blocks);
  if (markers.entityBlockId) ids.add(markers.entityBlockId);
  if (markers.statusBlockId) ids.add(markers.statusBlockId);
  for (const r of parseRelationBlocks(blocks)) ids.add(r.blockId);
  for (const b of blocks) {
    if (b.type !== "paragraph") continue;
    const text = notionBlockPlainText(b);
    if (isChangelogEntryText(text) || isCommitLogMarkerText(text)) ids.add(b.id);
  }
  const sync = findSyncRange(blocks);
  if (sync) {
    let inside = false;
    for (const b of blocks) {
      if (b.id === sync.startBlockId) inside = true;
      if (inside) ids.add(b.id);
      if (b.id === sync.endBlockId) inside = false;
    }
  }
  return ids;
}

// One block_edits item: { start, end?, content? } over the page's top-level
// blocks (numbers count every top-level block from the top, markers included;
// prefixes match the block's plain text). Insert-first, delete-after (same
// order as swapRangeContent): the new blocks go in right after the LAST block
// of the range, then the old ones are deleted, so a failure midway can't leave
// a gap. New content is written as plain paragraphs, one per line; omit
// content to just delete. Nested children of a deleted block go with it.
async function applyBlockEdit(page_id, { start, end, content }, n) {
  const fail = (msg, cause) => new Error(`Block edit #${n} aborted, nothing further written — ${msg}`, cause ? { cause } : undefined);
  const blocks = await readAllBlocks(page_id);
  if (findCheckpointRange(blocks)) {
    throw fail("this page holds a checkpoint; use the checkpoint tool's replace_block / delete_block instead.");
  }
  let range;
  try {
    range = resolveRange(blocks.map(notionBlockPlainText), start, end);
  } catch (err) {
    throw fail(err.message, err);
  }
  const targets = blocks.slice(range.start, range.end + 1);
  const guarded = protectedBlockIds(blocks);
  const blocker = targets.find((b) => guarded.has(b.id) || b.type === "child_page" || b.type === "child_database");
  if (blocker) {
    const what = blocker.type === "paragraph" ? "a marker, relation or changelog" : `a ${blocker.type}`;
    throw fail(`block ${blocks.indexOf(blocker) + 1} is ${what} block and can't be changed this way (use status/entity_id/relations for markers, and archive subpages directly).`);
  }
  const newBlocks = contentToLines(content).map(textBlock);
  if (newBlocks.length) await appendBlocks(page_id, newBlocks, { after: targets[targets.length - 1].id });
  const failed = await deleteBlocks(targets.map((b) => b.id));
  if (failed.length) {
    throw new Error(`Block edit #${n}: ${newBlocks.length} new block(s) were written, but ${failed.length} of ${targets.length} old block(s) could not be deleted (${failed[0].error}). Old and new content may both be on the page -- retry to finish.`);
  }
  const span = range.start === range.end ? `block ${range.start + 1}` : `blocks ${range.start + 1}-${range.end + 1}`;
  const nested = targets.some((b) => b.has_children) ? " Nested child blocks were removed with them." : "";
  return `${newBlocks.length ? "Replaced" : "Deleted"} ${span} (${targets.length} removed, ${newBlocks.length} added).${nested}`;
}

export async function doUpdatePage(args) {
  const results = [];
  try {
    return await doUpdatePageInner(args, results);
  } catch (err) {
    // Edits are applied one by one, so a later failure must not hide what was
    // already written.
    if (results.length && err instanceof Error) err.message += ` Already applied before the failure: ${results.join("; ")}`;
    throw err;
  }
}

async function doUpdatePageInner({ page_id, title, append_content, archived, replacements, status, entity_id, relations, properties, content_updates, replace_content, append_markdown, allow_deleting_content, block_edits, awaitEmbed }, results) {
  // Unarchive (or a title-only change) runs first, same as before -- this
  // leaves the page editable for any block-level edits below. Archiving
  // (archived: true) is deliberately NOT handled here -- see the bottom of
  // this function for why it's deferred to run last.
  if (title !== undefined || archived === false || (properties !== undefined && archived !== true)) {
    const body = {};
    if (archived !== undefined) body.archived = archived;
    const propUpdates = {};
    if (title      !== undefined) propUpdates.title = { title: chunkRichText(title) };
    if (properties !== undefined) Object.assign(propUpdates, properties);
    if (Object.keys(propUpdates).length) body.properties = propUpdates;
    const data = await notionRequest(`/pages/${page_id}`, { method: "PATCH", body });
    results.push(`Updated page "${notionPageTitle(data)}" (ID: ${data.id}).`);
    if (archived === false) {
      const restoreError = await restoreIndexRowForPage(data);
      if (restoreError) results.push(`(\u26a0\ufe0f index row not restored: ${restoreError})`);
    }
  }
  if (append_content) {
    const children = append_content.split("\n").filter(Boolean).map(textBlock);
    await appendBlocks(page_id, children);
    results.push(`Appended ${children.length} paragraph(s) to page.`);
  }
  if (replacements?.length) {
    const blocks = await readAllBlocks(page_id);
    for (const { find, replace } of replacements) {
      const matches = blocks.filter((b) => notionBlockPlainText(b) === find);
      const trunc = (s) => s.slice(0, 60) + (s.length > 60 ? "…" : "");
      if (matches.length === 0) {
        throw new Error(`Update aborted, nothing further written — "${trunc(find)}" was not found among this page's top-level blocks. It may be nested inside a toggle/column, or only be part of a longer block -- use content_updates (substring search/replace, sees nested blocks) instead.`);
      }
      if (matches.length > 1) {
        throw new Error(`Update aborted, nothing further written — "${trunc(find)}" matches ${matches.length} blocks, but must be unique. "find" is matched against whole blocks, so surrounding context won't help -- use content_updates with a longer old_str (or replace_all_matches) instead.`);
      }
      const block = matches[0];
      const type  = block.type;
      if (!EDITABLE_BLOCK_TYPES.includes(type)) {
        throw new Error(`Update aborted, nothing further written — matched block is type "${type}", which notion_update can't edit in place yet (supported: ${EDITABLE_BLOCK_TYPES.join(", ")}).`);
      }
      const patchBody = { [type]: { rich_text: chunkRichText(replace) } };
      if (type === "to_do") patchBody[type].checked = block.to_do?.checked ?? false;
      await notionRequest(`/blocks/${block.id}`, { method: "PATCH", body: patchBody });
      results.push(`Replaced block ("${trunc(find)}" → "${trunc(replace)}").`);
    }
  }
  // Anchor-based block edits (2026-11-21): delete or overwrite top-level
  // blocks by number / text prefix, without quoting their exact text. Applied
  // one by one, each against a fresh read of the page, so later edits see the
  // numbering left by earlier ones.
  if (block_edits?.length) {
    for (const [i, be] of block_edits.entries()) {
      results.push(await applyBlockEdit(page_id, be, i + 1));
    }
  }
  // Markdown-based content edits (Notion-Version 2026-03-11). Unlike
  // `replacements` these match substrings anywhere on the page (nested blocks,
  // code, callouts included), keep inline formatting and accept markdown.
  if (replace_content !== undefined) {
    let current = "";
    try { current = (await fetchPageMarkdown(page_id))?.markdown || ""; } catch { /* nothing to preserve */ }
    const next = withPreservedMarkers(replace_content, current);
    const r = await patchPageMarkdown(page_id, { type: "replace_content", replace_content: { new_str: next, ...(allow_deleting_content ? { allow_deleting_content: true } : {}) } });
    results.push(`Replaced page content (${replace_content.length} chars; entity_id/status/relation lines preserved)${r.truncated ? " -- page is very large, Notion reports truncation" : ""}.`);
  }
  if (content_updates?.length) {
    await patchPageMarkdown(page_id, {
      type: "update_content",
      update_content: {
        content_updates: content_updates.map(({ old_str, new_str, replace_all_matches }) => ({ old_str, new_str, ...(replace_all_matches ? { replace_all_matches: true } : {}) })),
        ...(allow_deleting_content ? { allow_deleting_content: true } : {}),
      },
    });
    results.push(`Applied ${content_updates.length} search-and-replace edit(s).`);
  }
  if (append_markdown) {
    await patchPageMarkdown(page_id, { type: "insert_content", insert_content: { content: append_markdown, position: { type: "end" } } });
    results.push(`Appended markdown content (${append_markdown.length} chars).`);
  }
  // status, entity_id and relations each need the page's full block list. One
  // read serves all three: none of them changes what the next one looks for
  // (status marker / entity_id marker / relation lines are separate blocks),
  // and every content edit above has already finished by now.
  let markerBlocks;
  const getMarkerBlocks = async () => (markerBlocks ??= await readAllBlocks(page_id));
  if (status !== undefined) {
    // Read ALL blocks: a status marker appended at the end of a long page sits
    // past the first 100, and missing it would add a duplicate marker each time.
    const markers = parseMarkers(await getMarkerBlocks());
    if (markers.statusBlockId) {
      await notionRequest(`/blocks/${markers.statusBlockId}`, {
        method: "PATCH",
        body: statusMarkerBlock(status),
      });
      results.push(`Status updated to "${status}" (was "${markers.status}").`);
    } else {
      await notionRequest(`/blocks/${page_id}/children`, { method: "PATCH", body: { children: [statusMarkerBlock(status)] } });
      results.push(`Status marker added: "${status}" (page had none before).`);
    }
  }
  // entity_id (bug fix 2026-08-07, see doCreatePage/findPageByEntityId --
  // this is the missing counterpart to that: a supported way to CORRECT an
  // entity_id after creation that keeps the marker block and the Entity
  // Index database in sync, instead of a caller hand-editing the marker via
  // `replacements` and silently leaving the index stale/pointing nowhere.
  // Same marker-block-in-place pattern as `status` above.
  if (entity_id !== undefined) {
    const markers = parseMarkers(await getMarkerBlocks());
    const previousEntityId = markers.entity_id;
    if (markers.entityBlockId) {
      await notionRequest(`/blocks/${markers.entityBlockId}`, { method: "PATCH", body: { paragraph: entityMarkerBlock(entity_id).paragraph } });
    } else {
      await notionRequest(`/blocks/${page_id}/children`, { method: "PATCH", body: { children: [entityMarkerBlock(entity_id)] } });
    }
    // Re-fetch the page for its (stable) url -- appendIndexEntry needs it
    // and none of the branches above are guaranteed to have fetched it.
    const page = await notionRequest(`/pages/${page_id}`);
    // Audit fix N1: upsert -- updates the existing index row for this
    // entity_id if there is one instead of always POSTing a duplicate row.
    const indexError = await upsertIndexRow({ entity_id, page_id, url: page.url, tags: [] });
    // NOTE: this does not delete/update the OLD entity_id's index row (if
    // any) -- best-effort, same tradeoff appendIndexEntry's own callers
    // already accept elsewhere in this file. The old row still resolves
    // lookups made against the old (now-wrong) entity_id to this page,
    // which is stale but not actively harmful; the bug this fixes is
    // specifically that lookups against the CORRECTED entity_id were
    // failing, and those now succeed immediately since appendIndexEntry
    // writes synchronously before this call returns.
    results.push(
      `Entity ID updated to "${entity_id}"${previousEntityId ? ` (was "${previousEntityId}")` : " (page had none before)"}.` +
      (indexError ? ` \u26a0\ufe0f index write failed: ${indexError} -- relation lookups against "${entity_id}" may still report dangling until this is retried.` : "")
    );
  }
  // relations REPLACES the existing set whole (not merged), same contract as
  // mem0_update's relations param. Requires reading current blocks to find
  // the existing relation blocks to remove -- reuses blocksData if a
  // replacements/status branch above already fetched it, to avoid a
  // redundant call.
  if (relations !== undefined) {
    // Read ALL blocks: replaced relation blocks are appended at the end of
    // the page, so on a long page they sit past the first 100 (audit fix N4).
    const existingRelations = parseRelationBlocks(await getMarkerBlocks());
    // Bounded-concurrency deletes (the throttle now lets calls overlap); a
    // block that is already gone counts as deleted.
    const failedDeletes = await deleteBlocks(existingRelations.map((r) => r.blockId));
    if (failedDeletes.length) {
      throw new Error(`Relations not replaced, nothing added: ${failedDeletes.length} of ${existingRelations.length} existing relation block(s) could not be deleted (${failedDeletes[0].error}).`);
    }
    const newBlocks = buildRelationBlocks(relations);
    if (newBlocks.length) {
      await appendBlocks(page_id, newBlocks);
    }
    results.push(`Relations replaced: ${existingRelations.length} removed, ${newBlocks.length} added.`);
  }
  // Archiving (archived: true) runs LAST, after append_content/
  // replacements/status/relations have all completed above -- confirmed via
  // live testing 2026-07-23 that Notion rejects block-level edits on an
  // already-archived page ("Can't edit block that is archived"), so doing
  // this step first (as the old code did, bundled with title) let the
  // archive silently succeed while a later block edit in the same call
  // threw, producing a confusing partial-success-then-error result. Title
  // is included here too if it wasn't already applied above, so a single
  // call with {title, archived: true} still sets both in one PATCH.
  if (archived === true) {
    const body = { archived: true };
    const propUpdates = {};
    if (title      !== undefined) propUpdates.title = { title: chunkRichText(title) };
    if (properties !== undefined) Object.assign(propUpdates, properties);
    if (Object.keys(propUpdates).length) body.properties = propUpdates;
    const data = await notionRequest(`/pages/${page_id}`, { method: "PATCH", body });
    results.push(`Updated page "${notionPageTitle(data)}" (ID: ${data.id}).`);
    // Keep the Entity Index in sync: archive any row pointing at this page.
    const { count, error } = await archiveIndexRowsForPage(data.id);
    if (error) results.push(`(\u26a0\ufe0f index row not archived: ${error} -- re-creating this entity_id is still safe, but run an index cleanup)`);
    else if (count) results.push(`Archived ${count} index row${count === 1 ? "" : "s"}.`);
  }
  // Skip the changelog write when this call archived the page -- Notion
  // rejects block edits on an already-archived page ("Can't edit block that
  // is archived"), confirmed via live testing 2026-07-17. Unarchiving
  // (archived: false) is fine since the page is editable again by then.
  if (results.length && archived !== true) {
    const changelogError = await appendChangelogEntry(page_id, results.join("; "));
    if (changelogError) results.push(`(\u26a0\ufe0f changelog entry not recorded: ${changelogError})`);
  }
  // Embed-on-write (Phase 2) -- awaited (see triggerEmbedForPage's header
  // comment re: the 2026-09-27 race-condition fix), so callers that chain
  // an update immediately before a dedup-sensitive create in the same
  // batch see this embedding already landed. Skipped when archiving (the
  // page is no longer relevant to search/dedup) or when nothing actually
  // changed (results is empty).
  if (results.length && archived !== true) {
    await embedAfter(triggerEmbedForPage(page_id), awaitEmbed);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Checkpoint range replace -- mirrors replaceSyncedRange below, but reads/
// writes the checkpoint markers (client.js's findCheckpointRange /
// buildCheckpointStartText) instead of the mem0 sync markers. Kept as its
// own function rather than parameterizing replaceSyncedRange, since the two
// callers (mem0 sync vs. checkpoint save) have historically diverged in
// small ways and mem0-specific skip/logging behavior in replaceSyncedRange
// shouldn't silently start applying to checkpoint saves or vice versa.
export async function replaceCheckpointRange({ page_id, contentLines, updated_at, blocks: prefetched }) {
  const blocks = prefetched ?? await readAllBlocks(page_id);
  const range = findCheckpointRange(blocks);

  if (!range) {
    const children = buildCheckpointRangeBlocks({ updated_at, contentLines });
    await appendBlocks(page_id, children);
    return { action: "created", blockCount: children.length };
  }

  // Unlike replaceSyncedRange, always overwrite -- a checkpoint save is
  // meant to reflect "now", so there's no meaningful "already up to date"
  // skip case the way there is for a mem0 memory that hasn't changed.
  // Insert-first, delete-after (see swapRangeContent): a failure midway must
  // not wipe the saved checkpoint.
  const lines = (contentLines || []).filter(Boolean);
  const startText = buildCheckpointStartText(updated_at);
  const diff = await diffRangeContent({ page_id, range, blocks, newLines: lines, startText });
  if (!diff) {
    // Range holds non-paragraph blocks (hand-edited): full replace.
    await swapRangeContent({ page_id, range, contentBlocks: lines.map(textBlock), startText });
  }

  return { action: "updated", removed: range.innerBlockIds.length, added: lines.length, previousUpdatedAt: range.updated_at, ...(diff ? { diff } : {}) };
}

// ---------------------------------------------------------------------------
// Checkpoint helper (Notion Session Checkpoint Tool - REVISION 3, 2026-09-04
// -- switched off the mem0 sync markers, which wrote confusing/inaccurate
// "SYNCED FROM MEM0" text on every checkpoint save even though this tool has
// nothing to do with mem0. See client.js's checkpoint marker convention.
// ---------------------------------------------------------------------------
// Reads just the saved notes (no commit log) for a checkpoint key.
// Returns null when the key has no page / no checkpoint range.
async function readCheckpointNotesWithPage(key) {
  const existing = await findPageByEntityId(key);
  if (!existing || existing.archived) return null;
  const blocks = await readAllBlocks(existing.pageId);
  const range = findCheckpointRange(blocks);
  if (!range) return null;
  const blockMap = new Map(blocks.map((b) => [b.id, b]));
  const innerBlocks = range.innerBlockIds.map((id) => blockMap.get(id)).filter(Boolean);
  // `plain` is false when anything other than a plain paragraph sits inside the
  // checkpoint range (e.g. a hand-edited heading or list), so callers that
  // round-trip the text (edit) can refuse instead of flattening those blocks.
  const plain = innerBlocks.every((b) => b.type === "paragraph");
  return { pageId: existing.pageId, url: existing.url, blocks, text: notionBlocksToText(innerBlocks), plain };
}

async function readCheckpointNotes(key) {
  const found = await readCheckpointNotesWithPage(key);
  return found ? found.text : null;
}

// Retires a parked checkpoint after a successful unpark, so unpark is a MOVE
// rather than a copy (2026-10-17): archives the parked page and its Entity
// Index row. Never throws -- the restore already succeeded, so a failure here
// only produces a warning in the result text. Safety rails:
//  - if the parked key and the destination key live on the SAME page, nothing
//    is archived (that page now holds the active notes);
//  - if another key's index row also points at the parked page, only this
//    key's row is archived and the page is kept for the other key.
async function retireParkedKey(key, destKey) {
  try {
    const src = await findPageByEntityId(key);
    if (!src || src.archived) return "Parked copy was already gone.";
    const dest = await findPageByEntityId(destKey);
    if (dest && !dest.archived && dest.pageId === src.pageId) {
      return `Parked copy not archived: "${key}" and "${destKey}" share one page.`;
    }
    const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
      method: "POST",
      body: { filter: { property: "PageId", rich_text: { equals: src.pageId } }, page_size: 20 },
    });
    const rows = data?.results || [];
    const entityOf = (row) => notionRichTextToString(row.properties?.EntityId?.rich_text || []);
    const ownRows = rows.filter((r) => entityOf(r) === key);
    const sharedWith = [...new Set(rows.map(entityOf).filter((e) => e && e !== key))];
    // Page first, then its row(s) -- same order as doUpdatePage's archive path.
    if (!sharedWith.length) {
      await notionRequest(`/pages/${src.pageId}`, { method: "PATCH", body: { archived: true } });
    }
    for (const row of ownRows) {
      await notionRequest(`/pages/${row.id}`, { method: "PATCH", body: { archived: true } });
    }
    if (sharedWith.length) {
      return `Parked key "${key}" removed from the index; its page is shared with ${sharedWith.join(", ")}, so the page was kept.`;
    }
    return `Parked copy "${key}" archived (page and index row).`;
  } catch (err) {
    return `⚠️ Restored, but the parked copy could not be archived: ${err.message}`;
  }
}

// Lists every checkpoint with ONE filtered Entity Index query (was: read the
// parent page's children, then one block read per child page). Checkpoint
// saves tag their index row with CHECKPOINT_INDEX_TAG; rows created before the
// tag existed must be tagged once (backfill) or they are not listed.
// Returns { found: [{ key, id }], skipped } (skipped is always 0 now; kept for
// the caller's output format).
export const CHECKPOINT_INDEX_TAG = "madmcp-checkpoint";

async function listCheckpointPages() {
  const found = [];
  let cursor;
  for (let page = 0; page < 10; page++) {
    const body = {
      filter: { property: "Tags", multi_select: { contains: CHECKPOINT_INDEX_TAG } },
      page_size: 100,
    };
    if (cursor) body.start_cursor = cursor;
    const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, { method: "POST", body });
    for (const row of data?.results || []) {
      const key = notionRichTextToString(row.properties?.EntityId?.rich_text || []);
      const id = notionRichTextToString(row.properties?.PageId?.rich_text || []);
      if (key && id) found.push({ key, id });
    }
    if (!data?.has_more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }
  // The default checkpoint first, then the rest by name.
  found.sort((a, b) => (a.key === "checkpoint-latest" ? -1 : b.key === "checkpoint-latest" ? 1 : a.key.localeCompare(b.key)));
  return { found, skipped: 0 };
}

// `pre` (internal, same-key save only): { pageId, url, blocks } already read by the
// caller, so the save skips its own page lookup and block read.
// Todo actions (todo_add / todo_done / todo_doing / todo_list / todo_clear):
// todos are lines inside the checkpoint notes (see todo.js). Each action reads
// the notes, edits the lines and writes back through the normal save path.
async function doTodo({ action, notes, key, ids }) {
  const current = await readCheckpointNotesWithPage(key);
  if (current === null) {
    if (action !== "todo_add") return `No checkpoint found for key "${key}"; no todos.`;
    const { lines, ids: newIds } = addTodos([], contentToLines(notes));
    await doCheckpointUnlocked({ action: "save", notes: lines.join("\n"), key });
    return `Added ${newIds.map((i) => `#${i}`).join(", ")} (created "${key}").`;
  }
  if (!current.plain) {
    throw new Error(`${action}: the notes of "${key}" contain blocks other than plain paragraphs (edited by hand?), so a text edit could flatten them. Use 'save' to rewrite them in full.`);
  }
  const lines = current.text ? current.text.split("\n") : [];
  if (action === "todo_list") {
    const open = listOpenTodos(lines);
    return open.length ? open.join("\n") : "No open todos.";
  }
  let result;
  let msg;
  if (action === "todo_add") {
    const r = addTodos(lines, contentToLines(notes));
    result = r.lines;
    msg = `Added ${r.ids.map((i) => `#${i}`).join(", ")}.`;
  } else if (action === "todo_done" || action === "todo_doing") {
    const label = action === "todo_done" ? "Done" : "Doing";
    const r = setTodoState(lines, ids, action === "todo_done" ? "done" : "doing");
    const tag = (arr) => arr.map((i) => `#${i}`).join(", ");
    const notes = [
      r.unchanged.length ? `Already ${label.toLowerCase()}: ${tag(r.unchanged)}.` : "",
      r.missing.length ? `Not found: ${tag(r.missing)}.` : "",
    ].filter(Boolean).join(" ");
    if (!r.changed.length) {
      if (r.unchanged.length) return `${notes} ${openTodoCount(lines)} open.`;
      throw new Error(`${action}: no todo with id ${tag(r.missing)}; nothing written.`);
    }
    result = r.lines;
    const shown = r.changed.map((i) => `#${i}${r.reopened.includes(i) ? " (reopened)" : ""}`).join(", ");
    msg = `${label}: ${shown}.${notes ? ` ${notes}` : ""}`;
  } else {
    const r = clearDoneTodos(lines);
    if (!r.removed) return "No done todos to clear.";
    result = r.lines;
    msg = `Cleared ${r.removed} done todo${r.removed === 1 ? "" : "s"}.`;
  }
  await doCheckpointUnlocked({ action: "save", notes: result.join("\n"), key, pre: current });
  return `${msg} ${openTodoCount(result)} open.`;
}

// Every checkpoint action except `list` runs under a per-key lock, so two
// parallel edit/append/todo/save calls on one key can't read the same notes and
// overwrite each other, or patch blocks the other just deleted. park/unpark
// touch two keys: both are locked, always in sorted order (no deadlock). The
// lock is not reentrant, so the actions below call doCheckpointUnlocked
// internally (a nested doCheckpoint would wait on its own lock forever).
export async function doCheckpoint(args) {
  if (args?.action === "list") return doCheckpointUnlocked(args);
  const keys = new Set([args?.key || "checkpoint-latest"]);
  if (args?.action === "park" && args.to) keys.add(args.to);
  if (args?.action === "unpark") keys.add("checkpoint-latest");
  const ordered = [...keys].sort();
  const run = (i) => (i === ordered.length
    ? doCheckpointUnlocked(args)
    : withLock(`checkpoint:${ordered[i]}`, () => run(i + 1)));
  return run(0);
}

async function doCheckpointUnlocked({ action, notes, key = "checkpoint-latest", to, edits, start, end, ids, overwrite, pre, _retried }) {
  if (typeof action === "string" && action.startsWith("todo_")) {
    if (!["todo_add", "todo_done", "todo_doing", "todo_list", "todo_clear"].includes(action)) {
      throw new Error(`Invalid checkpoint action: "${action}".`);
    }
    return doTodo({ action, notes, key, ids });
  }
  if (action === "list") {
    const { found, skipped } = await listCheckpointPages();
    const skippedNote = skipped ? `\n(${skipped} page${skipped === 1 ? "" : "s"} could not be read and ${skipped === 1 ? "was" : "were"} skipped.)` : "";
    if (!found.length) return `No checkpoints found.${skippedNote}`;
    return `Checkpoints (${found.length}):\n${found.map((c) => `${c.key} \u2014 ${c.id}`).join("\n")}${skippedNote}`;
  }
  if (action === "edit") {
    // Small targeted edits to the saved notes of `key` (2026-10-27). Each edit
    // is a literal find/replace on the notes text; an empty/omitted `replace`
    // deletes the matched text (a line that ends up empty is dropped by save).
    // Without replace_all, `find` must match exactly once. Edits are applied in
    // memory, in order, so any failure aborts BEFORE anything is written; the
    // result is then written back through the normal save path, which only ever
    // touches the notes between the markers (markers and commit log untouched).
    if (!Array.isArray(edits) || !edits.length) {
      throw new Error("edit requires 'edits' (a non-empty array of { find, replace, replace_all }).");
    }
    const current = await readCheckpointNotesWithPage(key);
    if (current === null) return `No checkpoint found for key "${key}"; nothing edited.`;
    if (!current.plain) {
      throw new Error(`edit: the notes of "${key}" contain blocks other than plain paragraphs (edited by hand?), so a text edit could flatten them. Use 'save' to rewrite them in full.`);
    }
    const trunc = (s) => s.slice(0, 60) + (s.length > 60 ? "…" : "");
    let text = current.text;
    let replaced = 0;
    let deleted = 0;
    for (const [i, e] of edits.entries()) {
      const n = i + 1;
      const find = e?.find;
      if (typeof find !== "string" || !find) throw new Error(`Edit aborted, nothing written — edit #${n}: 'find' must be a non-empty string.`);
      const replace = e.replace ?? "";
      if (typeof replace !== "string") throw new Error(`Edit aborted, nothing written — edit #${n}: 'replace' must be a string.`);
      const count = text.split(find).length - 1;
      if (count === 0) {
        throw new Error(`Edit aborted, nothing written — edit #${n}: "${trunc(find)}" was not found in the notes of "${key}".`);
      }
      if (count > 1 && !e.replace_all) {
        throw new Error(`Edit aborted, nothing written — edit #${n}: "${trunc(find)}" matches ${count} places in the notes of "${key}". Make 'find' longer so it is unique, or set replace_all.`);
      }
      // Function replacer / split-join: '$&' and friends in `replace` stay literal.
      text = e.replace_all ? text.split(find).join(replace) : text.replace(find, () => replace);
      if (replace === "") deleted += e.replace_all ? count : 1;
      else replaced += e.replace_all ? count : 1;
    }
    if (text === current.text) return `Edit made no change to "${key}"; nothing written.`;
    const saved = await doCheckpointUnlocked({ action: "save", notes: text, key, pre: current });
    return `Edited "${key}": ${replaced} replacement${replaced === 1 ? "" : "s"}, ${deleted} deletion${deleted === 1 ? "" : "s"}.\n${saved}`;
  }
  if (action === "replace_block" || action === "delete_block") {
    // Overwrite or delete a range of lines by ANCHOR (2026-11-21), so the caller
    // doesn't have to resend the exact text that `edit` needs (token cost, and
    // a typo aborts the whole edit). `start`/`end` are a 1-based line number
    // (counting the saved notes only, not the commit log) or a unique prefix of
    // a line; `end` defaults to `start`. replace_block writes `notes` over the
    // range, delete_block removes it. Same guards as edit/append: refuses a
    // range holding non-paragraph blocks, any failure writes nothing, and the
    // result goes back through the normal save path so markers and the commit
    // log are never touched. Anchor logic lives in block_range.js.
    if (start === undefined || start === null || start === "") {
      throw new Error(`${action} requires 'start' (a 1-based line number, or a unique prefix of the first line to change).`);
    }
    if (action === "replace_block" && (typeof notes !== "string" || !notes.trim())) {
      throw new Error("replace_block requires 'notes' (the replacement text). To remove lines, use delete_block.");
    }
    const current = await readCheckpointNotesWithPage(key);
    if (current === null) return `No checkpoint found for key "${key}"; nothing changed.`;
    if (!current.plain) {
      throw new Error(`${action}: the notes of "${key}" contain blocks other than plain paragraphs (edited by hand?), so a text edit could flatten them. Use 'save' to rewrite them in full.`);
    }
    let edit;
    try {
      edit = applyLineEdit(current.text ? current.text.split("\n") : [], { start, end, content: action === "replace_block" ? notes : "" });
    } catch (err) {
      throw new Error(`${action} aborted, nothing written — ${err.message}`, { cause: err });
    }
    const saved = await doCheckpointUnlocked({ action: "save", notes: edit.lines.join("\n"), key, pre: current });
    const span = edit.from === edit.to ? `line ${edit.from}` : `lines ${edit.from}-${edit.to}`;
    return `${action === "delete_block" ? "Deleted" : "Replaced"} ${span} of "${key}" (${edit.removed} removed, ${edit.added} added).\n${saved}`;
  }
  if (action === "append") {
    // Adds `notes` as new line(s) at the end of the saved notes of `key`
    // (2026-10-28), without resending the rest. Reads the current notes, joins
    // the new text on, and writes the result back through the normal save path,
    // so only the notes between the markers are touched (markers and commit log
    // untouched). Same guard as edit: refuses if the range holds blocks other
    // than plain paragraphs, which a text round-trip would flatten.
    if (typeof notes !== "string" || !notes.trim()) {
      throw new Error("append requires 'notes' (the text to add to the end of the saved notes).");
    }
    const current = await readCheckpointNotesWithPage(key);
    if (current === null) return `No checkpoint found for key "${key}"; nothing appended. Use 'save' to create it.`;
    if (!current.plain) {
      throw new Error(`append: the notes of "${key}" contain blocks other than plain paragraphs (edited by hand?), so a text append could flatten them. Use 'save' to rewrite them in full.`);
    }
    const text = current.text.trim() ? `${current.text}\n${notes}` : notes;
    const added = notes.split("\n").filter(Boolean).length;
    const saved = await doCheckpointUnlocked({ action: "save", notes: text, key, pre: current });
    return `Appended ${added} line${added === 1 ? "" : "s"} to "${key}".\n${saved}`;
  }
  if (action === "park") {
    // Copy the notes under `key` (default: the active checkpoint-latest) to the
    // key given in `to`. Parking checkpoint-latest also BLANKS it afterwards
    // (2026-10-17), so a fresh session starts clean; any other source key is
    // left untouched. The blanking only happens after the copy succeeded, and
    // is skipped if `to` turns out to share a page with the source.
    if (!to || !to.trim()) throw new Error("park requires 'to' (the key to park the notes under, e.g. \"checkpoint2\").");
    if (to === key) throw new Error(`park: 'to' must differ from the source key ("${key}").`);
    const source = await readCheckpointNotesWithPage(key);
    if (source === null) return `No checkpoint found for key "${key}"; nothing parked.`;
    // Refuse to silently replace notes already saved under `to` (audit #5).
    const target = await readCheckpointNotesWithPage(to);
    if (target && target.pageId !== source.pageId && target.text.trim() && target.text !== source.text && !overwrite) {
      throw new Error(`park: "${to}" already has notes; nothing parked. Pass overwrite: true to replace them, or pick another 'to'.`);
    }
    const saved = await doCheckpointUnlocked({ action: "save", notes: source.text, key: to });
    if (key !== "checkpoint-latest") {
      return `Parked "${key}" -> "${to}". Source left untouched.\n${saved}`;
    }
    try {
      const target = await findPageByEntityId(to);
      if (target && !target.archived && target.pageId === source.pageId) {
        return `Parked "${key}" -> "${to}", but "${key}" was NOT blanked: both keys share one page.\n${saved}`;
      }
      await replaceCheckpointRange({ page_id: source.pageId, contentLines: [], updated_at: new Date().toISOString() });
    } catch (err) {
      return `Parked "${key}" -> "${to}", but "${key}" could not be blanked: ${err.message}\n${saved}`;
    }
    return `Parked "${key}" -> "${to}". "${key}" is now blank.\n${saved}`;
  }
  if (action === "unpark") {
    // Copy the notes of a parked key back into the active checkpoint-latest.
    // This OVERWRITES the notes currently in checkpoint-latest (park them first
    // if they matter). Unpark is a MOVE: once the restore succeeded, the parked
    // page and its index row are archived (see retireParkedKey).
    if (!key || key === "checkpoint-latest") throw new Error("unpark requires 'key' (the parked checkpoint to restore, e.g. \"checkpoint2\").");
    const parked = await readCheckpointNotes(key);
    if (parked === null) return `No checkpoint found for key "${key}"; nothing restored.`;
    const saved = await doCheckpointUnlocked({ action: "save", notes: parked, key: "checkpoint-latest" });
    const retired = await retireParkedKey(key, "checkpoint-latest");
    return `Unparked "${key}" -> "checkpoint-latest" (previous active notes were overwritten). ${retired}\n${saved}`;
  }
  if (action === "save") {
    const found = pre ? { pageId: pre.pageId, url: pre.url, archived: false } : await findPageByEntityId(key);
    // An archived checkpoint page can't be written to: treat it as missing so
    // a fresh page is created and the index row is repointed.
    const existing = found && !found.archived ? found : null;
    const notesLines = (notes || "").split("\n");
    const updated_at = new Date().toISOString();
    // recordCommit only ever writes to the default key's page (hooks don't know
    // the session key), so other keys get no log marker at all.
    const logForKey = COMMIT_LOG_ENABLED && key === "checkpoint-latest";

    if (!existing) {
      const contentLines = logForKey
        ? [COMMIT_LOG_MARKER_TEXT, buildCheckpointStartText(updated_at), ...notesLines, "\u2705 End synced checkpoint"]
        : [buildCheckpointStartText(updated_at), ...notesLines, "\u2705 End synced checkpoint"];
      const contentText = contentLines.join("\n");
      const created = await doCreatePage({
        parent_id: NOTION_SYNC_PARENT_PAGE_ID,
        parent_type: "page",
        // Titled with the key (2026-10-28): every checkpoint page used to be
        // called "Session Checkpoint", so with several keys in the sidebar the
        // only way to tell them apart was to open each one.
        title: key,
        entity_id: key,
        content: contentText,
        // Marks the Entity Index row so `list` is one filtered query.
        index_tags: [CHECKPOINT_INDEX_TAG],
        // Checkpoints skip fuzzy-dedup, auto-relations and embedding.
        lean: true,
        skipEmbed: true,
      });
      if (created.skipped) {
        // Lost a create race: another save made this key's page first and no
        // notes were written here. Retry once as an update of that page.
        if (_retried) {
          throw new Error(`Checkpoint "${key}" was NOT saved: its page already exists (${created.existingUrl || created.existingId}) and could not be updated. Run the save again.`);
        }
        return doCheckpointUnlocked({ action: "save", notes, key, _retried: true });
      }
      const indexWarning = created.indexError ? `\n⚠️ Saved, but the index entry could not be written (${created.indexError}); the checkpoint may be missing from 'list' until it is saved again.` : "";
      return `Checkpoint saved successfully.\nURL: ${created.url}${indexWarning}`;
    }

    // One block read serves the range write AND the commit-log maintenance below:
    // the log sits before the start marker, which the notes write never touches.
    const blocks = pre?.blocks ?? await readAllBlocks(existing.pageId);
    // The key matched a page that is not a checkpoint (shared Entity Index
    // namespace, audit #3): writing would append checkpoint markers into it.
    if (!pre && blocks.length && !findCheckpointRange(blocks)) {
      throw new Error(`Checkpoint "${key}" was NOT saved: that key belongs to an existing page without checkpoint markers (${existing.url || existing.pageId}). Use another key.`);
    }
    await replaceCheckpointRange({ page_id: existing.pageId, contentLines: notesLines, updated_at, blocks });

    let logWarning = "";
    if (logForKey) {
      try {
        const range = findCheckpointRange(blocks);
        if (range) {
          const startIdx = blocks.findIndex(b => b.id === range.startBlockId);
          let logMarkerIdx = -1;
          for (let i = 0; i < startIdx; i++) {
            if (blocks[i].type === "paragraph" && isCommitLogMarkerText(notionBlockPlainText(blocks[i]))) {
              logMarkerIdx = i;
              break;
            }
          }
          if (logMarkerIdx === -1) {
            if (startIdx > 0) {
              await appendBlocks(existing.pageId, [textBlock(COMMIT_LOG_MARKER_TEXT)], { after: blocks[startIdx - 1].id });
            } else if (startIdx === 0) {
              logWarning = "\ncommit log unavailable: start marker is first block";
            }
          }

          // Backstop: recordCommit already trims on every insert; this catches
          // anything that slipped past it (e.g. a page edited by hand).
          const { failed } = await trimCommitLogBlocks(blocks);
          for (const f of failed) {
            console.warn(`[commit-log] Failed to trim old entry ${f.id}: ${f.error}`);
          }
        }
      } catch (err) { console.warn(`[commit-log] checkpoint save: commit log maintenance failed: ${err.message}`); /* best-effort: commit log must never break checkpoint save/load */ }
    }

    return `Checkpoint saved successfully.\nURL: ${existing.url}${logWarning}`;
  } else if (action === "load") {
    const existing = await findPageByEntityId(key);
    if (!existing) {
      return "No checkpoint found.";
    }
    const blocks = await readAllBlocks(existing.pageId);
    const range = findCheckpointRange(blocks);
    if (!range) {
      return "No checkpoint found.";
    }
    const startIdx = blocks.findIndex(b => b.id === range.startBlockId);
    let logSection = "";
    let mIdx = -1;
    for (let i = 0; i < startIdx; i++) {
      if (blocks[i].type === "paragraph" && isCommitLogMarkerText(notionBlockPlainText(blocks[i]))) {
        mIdx = i;
        break;
      }
    }
    if (mIdx !== -1) {
      const logBlocks = blocks.slice(mIdx + 1, startIdx).filter(b => b.type === "paragraph");
      if (logBlocks.length > 0) {
        const logTexts = logBlocks.map(b => notionBlockPlainText(b));
        logSection = `Commit log:\n${logTexts.join("\n")}\n\n`;
      }
    }
    const blockMap = new Map(blocks.map((b) => [b.id, b]));
    const innerBlocks = range.innerBlockIds.map((id) => blockMap.get(id)).filter(Boolean);
    const notesContent = notionBlocksToText(innerBlocks);
    const openTodos = openTodoCount(notesContent ? notesContent.split("\n") : []);
    const todoNote = openTodos ? `\n\nTodos: ${openTodos} open (checkpoint todo_list).` : "";
    return logSection + (notesContent || "(empty checkpoint)") + todoNote;
  } else if (action === "clear_log") {
    // Deletes the commit log entries sitting between the log marker and the
    // checkpoint start marker. Both markers and the saved notes are left
    // untouched. Deliberately not gated on COMMIT_LOG_ENABLED so a stale log
    // can still be cleared after logging has been switched off.
    const existing = await findPageByEntityId(key);
    if (!existing) {
      return "No checkpoint found.";
    }
    const blocks = await readAllBlocks(existing.pageId);
    const range = findCheckpointRange(blocks);
    if (!range) {
      return "No checkpoint found.";
    }
    const startIdx = blocks.findIndex(b => b.id === range.startBlockId);
    let mIdx = -1;
    for (let i = 0; i < startIdx; i++) {
      if (blocks[i].type === "paragraph" && isCommitLogMarkerText(notionBlockPlainText(blocks[i]))) {
        mIdx = i;
        break;
      }
    }
    if (mIdx === -1) {
      return "No commit log marker found; nothing to clear.";
    }
    const logBlocks = blocks.slice(mIdx + 1, startIdx).filter(b => b.type === "paragraph");
    const clearFailed = await deleteBlocks(logBlocks.map((b) => b.id));
    if (clearFailed.length) {
      throw new Error(`Commit log partially cleared: ${logBlocks.length - clearFailed.length} removed, ${clearFailed.length} failed (${clearFailed[0].error}). Run clear_log again to retry.`);
    }
    return `Commit log cleared: ${logBlocks.length} entr${logBlocks.length === 1 ? "y" : "ies"} removed.\nURL: ${existing.url}`;
  } else {
    throw new Error(`Invalid checkpoint action: "${action}" (expected "save", "load", "clear_log", "park", "unpark", "edit", "append", "replace_block", "delete_block", "list", "todo_add", "todo_done", "todo_doing", "todo_list" or "todo_clear").`);
  }
}

// Renders the first 5 relations the same way the block-based read does.
async function renderRelations(relations) {
  if (!relations.length) return "";
  const toResolve = relations.slice(0, 5);
  const resolved = await Promise.all(toResolve.map(async (r) => {
    try {
      const target = await findPageByEntityId(r.to_entity_id);
      return target ? `  \u{1F517} ${r.relation} -> ${r.to_entity_id} ("${target.title}", ${target.url})` : `  \u{1F517} ${r.relation} -> ${r.to_entity_id} (not found -- dangling reference)`;
    } catch {
      return `  \u{1F517} ${r.relation} -> ${r.to_entity_id} (couldn't resolve -- index unreachable)`;
    }
  }));
  const remaining = relations.length - toResolve.length;
  return `\n\nRelations:\n${resolved.join("\n")}${remaining ? `\n  \u2026 and ${remaining} more (not resolved, showing first 5)` : ""}`;
}

// Markdown-first page read (Notion-Version 2026-03-11): whole page in one
// request, nested blocks included, then paged by character offset so a huge
// page can be read in chunks. Returns { result } on success, or { note } when
// the caller should fall back to the block-API view (note says why, or null
// when the id simply isn't a page, e.g. a database).
async function readViaMarkdown({ id, include_history, offset, max_chars }) {
  const [pageRes, mdRes] = await Promise.allSettled([notionRequest(`/pages/${id}`), fetchPageMarkdown(id)]);
  if (mdRes.status === "rejected") {
    const st = notionErrorStatus(mdRes.reason);
    return { note: st === null || st === 400 || st === 404 ? null : `markdown read unavailable (${mdRes.reason.message})` };
  }
  const md = mdRes.value;
  if (!md) return { note: null };
  let page = null;
  if (pageRes.status === "fulfilled") page = pageRes.value;
  else {
    const st = notionErrorStatus(pageRes.reason);
    if (st !== 400 && st !== 404) throw pageRes.reason; // not just "this is a block, not a page"
  }

  const { body, history } = splitChangelog(md.markdown);
  const markers = parseMarkdownMarkers(md.markdown);
  const limit = Number.isFinite(max_chars) && max_chars > 0 ? Math.trunc(max_chars) : undefined;
  const start = Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;
  const content = paginateText(body, { offset: start, limit });

  const head = page
    ? `# ${notionPageTitle(page)}\nID: ${page.id}\nURL: ${page.url}\nCreated: ${page.created_time?.slice(0, 10)} | Last edited: ${page.last_edited_time?.slice(0, 10)}`
    : `# Block subtree\nID: ${id}`;
  const markerLine = (markers.entity_id || markers.status)
    ? `\n${markers.entity_id ? `Entity ID: ${markers.entity_id}` : ""}${markers.entity_id && markers.status ? " | " : ""}${markers.status ? `Status: ${markers.status}` : ""}`
    : "";
  const changelogNote = history.length && !include_history
    ? `\n\u{1F4DC} ${history.length} changelog entr${history.length === 1 ? "y" : "ies"} on this page (hidden here) -- use include_history: true to see them.`
    : "";
  const truncNote = md.truncated
    ? `\n\n\u26A0\uFE0F Notion truncated this very large page. ${md.unknownBlockIds.length ? `Call notion_read with these block ids to read the missing parts: ${md.unknownBlockIds.slice(0, 20).join(", ")}${md.unknownBlockIds.length > 20 ? ", ..." : ""}` : ""}`
    : "";
  const relationsBlock = await renderRelations(markers.relations);
  const historyBlock = include_history
    ? `\n\nHistory:\n${history.length ? history.join("\n") : "No changelog entries found on this page."}`
    : "";
  const text = `${head}${markerLine}${changelogNote}\n\n${body.trim() ? content : "(no content)"}${truncNote}${relationsBlock}${historyBlock}`;
  return { result: { content: [{ type: "text", text }] } };
}

export function register(server) {

  server.tool(
    "checkpoint",
    "Session handoff notes stored in Notion, one checkpoint per 'key' (default 'checkpoint-latest'). Pick: to-dos/steps -> todo_*; small note changes -> append/edit/replace_block/delete_block; full rewrite -> save.\nNotes: load | save(notes) | append(notes) | edit(edits) | replace_block(start,end?,notes) | delete_block(start,end?)\nTodos: todo_add(notes, one per line) | todo_done(ids) | todo_doing(ids) | todo_list (open only) | todo_clear (drops done)\nOther: list (all keys) | park(key,to,overwrite?) copies notes to 'to', refusing if it has notes (parking checkpoint-latest blanks it) | unpark(key) moves a parked key into checkpoint-latest | clear_log (commit log only)\nload on the default key also shows recent GitHub commits made via this server.\nWARNING: save replaces ALL notes; unpark overwrites checkpoint-latest.",
    {
      action: z.enum(["save", "load", "clear_log", "park", "unpark", "edit", "append", "replace_block", "delete_block", "list", "todo_add", "todo_done", "todo_doing", "todo_list", "todo_clear"]).describe("Operation to run (see tool description)."),
      to:     z.string().optional().describe("park: target key, e.g. 'checkpoint2'."),
      start:  z.union([z.number().int().min(1), z.string()]).optional().describe("replace_block/delete_block: first line, a 1-based number or a unique line prefix (e.g. 'NEXT')."),
      end:    z.union([z.number().int().min(1), z.string()]).optional().describe("replace_block/delete_block: last line, inclusive (number or unique prefix at/after start). Default: start."),
      edits:  z.array(z.object({
        find:        z.string().min(1).describe("Exact text; must match once unless replace_all."),
        replace:     z.string().optional().describe("Replacement; omit to delete the match."),
        replace_all: z.boolean().optional().describe("Replace every match."),
      })).optional().describe("edit: edits applied in order, all-or-nothing."),
      notes:  z.string().optional().describe("save: full text. append: lines to add. replace_block: replacement lines. todo_add: one todo per line."),
      ids:    z.array(z.number().int().min(1)).optional().describe("todo_done/todo_doing: todo numbers, e.g. [2, 3]."),
      key:    z.string().optional().describe("Checkpoint name (default 'checkpoint-latest')."),
      overwrite: z.boolean().optional().describe("park: replace notes already saved under 'to' (default: refuse)."),
    },
    async ({ action, notes, key, to, edits, start, end, ids, overwrite }) => {
      try {
        const text = await doCheckpoint({ action, notes, key, to, edits, start, end, ids, overwrite });
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
      }
    }
  );

  // One batch of the embedding backfill. Sequential on purpose: it paces the
  // Gemini quota, and unchanged pages are skipped by the worker, so reruns are cheap.
  async function reindexBatch(cursor, pageSize) {
    const body = {
      page_size: pageSize,
      filter: { value: "page", property: "object" },
      sort: { direction: "ascending", timestamp: "last_edited_time" },
    };
    if (cursor) body.start_cursor = cursor;
    const data = await notionRequest("/search", { method: "POST", body });
    let embedded = 0;
    let unchanged = 0;
    const failed = [];
    for (const page of (data.results || []).filter((r) => !isIndexRow(r) && !r.archived && !r.in_trash)) {
      const result = await triggerEmbedForPage(page.id);
      if (!result) failed.push(page.id);
      else if (result.skipped) unchanged++;
      else embedded++;
    }
    return [
      `Reindex batch: ${embedded} embedded, ${unchanged} unchanged, ${failed.length} failed.`,
      failed.length ? `Failed: ${failed.join(", ")} (rerun this batch).` : "",
      data.has_more ? `Next cursor: ${data.next_cursor}` : "Reached the last page.",
    ].filter(Boolean).join("\n");
  }

  server.tool(
    "notion_find",
    "DOES: Find pages or databases in your Notion workspace by keyword search or recent edit history. Mode 'search' matches titles, plus up to 5 pages by content similarity (embedded pages only). Titles containing every query word come first; others are labelled 'partial' or 'content (semantic)'. Mode 'recent' lists pages/databases sorted by most recently edited first.\nRULE for the calling model: use this only for a single, targeted lookup. If you'll need to find and then read more than 2 pages, or the request asks you to understand, review, or summarize a whole area of the Notion workspace -- regardless of how it's phrased ('go through our notes on X', 'get up to speed on the workspace', 'dig into our docs', etc. all count) -- use delegate_agent instead of looping notion_find and notion_read manually.",
    {
      mode:        z.enum(["search", "recent", "reindex"]).describe("'search' looks up pages/databases by keyword query. 'recent' lists pages/databases sorted by most recently edited, no query needed — use this for 'what's new' / 'get the latest entry' asks. 'reindex' (maintenance) embeds one batch of pages for content search."),
      cursor:      z.string().optional().describe("reindex: cursor from the previous batch."),
      query:       z.string().optional().describe("Search query string. Required when mode is 'search', ignored for 'recent'."),
      filter_type: z.enum(["page", "database"]).optional().describe("Restrict results to only pages or only databases (default: both)"),
      page_size:   z.number().optional().describe("Number of results to return (default 10 for search, 20 for recent; max 100)"),
    },
    async ({ mode, query, filter_type, page_size, cursor }) => {
      if (mode === "reindex") {
        try {
          const text = await reindexBatch(cursor, Math.min(clampPageSize(page_size, 10), 20));
          return { content: [{ type: "text", text }] };
        } catch (err) {
          return { content: [{ type: "text", text: err.message }], isError: true };
        }
      }
      if (mode === "search") {
        if (!query || !query.trim()) {
          return { content: [{ type: "text", text: "Error: query is required and cannot be empty when mode is 'search'." }], isError: true };
        }
        const resolvedPageSize = clampPageSize(page_size, 10);
        // Over-fetch so dropping Entity Index rows doesn't shrink the result list.
        const body = { query, page_size: Math.min(resolvedPageSize * 3, 100) };
        if (filter_type) body.filter = { value: filter_type, property: "object" };
        const data = await notionRequest("/search", { method: "POST", body });
        const found = (data.results || []).filter((r) => !isIndexRow(r));

        // Phase 2 semantic rerank (2026-09-27 decision) -- reorders the page
        // results by cosine similarity to the query, on top of Notion's own
        // keyword match. Best-effort and additive: falls back silently to
        // Notion's original order if embeddings aren't configured or a page
        // hasn't been embedded yet (see notion_page_embeddings' lazy-backfill
        // contract). Slots into this existing mode rather than a new tool,
        // per the Phase 2 decision to keep the Phase 1 13->5 consolidation intact.
        let ranked = found.map((result) => ({ result }));
        try {
          const pageResults = found.filter((r) => r.object === "page");
          if (pageResults.length) {
            // Fix #4 (2026-09-27 post-merge finding): reuse embed_queries.js's
            // rerankByQuery instead of reimplementing the same scored/unscored
            // split inline -- this was previously dead code with its own
            // duplicated (and untested-in-production) copy of the same logic
            // living right here.
            const candidates = found.map((r) => ({ pageId: r.object === "page" ? r.id : null, result: r }));
            const reranked = await rerankByQuery(query, candidates);
            ranked = reranked;
            // Lazy backfill: an unscored page gets queued for embedding now
            // (not awaited -- this is for future searches, not this reply).
            // Fix #5.1: reuses triggerEmbedForPage (full title+content,
            // same as doUpdatePage) instead of embedding just the title.
            // Fix #5.3: a page edited directly in Notion never re-triggers
            // embed-on-write, so also re-embed a SCORED candidate whose
            // stored updatedAt is older than Notion's own last_edited_time.
            // Capped (LAZY_EMBED_CAP per search): each trigger costs ~2 Notion
            // requests in the shared serial throttle, so an uncapped batch of
            // ~10 delayed the NEXT tool call. Unscored pages go first; the
            // rest are picked up by later searches.
            let queued = 0;
            const lazyEmbed = (pageId) => { if (queued < LAZY_EMBED_CAP) { queued++; triggerEmbedForPage(pageId); } };
            for (const c of reranked) {
              if (c.pageId && c.distance === undefined) lazyEmbed(c.pageId);
            }
            for (const c of reranked) {
              if (c.pageId && c.distance !== undefined && c.updatedAt && c.result?.last_edited_time) {
                const embeddedAt = new Date(c.updatedAt).getTime();
                const editedAt = new Date(c.result.last_edited_time).getTime();
                if (Number.isFinite(embeddedAt) && Number.isFinite(editedAt) && editedAt > embeddedAt) lazyEmbed(c.pageId);
              }
            }
          }
        } catch (err) {
          // best-effort -- keep Notion's own order
          console.warn(`[notion-find] semantic rerank failed: ${err.message}`);
        }

        const contentHits = filter_type === "database"
          ? []
          : await findContentHits(query, new Set(found.map((r) => bareId(r.id))));

        // Titles containing every query word first; then partial title matches
        // and content-only hits together, closest first (unscored ones last).
        const titleOf = (r) => r.object === "page"
          ? notionPageTitle(r)
          : (notionRichTextToString(r.title) || "(untitled)");
        const full = [];
        const rest = [];
        for (const c of ranked) {
          if (titleHasAllWords(titleOf(c.result), query)) full.push(c);
          else rest.push({ ...c, label: "partial" });
        }
        rest.push(...contentHits.map((c) => ({ ...c, label: "content (semantic)" })));
        rest.sort((a, b) => (a.distance ?? Infinity) - (b.distance ?? Infinity));
        const shown = [...full, ...rest].slice(0, resolvedPageSize);
        if (!shown.length) return { content: [{ type: "text", text: "No results found." }] };

        const lines = shown.map(({ result: r, label }) =>
          `[${r.object}] ${titleOf(r)}${label ? ` (match: ${label})` : ""}\n  ID: ${r.id}\n  URL: ${r.url || ""}`);
        return { content: [{ type: "text", text: lines.join("\n\n") }] };
      } else if (mode === "recent") {
        const resolvedPageSize = clampPageSize(page_size, 20);
        const body = { query: "", sort: { direction: "descending", timestamp: "last_edited_time" }, page_size: resolvedPageSize };
        if (filter_type) body.filter = { value: filter_type, property: "object" };
        const data = await notionRequest("/search", { method: "POST", body });
        if (!data.results?.length) return { content: [{ type: "text", text: "No pages or databases found." }] };
        const lines = data.results.map((r) => {
          const title = r.object === "page"
            ? notionPageTitle(r)
            : (notionRichTextToString(r.title) || "(untitled)");
          return `[${r.object}] ${title}\n  ID: ${r.id}\n  URL: ${r.url || ""}\n  Last edited: ${r.last_edited_time?.slice(0, 16)}`;
        });
        return { content: [{ type: "text", text: lines.join("\n\n") }] };
      } else {
        return { content: [{ type: "text", text: `Error: invalid mode "${mode}" (expected "search", "recent" or "reindex").` }], isError: true };
      }
    }
  );

  server.tool(
    "notion_read",
    "DOES: Read a Notion page or database by ID. Auto-detects whether the ID refers to a page or a database. For pages, returns properties, content blocks, markers, and resolved relations (only the first 5 relations are resolved; optionally the page's madmcp changelog entries if include_history is true). Blocks are read up to 100 per call -- use the cursor param for longer pages. For databases, returns schema information; rows are only returned when a filter is provided (pass `{}`-style filters like `{ property: 'Name', title: { is_not_empty: true } }` to list rows).\nRULE for the calling model: only call this directly for a single, specifically-named page or database whose ID you already have. If you'll need to read more than 2 pages, or the task involves understanding or reviewing a whole area of the workspace rather than one known page, use delegate_agent instead of looping notion_read across pages.",
    {
      id:              z.string().describe("Notion page or database ID (UUID format)"),
      include_history: z.boolean().optional().describe("Optional boolean (default false): if true and the ID refers to a page, also include the madmcp changelog entries recorded on the page by notion_update (found within the blocks read for this call). This is NOT Notion's own version history, which the API does not expose"),
      filter:          z.record(z.any()).optional().describe("Optional Notion filter object (only meaningful if the ID refers to a database) — if provided, runs the database query and includes matching rows in the response so callers don't need a second call"),
      cursor:          z.string().optional().describe("Optional pagination cursor for blocks (page) or rows (database)"),
      page_size:       z.number().optional().describe("Optional page size for blocks (page) or rows (database), 1-100 (values above 100 are clamped). Defaults: 100 for blocks, 20 for rows"),
      format:          z.enum(["markdown", "blocks"]).optional().describe("Pages only. 'markdown' (default) returns the WHOLE page as markdown, nested blocks (toggles, columns, tables, code, callouts) included, and is the text to copy old_str values from for notion_update content_updates. 'blocks' forces the older top-level-only block view (paged with cursor). Also used automatically if markdown isn't available."),
      offset:          z.number().optional().describe("Markdown view only: character offset to continue from when a long page was cut off (the footer of the previous call gives the exact value)."),
      max_chars:       z.number().optional().describe("Markdown view only: max characters returned per call (default 20000)."),
    },
    async ({ id, include_history = false, filter, cursor, page_size, format = "markdown", offset, max_chars }) => {
      try {
        let fallbackNote = null;
        if (format !== "blocks" && filter === undefined && cursor === undefined) {
          const viaMarkdown = await readViaMarkdown({ id, include_history, offset, max_chars });
          if (viaMarkdown.result) return viaMarkdown.result;
          fallbackNote = viaMarkdown.note;
        }
        let isPage = false;
        let page, blocksData, dbData;
        try {
          const blocksPath = `/blocks/${id}/children?page_size=${clampPageSize(page_size, 100)}${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`;
          [page, blocksData] = await Promise.all([
            notionRequest(`/pages/${id}`),
            notionRequest(blocksPath),
          ]);
          isPage = true;
        } catch (err) {
          // Audit fix N3: only fall back to the database lookup when the page
          // fetch failed the way "this ID isn't a page" fails (400/404).
          // Auth/rate-limit/server errors used to be swallowed here and
          // surface as a misleading database error.
          const status = notionErrorStatus(err);
          if (status !== 400 && status !== 404) throw err;
          try {
            dbData = await notionRequest(`/databases/${id}`);
          } catch (dbErr) {
            throw new Error(`Could not read ${id} as a page (${err.message}) or as a database (${dbErr.message}).`, { cause: dbErr });
          }
        }

        if (isPage) {
          const title = notionPageTitle(page);
          const allBlocks = blocksData.results || [];
          const blocks = allBlocks.filter((b) => !(b.type === "paragraph" && isChangelogEntryText(notionRichTextToString(b.paragraph?.rich_text || []))));
          const changelogCount = allBlocks.length - blocks.length;
          const content = notionBlocksToText(blocks);
          const hasMore = blocksData.has_more
            ? `\n\n⚠️ Page has more blocks — call notion_read again with cursor: "${blocksData.next_cursor}" to see the next page.`
            : "";
          const subPages = blocks.filter((b) => b.type === "child_page").length;
          const subDatabases = blocks.filter((b) => b.type === "child_database").length;
          const childSummary = (subPages || subDatabases)
            ? `\n\n🔗 ${subPages} subpage(s), ${subDatabases} subdatabase(s) found — use notion_read on their IDs above to view them.`
            : "";
          const changelogNote = changelogCount ? `\n📜 ${changelogCount} changelog entr${changelogCount === 1 ? "y" : "ies"} on this page (this view) — use include_history: true to see them.` : "";
          const markers = parseMarkers(allBlocks);
          const markerLine = (markers.entity_id || markers.status)
            ? `\n${markers.entity_id ? `Entity ID: ${markers.entity_id}` : ""}${markers.entity_id && markers.status ? " | " : ""}${markers.status ? `Status: ${markers.status}` : ""}`
            : "";
          
          const relations = parseRelationBlocks(allBlocks);
          let relationsBlock = "";
          if (relations.length) {
            const toResolve = relations.slice(0, 5);
            const resolved = await Promise.all(toResolve.map(async (r) => {
              try {
                const target = await findPageByEntityId(r.to_entity_id);
                return target ? `  🔗 ${r.relation} -> ${r.to_entity_id} ("${target.title}", ${target.url})` : `  🔗 ${r.relation} -> ${r.to_entity_id} (not found -- dangling reference)`;
              } catch {
                return `  🔗 ${r.relation} -> ${r.to_entity_id} (couldn't resolve -- index unreachable)`;
              }
            }));
            const remaining = relations.length - toResolve.length;
            relationsBlock = `\n\nRelations:\n${resolved.join("\n")}${remaining ? `\n  … and ${remaining} more (not resolved, showing first 5)` : ""}`;
          }

          let historyBlock = "";
          if (include_history) {
            const historyEntries = allBlocks
              .filter((b) => b.type === "paragraph")
              .map((b) => notionRichTextToString(b.paragraph?.rich_text || []))
              .filter(isChangelogEntryText);
            const historyHasMore = blocksData.has_more
              ? `\n\n⚠️ More blocks exist beyond this page — call notion_read again with include_history: true and cursor: "${blocksData.next_cursor}" if older entries are needed.`
              : "";
            historyBlock = `\n\nHistory:\n` + (historyEntries.length ? historyEntries.join("\n") + historyHasMore : `No changelog entries found on this page (within the blocks scanned).${historyHasMore}`);
          }

          const text =
            `# ${title}\n` +
            `ID: ${page.id}\n` +
            `URL: ${page.url}\n` +
            `Created: ${page.created_time?.slice(0, 10)} | Last edited: ${page.last_edited_time?.slice(0, 10)}${markerLine}${changelogNote}\n\n` +
            (content || "(no content)") + hasMore + childSummary + relationsBlock + historyBlock +
            (fallbackNote ? `\n\n\u26A0\uFE0F ${fallbackNote}; showing the block-API view (nested blocks not expanded).` : "");
          return { content: [{ type: "text", text }] };
        } else {
          const title = notionDatabaseTitle(dbData);
          const propLines = Object.entries(dbData.properties || {}).map(([name, def]) => `  ${name}: ${def.type}`);
          let text = `# ${title}\nID: ${dbData.id}\nURL: ${dbData.url}\nCreated: ${dbData.created_time?.slice(0, 10)} | Last edited: ${dbData.last_edited_time?.slice(0, 10)}\n\nProperties:\n${propLines.join("\n") || "(none)"}`;

          if (filter !== undefined) {
            const queryBody = { page_size: clampPageSize(page_size, 20), filter };
            if (cursor) queryBody.start_cursor = cursor;
            const queryData = await notionRequest(`/databases/${id}/query`, { method: "POST", body: queryBody });
            if (!queryData.results?.length) {
              text += `\n\nRows:\nNo rows found matching filter.`;
            } else {
              const displayProp = (val) => {
                if (val.type === "title") return notionRichTextToString(val.title);
                if (val.type === "rich_text") return notionRichTextToString(val.rich_text);
                if (val.type === "url") return val.url || "";
                if (val.type === "select") return val.select?.name || "";
                if (val.type === "multi_select") return (val.multi_select || []).map((s) => s.name).join(",");
                if (val.type === "checkbox") return val.checkbox ? "true" : "false";
                if (val.type === "number") return String(val.number ?? "");
                return JSON.stringify(val[val.type] ?? "");
              };
              const rowsLines = queryData.results.map((row) => {
                const props = Object.entries(row.properties || {}).map(([name, val]) => `${name}: ${displayProp(val)}`).join(" | ");
                return `- ${props}\n  (row id: ${row.id})`;
              });
              const hasMoreRows = queryData.has_more ? `\n\n⚠️ More rows exist -- call notion_read again with the same filter and cursor: "${queryData.next_cursor}" to see the next page.` : "";
              text += `\n\nRows:\n` + rowsLines.join("\n") + hasMoreRows;
            }
          }
          return { content: [{ type: "text", text }] };
        }
      } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
      }
    }
  );

  server.tool(
    "notion_create",
    "DOES: Create one or more Notion pages, or one or more Notion databases. `type: 'page'` creates page(s) under `items` (parent_id/parent_type/title/content/entity_id/status/relations/one_off/properties per item; an entity_id that already exists is skipped, not duplicated). `type: 'database'` creates database(s) under `items` (parent_page_id/title/properties per item). Pass a single-element `items` array for a single create, or multiple for a batch. Each item is created independently; one item failing does not block the others.\nRULE for the calling model: for `type: 'page'`, pass entity_id (if this represents an ongoing/stable thing that should be deduped and indexed) or one_off: true (if it's genuinely disposable) -- omitting both is refused.",
    {
      type:  z.enum(["page", "database"]).describe("'page' creates one or more Notion pages. 'database' creates one or more Notion databases."),
      items: z.array(z.object({
        parent_id:      z.string().optional().describe("type 'page' only: ID of the parent page or database"),
        parent_type:    z.enum(["page", "database"]).optional().describe("type 'page' only: whether the parent is a page or a database"),
        parent_page_id: z.string().optional().describe("type 'database' only: ID of the parent page to create the database under"),
        title:          z.string().describe("Title of the new page or database"),
        content:        z.string().optional().describe("type 'page' only: plain text content to add as paragraph blocks"),
        entity_id:      z.string().optional().describe("type 'page' only: optional stable identifier for the thing this page represents (e.g. 'pr-workers-sdk-14714'). BEFORE inventing a new one, use notion_find for an existing page on the same topic -- entity_id dedup only catches an EXACT marker match. If a page already exists with this entity_id, this will NOT create a duplicate -- it reports the existing page's id/url instead, so you can call notion_update on it. Stored as a visible '\ud83d\udd11 entity_id: ...' marker paragraph."),
        status:         z.enum(STATUS_VALUES).optional().describe("type 'page' only: optional lifecycle status (open/resolved/superseded), stored as a visible '\ud83c\udff7\ufe0f status: ...' marker paragraph."),
        relations:      z.array(z.object({
          to_entity_id: z.string().describe("The entity_id of the other tracked page this one relates to"),
          relation:     z.string().describe("The relation type, e.g. 'blocks', 'depends_on', 'relates_to' -- free text"),
        })).optional().describe("type 'page' only: optional list of outgoing relations from this page's entity to others."),
        one_off:        z.boolean().optional().describe("type 'page' only: set true to explicitly opt this page OUT of entity_id tracking -- required if entity_id is omitted."),
        properties:     z.record(z.any()).optional().describe("For type 'page' with parent_type 'database': database column VALUES to set (see notion_read for schema). For type 'database': the property SCHEMA to create it with, e.g. { \"Name\": { \"title\": {} }, \"Status\": { \"select\": { \"options\": [{ \"name\": \"open\" }] } } }."),
      })).min(1).describe("List of pages or databases to create (single-element array for a single create)."),
    },
    async ({ type, items }) => {
      if (type === "page") {
        const results = await runSequentially(items, (item) => doCreatePage({
          parent_id: item.parent_id, parent_type: item.parent_type, title: item.title, content: item.content,
          entity_id: item.entity_id, status: item.status, relations: item.relations, one_off: item.one_off, properties: item.properties,
          awaitEmbed: items.length > 1,
        }));
        const lines = results.map((r, i) => {
          const label = items[i].title;
          if (r.status === "rejected") return `\u2717 [${i}] "${label}" \u2014 error: ${r.reason?.message || r.reason}`;
          const v = r.value;
          if (v.skipped) return `\u23ed [${i}] "${label}" \u2014 skipped, entity_id "${v.entity_id}" already exists (id: ${v.existingId}, title: "${v.existingTitle}").`;
          const idxNote = v.indexError ? ` \u26a0\ufe0f index record failed: ${v.indexError}` : "";
          // Phase 2 fix (2026-09-27, post-merge finding #1): possibleDuplicates
          // and autoRelations were computed by doCreatePage and returned, but
          // silently dropped here instead of ever reaching the caller -- the
          // whole point of the fuzzy-dedup check is defeated if its result
          // never surfaces. Both are best-effort/non-blocking signals, so
          // they're appended as extra info lines rather than changing whether
          // this line counts as a success.
          const dupNote = v.possibleDuplicates?.length
            ? `\n    \u26a0\ufe0f possible duplicate(s) (Phase 2 fuzzy dedup -- review before keeping both): ${v.possibleDuplicates.map((d) => `${d.pageId} (distance ${d.distance.toFixed(3)})`).join(", ")}`
            : "";
          const relNote = v.autoRelations?.length
            ? `\n    \ud83d\udd17 auto-linked to ${v.autoRelations.length} related page(s): ${v.autoRelations.map((rel) => `${rel.to_entity_id} (${rel.relation})`).join(", ")}`
            : "";
          return `\u2713 [${i}] "${label}" \u2014 id: ${v.id}, url: ${v.url}${idxNote}${dupNote}${relNote}`;
        });
        const created = results.filter((r) => r.status === "fulfilled" && !r.value.skipped).length;
        const allFailed = results.every((r) => r.status === "rejected"); // audit fix N6
        return { ...(allFailed ? { isError: true } : {}), content: [{ type: "text", text: `${created}/${items.length} page(s) created.\n\n${lines.join("\n")}` }] };
      } else if (type === "database") {
        const results = await runSequentially(items, async (item) => {
          const data = await notionRequest("/databases", {
            method: "POST",
            body: { parent: { type: "page_id", page_id: item.parent_page_id }, title: chunkRichText(item.title), properties: item.properties },
          });
          return { id: data.id, url: data.url };
        });
        const lines = results.map((r, i) => {
          const label = items[i].title;
          if (r.status === "rejected") return `\u2717 [${i}] "${label}" \u2014 error: ${r.reason?.message || r.reason}`;
          return `\u2713 [${i}] "${label}" \u2014 id: ${r.value.id}, url: ${r.value.url}`;
        });
        const created = results.filter((r) => r.status === "fulfilled").length;
        const allFailed = results.every((r) => r.status === "rejected"); // audit fix N6
        return { ...(allFailed ? { isError: true } : {}), content: [{ type: "text", text: `${created}/${items.length} database(s) created.\n\n${lines.join("\n")}` }] };
      } else {
        return { content: [{ type: "text", text: `Error: invalid type "${type}" (expected "page" or "database").` }], isError: true };
      }
    }
  );

  server.tool(
    "notion_update",
    "DOES: Update one or more Notion pages, or one or more Notion databases. `type: 'page'` updates page(s) under `items` (page_id/title/content_updates/block_edits/replace_content/append_markdown/append_content/archived/replacements/status/entity_id/relations/properties per item). To edit page content, prefer content_updates (substring search/replace over the markdown notion_read returns; handles nested blocks, code, callouts and keeps formatting), append_markdown (add real headings/bullets/code blocks) and replace_content (overwrite the whole body); `replacements` only matches whole top-level blocks and `append_content` writes plain paragraphs. To delete or overwrite top-level blocks WITHOUT quoting their text, use block_edits ([{ start, end?, content? }]: start/end are a block number or a unique prefix of the block's text; omit content to delete). `type: 'database'` updates database(s) under `items` (database_id/title/archived per item). Pass a single-element `items` array for a single update, or multiple for a batch. Each item is applied independently; one item failing (e.g. an ambiguous replacement match) does not block the others.\nNote: notion_sync_content stays a separate tool -- it manages a marked content range for external-sync use cases (mem0->Notion sync), a fundamentally different read/write pattern from the field-based updates here.",
    {
      type:  z.enum(["page", "database"]).describe("'page' updates one or more Notion pages. 'database' updates one or more Notion databases."),
      items: z.array(z.object({
        page_id:        z.string().optional().describe("type 'page' only: Notion page ID to update"),
        database_id:    z.string().optional().describe("type 'database' only: Notion database ID to update"),
        title:          z.string().optional().describe("New title for the page or database"),
        append_content: z.string().optional().describe("type 'page' only: plain text to append as new paragraph blocks"),
        archived:       z.boolean().optional().describe("Set true to archive (trash) the page or database, false to restore"),
        replacements:   z.array(z.object({
          find:    z.string().describe("Exact plain text of an existing top-level block (paragraph, heading, list item, or to-do) -- must match exactly one block"),
          replace: z.string().describe("New plain text for that block"),
        })).optional().describe("type 'page' only: list of find-and-replace operations for targeted in-place block edits. Each `find` must match exactly one of the page's top-level blocks by plain text -- fails loudly (no changes made) on zero or multiple matches. Only text-style blocks (paragraph/heading/list-item/to-do) can be edited this way."),
        block_edits:    z.array(z.object({
          start:   z.union([z.number().int().min(1), z.string()]).describe("First top-level block to change: a 1-based block number (counts every top-level block from the top of the page, entity_id/status/relation lines included), or a unique prefix of the block's text (preferred -- e.g. 'NEXT'). A string of only digits counts as a number."),
          end:     z.union([z.number().int().min(1), z.string()]).optional().describe("Last block to change, inclusive: block number or a unique prefix of a block at or after 'start'. Defaults to 'start'."),
          content: z.string().optional().describe("New plain text for the range, one paragraph block per line. Omit (or empty) to DELETE the range."),
        })).optional().describe("type 'page' only: delete or overwrite top-level blocks WITHOUT quoting their exact text, so it costs far fewer tokens than replacements/content_updates. Applied in order, each against a fresh read of the page. Aborts (nothing further written) if an anchor is missing, ambiguous or out of range, or the range includes an entity_id/status/relation/changelog marker, a synced range, or a subpage. New content is plain paragraphs; use content_updates or append_markdown when formatting matters."),
        content_updates: z.array(z.object({
          old_str:             z.string().describe("Text to find (markdown as returned by notion_read). Must match exactly one place on the page unless replace_all_matches is true."),
          new_str:             z.string().describe("Replacement markdown. To insert after a line, repeat the line in new_str and add the new content after it; use an empty string to delete."),
          replace_all_matches: z.boolean().optional().describe("Replace every occurrence instead of failing when old_str matches several places."),
        })).optional().describe("type 'page' only: PREFERRED way to edit existing content. Substring search-and-replace over the page's markdown: works on any block (nested, code, callout, toggle, table), keeps untouched formatting, and can add/remove/insert whole lines or blocks."),
        replace_content: z.string().optional().describe("type 'page' only: overwrite the ENTIRE page body with this markdown (entity_id/status/relation marker lines are kept automatically). Do not use on pages managed by notion_sync_content or checkpoint -- their markers would be lost."),
        append_markdown: z.string().optional().describe("type 'page' only: append markdown (headings, bullets, code fences, to-dos, tables...) to the end of the page. Unlike append_content, markdown is parsed into real blocks."),
        allow_deleting_content: z.boolean().optional().describe("type 'page' only: allow content_updates/replace_content to delete child pages or databases (refused by default)."),
        status:         z.enum(STATUS_VALUES).optional().describe("type 'page' only: set this page's lifecycle status (open/resolved/superseded). Updates the existing status marker block in place if one exists, or appends a new marker if the page has none yet."),
        entity_id:      z.string().optional().describe("type 'page' only: correct or set this page's entity_id marker. Updates the visible entity_id marker block in place AND upserts the Entity Index database entry that notion_create's dedup check and notion_read's relation resolution both read from -- editing the marker text via `replacements` alone does NOT update the index."),
        relations:      z.array(z.object({
          to_entity_id: z.string().describe("The entity_id of the other entity this one relates to"),
          relation:     z.string().describe("The relation type, e.g. 'blocks', 'depends_on', 'relates_to' -- free text"),
        })).optional().describe("type 'page' only: new outgoing relations for this page -- REPLACES the existing relation set whole (not merged). Pass an empty array to clear all relations."),
        properties:     z.record(z.any()).optional().describe("type 'page' only: database property VALUES to set/update on this page (only meaningful if the page is a row in a database). Keys are property names exactly as they appear in the database schema; values must be in Notion's property-value format. Call notion_read on the database first to see available property names and types."),
      })).min(1).describe("List of page or database updates to apply (single-element array for a single update)."),
    },
    async ({ type, items }) => {
      if (type === "page") {
        const results = await runSequentially(items, (item) => doUpdatePage({
          page_id: item.page_id, title: item.title, append_content: item.append_content, archived: item.archived,
          replacements: item.replacements, status: item.status, entity_id: item.entity_id, relations: item.relations, properties: item.properties,
          content_updates: item.content_updates, block_edits: item.block_edits, replace_content: item.replace_content, append_markdown: item.append_markdown, allow_deleting_content: item.allow_deleting_content,
          awaitEmbed: items.length > 1,
        }));
        const lines = results.map((r, i) => {
          const label = items[i].page_id;
          if (r.status === "rejected") return `\u2717 [${i}] ${label} \u2014 ${r.reason?.message || r.reason}`;
          return `\u2713 [${i}] ${label} \u2014 ${r.value.join("; ") || "no changes made"}`;
        });
        const succeeded = results.filter((r) => r.status === "fulfilled").length;
        const allFailed = results.every((r) => r.status === "rejected"); // audit fix N6
        return { ...(allFailed ? { isError: true } : {}), content: [{ type: "text", text: `${succeeded}/${items.length} page(s) updated.\n\n${lines.join("\n")}` }] };
      } else if (type === "database") {
        const results = await runSequentially(items, async (item) => {
          const body = {};
          if (item.archived !== undefined) body.archived = item.archived;
          if (item.title    !== undefined) body.title    = chunkRichText(item.title);
          if (Object.keys(body).length === 0) return { noChanges: true };
          const data = await notionRequest(`/databases/${item.database_id}`, { method: "PATCH", body });
          return { title: notionDatabaseTitle(data), id: data.id };
        });
        const lines = results.map((r, i) => {
          const label = items[i].database_id;
          if (r.status === "rejected") return `\u2717 [${i}] ${label} \u2014 ${r.reason?.message || r.reason}`;
          if (r.value.noChanges) return `\u2013 [${i}] ${label} \u2014 no changes made`;
          return `\u2713 [${i}] ${label} \u2014 updated "${r.value.title}"`;
        });
        const succeeded = results.filter((r) => r.status === "fulfilled" && !r.value.noChanges).length;
        const allFailed = results.every((r) => r.status === "rejected"); // audit fix N6
        return { ...(allFailed ? { isError: true } : {}), content: [{ type: "text", text: `${succeeded}/${items.length} database(s) updated.\n\n${lines.join("\n")}` }] };
      } else {
        return { content: [{ type: "text", text: `Error: invalid type "${type}" (expected "page" or "database").` }], isError: true };
      }
    }
  );

  server.tool(
    "notion_sync_content",
    "Write content into a marked, machine-managed range on a Notion page, without disturbing anything a person has added elsewhere on the page. On first use, appends a new range (start marker + content + end marker) to the end of the page. On later calls with the same synced_at, does nothing (already up to date). On later calls with a different synced_at, replaces only the blocks between the markers -- content above the start marker or below the end marker is never read or touched. This is the low-level primitive behind mem0->Notion sync; call directly for testing, or to sync arbitrary external content into a page.",
    {
      page_id:     z.string().describe("Notion page ID to write the synced range onto"),
      content:     z.string().describe("Plain text content for the synced range, one paragraph block per newline-separated line"),
      synced_at:   z.string().describe("Version/timestamp identifying this content revision (e.g. an ISO timestamp or a source system's updated_at). If this matches what's already on the page, the call is a no-op."),
    },
    async ({ page_id, content, synced_at }) => {
      const contentLines = content.split("\n");
      let result;
      try {
        result = await replaceSyncedRange({ page_id, contentLines, synced_at });
      } catch (err) {
        return { content: [{ type: "text", text: err.message }], isError: true };
      }
      if (result.action === "created") return { content: [{ type: "text", text: `Created new synced range (${result.blockCount} blocks) on page ${page_id}.` }] };
      if (result.action === "skipped") return { content: [{ type: "text", text: `No changes made — ${result.reason}.` }] };
      return { content: [{ type: "text", text: `Synced range updated on page ${page_id}: ${result.removed} block(s) removed, ${result.added} added (was mem0_synced_at: ${result.previousSyncedAt}, now: ${synced_at}). Content above/below the markers was left untouched.` }] };
    }
  );

  server.tool(
    "notion_index_entries_add_batch",
    "Backfill/repair tool: add entries to the Entity Index database for pages that already exist and already carry an entity_id marker, but aren't yet recorded in the index (e.g. after the index was reset, or a write silently failed earlier). Skips (no duplicate row) any entity_id already indexed. NOT for normal page creation -- notion_create already indexes automatically when you pass entity_id there; use this only to backfill pre-existing pages.",
    {
      items: z.array(z.object({
        entity_id: z.string().describe("The entity_id marker already present on the target page"),
        page_id:   z.string().describe("Notion page ID of the existing page this entity_id refers to"),
        url:       z.string().optional().describe("Notion URL of the page"),
        tags:      z.array(z.string()).optional().describe("Tags for this entity, if any (lowercase, no # prefix)"),
      })).min(1).describe("List of index entries to backfill"),
    },
    async ({ items }) => {
      const results = await runSequentially(items, upsertIndexEntry);
      const lines = results.map((r, i) => {
        const label = items[i].entity_id;
        if (r.status === "rejected") return `\u2717 [${i}] ${label} \u2014 ${r.reason?.message || r.reason}`;
        if (r.value.skipped) return `\u23ed [${i}] ${label} \u2014 already indexed (page ${r.value.existingId})`;
        if (r.value.error) return `\u26a0\ufe0f [${i}] ${label} \u2014 write failed: ${r.value.error}`;
        return `\u2713 [${i}] ${label} \u2014 indexed`;
      });
      const added = results.filter((r) => r.status === "fulfilled" && !r.value.skipped && !r.value.error).length;
      const allFailed = results.every((r) => r.status === "rejected" || !!r.value?.error); // audit fix N6
      return { ...(allFailed ? { isError: true } : {}), content: [{ type: "text", text: `${added}/${items.length} added.\n\n${lines.join("\n")}` }] };
    }
  );

  // Native Notion charts (Views API) -- see connectors/notion/chart_tool.js.
  registerChartTool(server);

  // Standalone skill tool -- see connectors/skill/index.js.
  registerSkillTool(server);
}
