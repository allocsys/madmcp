// connectors/notion/pages.js

import { NOTION_CHANGELOG_ENABLED, NOTION_INDEX_DATABASE_ID } from "../../config.js";
import { buildChangelogEntryText, buildMarkerBlocks, buildRelationBlocks, buildSyncRangeBlocks, buildSyncStartText, chunkRichText, entityMarkerBlock, findCheckpointRange, findPageByEntityId, findSyncRange, isChangelogEntryText, isCommitLogMarkerText, notionBlockPlainText, notionPageTitle, notionRequest, parseMarkers, parseRelationBlocks, statusMarkerBlock, textBlock } from "./client.js";
import { contentToLines, resolveRange } from "./block_range.js";
import { extractTags, findLinkCandidates } from "./linking.js";
import { fetchPageMarkdown, patchPageMarkdown, withPreservedMarkers } from "./markdown.js";
import { findSimilarPages, searchPagesByContent } from "./embed_queries.js";
import { triggerNotionEmbed } from "./embed_client.js";
import { withLock } from "../shared/lock.js";
import { SLUG_LIKE_TITLE, appendBlocks, archiveIndexRowsForPage, deleteBlocks, embedAfter, readAllBlocks, restoreIndexRowForPage, swapRangeContent, triggerEmbedForPage, upsertIndexRow } from "./page_blocks.js";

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
export async function runSequentially(items, fn) {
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
export const LAZY_EMBED_CAP = 2;
// Max content-only (semantic) hits added to one search; each costs a page read.
const CONTENT_HIT_CAP = 5;

export const bareId = (id) => String(id || "").replace(/-/g, "");

// Entity Index rows are pages titled with an entity_id: bookkeeping, not results.
export const isIndexRow = (r) => bareId(r.parent?.database_id) === bareId(NOTION_INDEX_DATABASE_ID);

export function titleHasAllWords(title, query) {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const haystack = title.toLowerCase();
  return words.length > 0 && words.every((w) => haystack.includes(w));
}

// Pages found by content similarity that Notion's title search did not return.
// Best-effort: any failure is logged and yields fewer (or no) hits.
export async function findContentHits(query, known) {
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
