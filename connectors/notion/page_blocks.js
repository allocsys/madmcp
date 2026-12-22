// connectors/notion/page_blocks.js

import { NOTION_INDEX_DATABASE_ID } from "../../config.js";
import { chunkRichText, findCheckpointRange, findPageByEntityId, notionBlockPlainText, notionBlocksToText, notionPageTitle, notionRequest, notionRichTextToString, parseMarkers, textBlock } from "./client.js";
import { fetchPageMarkdown, splitChangelog } from "./markdown.js";
import { triggerNotionEmbed } from "./embed_client.js";
import { waitUntil } from "@vercel/functions";
import { CHECKPOINT_INDEX_TAG } from "./checkpoint.js";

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
export function embedAfter(promise, awaitEmbed) {
  if (awaitEmbed) return promise;
  try { waitUntil(promise); } catch { /* no request context: promise still runs */ }
  return undefined;
}

export async function triggerEmbedForPage(page_id) {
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

export const STATUS_VALUES = ["open", "resolved", "superseded"];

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
export const SLUG_LIKE_TITLE = /^[a-z0-9]+(?:-[a-z0-9]+){2,}$/;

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
export async function appendBlocks(page_id, children, { after } = {}) {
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
export async function deleteBlocks(ids, concurrency = 3) {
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
export async function swapRangeContent({ page_id, range, contentBlocks, startText }) {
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
export async function diffRangeContent({ page_id, range, blocks, newLines, startText }) {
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
export function notionErrorStatus(err) {
  const m = /\((\d{3})\)/.exec(err?.message || "");
  return m ? Number(m[1]) : null;
}

// N7: Notion's page_size max is 100; clamp instead of sending a 400.
export function clampPageSize(value, fallback) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1), 100);
}

// N1: upsert (not blind append) of an Entity Index row. If a row already
// exists for this entity_id its PageId/Url are updated in place (Tags are left
// alone); otherwise a new row is created via appendIndexEntry. Returns an
// error string or null, same contract as appendIndexEntry.
// knownRowId: undefined = look the row up; null = caller just checked, there is
// none (skips the query); string = update that row.
export async function upsertIndexRow({ entity_id, page_id, url, tags, knownRowId }) {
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
export async function archiveIndexRowsForPage(page_id) {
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
export async function restoreIndexRowForPage(page) {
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
