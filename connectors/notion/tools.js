// ---------------------------------------------------------------------------
// connectors/notion/tools.js
// ---------------------------------------------------------------------------

import { chunkRichText, findPageByEntityId, isChangelogEntryText, notionBlocksToText, notionDatabaseTitle, notionPageTitle, notionRequest, notionRichTextToString, parseMarkers, parseRelationBlocks } from "./client.js";
import { fetchPageMarkdown, parseMarkdownMarkers, splitChangelog } from "./markdown.js";
import { paginateText } from "../output.js";
import { register as registerChartTool } from "./chart_tool.js";
import { rerankByQuery } from "./embed_queries.js";
import { z } from "zod";
import { LAZY_EMBED_CAP, bareId, doCreatePage, doUpdatePage, findContentHits, isIndexRow, replaceSyncedRange, runSequentially, titleHasAllWords } from "./pages.js";
import { STATUS_VALUES, clampPageSize, notionErrorStatus, triggerEmbedForPage, upsertIndexEntry } from "./page_blocks.js";
import { doCheckpoint } from "./checkpoint.js";
export { readAllBlocks, upsertIndexEntry } from "./page_blocks.js";
export { doCreatePage, replaceSyncedRange, doUpdatePage } from "./pages.js";
export { replaceCheckpointRange, CHECKPOINT_INDEX_TAG, doCheckpoint } from "./checkpoint.js";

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
    "DOES: Find pages or databases in your Notion workspace by keyword search or recent edit history. Mode 'search' matches titles, plus up to 5 pages by content similarity (embedded pages only). Titles containing every query word come first; others are labelled 'partial' or 'content (semantic)'. Mode 'recent' lists pages/databases sorted by most recently edited first.\nRULE for the calling model: for several pages, run notion_find and notion_read directly, one call each. Do not switch to delegate_agent unless the user asks for it.",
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
    "DOES: Read a Notion page or database by ID. Auto-detects whether the ID refers to a page or a database. For pages, returns properties, content blocks, markers, and resolved relations (only the first 5 relations are resolved; optionally the page's madmcp changelog entries if include_history is true). Blocks are read up to 100 per call -- use the cursor param for longer pages. For databases, returns schema information; rows are only returned when a filter is provided (pass `{}`-style filters like `{ property: 'Name', title: { is_not_empty: true } }` to list rows).\nRULE for the calling model: for several pages, read them directly with notion_read, one call each. Do not switch to delegate_agent unless the user asks for it.",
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
}
