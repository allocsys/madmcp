// connectors/notion/checkpoint.js

import { COMMIT_LOG_ENABLED, NOTION_CHECKPOINTS_PARENT_PAGE_ID, NOTION_INDEX_DATABASE_ID } from "../../config.js";
import { COMMIT_LOG_MARKER_TEXT, buildCheckpointRangeBlocks, buildCheckpointStartText, findCheckpointRange, findPageByEntityId, isCommitLogMarkerText, notionBlockPlainText, notionBlocksToText, notionRequest, notionRichTextToString, textBlock } from "./client.js";
import { addTodos, clearDoneTodos, listOpenTodos, openTodoCount, setTodoState } from "./todo.js";
import { applyLineEdit, contentToLines } from "./block_range.js";
import { trimCommitLogBlocks } from "./commit_log.js";
import { withLock } from "../shared/lock.js";
import { appendBlocks, deleteBlocks, diffRangeContent, readAllBlocks, swapRangeContent } from "./page_blocks.js";
import { doCreatePage } from "./pages.js";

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

// Index of the commit-log marker paragraph before the checkpoint start
// marker (block index `startIdx`), or -1 when there is none.
function findCommitLogMarkerIndex(blocks, startIdx) {
  for (let i = 0; i < startIdx; i++) {
    if (blocks[i].type === "paragraph" && isCommitLogMarkerText(notionBlockPlainText(blocks[i]))) return i;
  }
  return -1;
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
        ? [COMMIT_LOG_MARKER_TEXT, buildCheckpointStartText(updated_at), ...notesLines.filter(Boolean), "\u2705 End synced checkpoint"]
        : [buildCheckpointStartText(updated_at), ...notesLines.filter(Boolean), "\u2705 End synced checkpoint"];
      const contentText = contentLines.join("\n");
      const created = await doCreatePage({
        parent_id: NOTION_CHECKPOINTS_PARENT_PAGE_ID,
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
          const logMarkerIdx = findCommitLogMarkerIndex(blocks, startIdx);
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
    const mIdx = findCommitLogMarkerIndex(blocks, startIdx);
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
    const mIdx = findCommitLogMarkerIndex(blocks, startIdx);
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
