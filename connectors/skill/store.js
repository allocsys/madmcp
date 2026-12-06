// ---------------------------------------------------------------------------
// connectors/skill/store.js
// ---------------------------------------------------------------------------
// Notion persistence for the `skill` tool. One skill = one Notion page under
// NOTION_SKILLS_PARENT_PAGE_ID: the title is the skill name, the body is plain
// markdown (read and written through the page-markdown API).
//
// Lookup goes through the Entity Index database, like every entity-tracked
// page, but with its OWN tag (SKILL_INDEX_TAG) and entity_id prefix
// ("skill:"), so skills never show up in `checkpoint list` and checkpoints
// never show up in `skill list`. Only the low-level notion client and markdown
// helpers are imported here, never notion/tools.js.
// ---------------------------------------------------------------------------

import { NOTION_INDEX_DATABASE_ID, NOTION_SKILLS_PARENT_PAGE_ID } from "../../config.js";
import { notionRequest, findPageByEntityId, notionRichTextToString } from "../notion/client.js";
import { fetchPageMarkdown, patchPageMarkdown } from "../notion/markdown.js";
import { SKILL_INDEX_TAG, entityIdFor, nameFromEntityId, describeSkill, validateContent, applyEdits } from "./format.js";

const MAX_LIST_PAGES = 10;
const DESCRIBE_CONCURRENCY = 3;

const rt = (text) => ({ rich_text: [{ text: { content: text } }] });
const live = (found) => (found && !found.archived ? found : null);

// Notion rejects a multi_select filter whose option does not exist yet. The
// skill tag option is only created by the first write, so before that a list
// means "no skills", not an error.
export function isMissingTagOption(err) {
  return /multi_select option .* not found/i.test(err?.message || "");
}

async function archivePage(id) {
  await notionRequest(`/pages/${id}`, { method: "PATCH", body: { archived: true } });
}

async function indexRows(entityId) {
  const data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, {
    method: "POST",
    body: { filter: { property: "EntityId", rich_text: { equals: entityId } }, page_size: 20 },
  });
  return data?.results || [];
}

// Points the skill's index row at `pageId` (updating the row in place if one
// exists, creating it otherwise) and makes sure it carries the skill tag.
async function upsertIndexRow({ entityId, pageId, url }) {
  const props = {
    PageId: rt(pageId),
    Url: { url: url || null },
    Tags: { multi_select: [{ name: SKILL_INDEX_TAG }] },
  };
  const rows = await indexRows(entityId);
  if (rows.length) {
    await notionRequest(`/pages/${rows[0].id}`, { method: "PATCH", body: { properties: props } });
    return;
  }
  await notionRequest("/pages", {
    method: "POST",
    body: {
      parent: { database_id: NOTION_INDEX_DATABASE_ID },
      properties: { Name: { title: [{ text: { content: entityId } }] }, EntityId: rt(entityId), ...props },
    },
  });
}

async function readBody(pageId) {
  const md = await fetchPageMarkdown(pageId);
  if (!md) throw new Error("Notion returned no markdown for this skill page.");
  return md;
}

async function setBody(pageId, content) {
  await patchPageMarkdown(pageId, { type: "replace_content", replace_content: { new_str: content } });
}

// New page + body + index row. If the body or the row fails, the new page is
// archived again so no orphan page is left behind.
async function createSkill(name, content) {
  const entityId = entityIdFor(name);
  const page = await notionRequest("/pages", {
    method: "POST",
    body: {
      parent: { page_id: NOTION_SKILLS_PARENT_PAGE_ID },
      properties: { title: { title: [{ text: { content: name } }] } },
    },
  });
  try {
    await patchPageMarkdown(page.id, { type: "insert_content", insert_content: { content, position: { type: "end" } } });
    await upsertIndexRow({ entityId, pageId: page.id, url: page.url });
  } catch (err) {
    try { await archivePage(page.id); } catch { /* best effort: the original error matters more */ }
    throw err;
  }
  return { url: page.url };
}

// Creates or fully replaces a skill. Returns { created, url }.
export async function writeSkill(name, content) {
  const found = live(await findPageByEntityId(entityIdFor(name)));
  if (!found) {
    const { url } = await createSkill(name, content);
    return { created: true, url };
  }
  await setBody(found.pageId, content);
  return { created: false, url: found.url };
}

// Returns { name, pageId, url, content, truncated } or null when missing.
export async function readSkill(name) {
  const found = live(await findPageByEntityId(entityIdFor(name)));
  if (!found) return null;
  const md = await readBody(found.pageId);
  return { name, pageId: found.pageId, url: found.url, content: md.markdown.trim(), truncated: md.truncated };
}

// Literal find/replace edits (all-or-nothing). Returns null when the skill is
// missing, else { changed, replaced, deleted, url }.
export async function editSkill(name, edits) {
  const current = await readSkill(name);
  if (!current) return null;
  if (current.truncated) {
    throw new Error(`Skill "${name}" is too large to edit safely (Notion truncated the read). Use write to replace it in full.`);
  }
  const { text, replaced, deleted } = applyEdits(current.content, edits);
  if (text === current.content) return { changed: false, replaced: 0, deleted: 0, url: current.url };
  await setBody(current.pageId, validateContent(text));
  return { changed: true, replaced, deleted, url: current.url };
}

// Archives the page, then its index row(s). Returns null when the skill has no
// index row at all. A page that was already archived elsewhere still gets its
// row cleaned up.
export async function deleteSkill(name) {
  const entityId = entityIdFor(name);
  const found = await findPageByEntityId(entityId);
  if (!found) return null;
  if (!found.archived) await archivePage(found.pageId);
  for (const row of await indexRows(entityId)) await archivePage(row.id);
  return { url: found.url };
}

// One filtered index query (paginated), then one markdown read per skill for
// its description, 3 at a time. A page that cannot be read is still listed.
// Returns [{ name, description, url }].
export async function listSkills() {
  const entries = [];
  let cursor;
  for (let i = 0; i < MAX_LIST_PAGES; i++) {
    const body = { filter: { property: "Tags", multi_select: { contains: SKILL_INDEX_TAG } }, page_size: 100 };
    if (cursor) body.start_cursor = cursor;
    let data;
    try {
      data = await notionRequest(`/databases/${NOTION_INDEX_DATABASE_ID}/query`, { method: "POST", body });
    } catch (err) {
      if (isMissingTagOption(err)) return [];
      throw err;
    }
    for (const row of data?.results || []) {
      const name = nameFromEntityId(notionRichTextToString(row.properties?.EntityId?.rich_text || []));
      const pageId = notionRichTextToString(row.properties?.PageId?.rich_text || []);
      if (name && pageId) entries.push({ name, pageId, url: row.properties?.Url?.url || "" });
    }
    if (!data?.has_more || !data.next_cursor) break;
    cursor = data.next_cursor;
  }
  const skills = entries.map((e) => ({ name: e.name, description: "", url: e.url }));
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      const i = next++;
      try {
        const md = await fetchPageMarkdown(entries[i].pageId);
        skills[i].description = md ? describeSkill(md.markdown) : "";
      } catch {
        skills[i].description = "(unreadable)";
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DESCRIBE_CONCURRENCY, entries.length) }, worker));
  return skills;
}
