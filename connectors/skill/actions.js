// ---------------------------------------------------------------------------
// connectors/skill/actions.js
// ---------------------------------------------------------------------------
// Action dispatch for the `skill` tool: validates input, calls the store and
// formats the reply text. The store is injectable so tests need no Notion.
// ---------------------------------------------------------------------------

import * as defaultStore from "./store.js";
import { validateName, validateContent, formatList } from "./format.js";

export const SKILL_ACTIONS = ["list", "read", "write", "edit", "delete"];

const missing = (name, hint) => `No skill "${name}".${hint ? ` ${hint}` : ""}`;

export async function doSkill({ action, name, content, edits } = {}, store = defaultStore) {
  if (!SKILL_ACTIONS.includes(action)) {
    throw new Error(`Invalid skill action: "${action}". Use one of: ${SKILL_ACTIONS.join(", ")}.`);
  }
  if (action === "list") return formatList(await store.listSkills());

  const n = validateName(name);

  if (action === "read") {
    const skill = await store.readSkill(n);
    if (!skill) return missing(n);
    return skill.truncated ? `${skill.content}\n\n(Notion truncated this page; the text above is partial.)` : skill.content;
  }
  if (action === "write") {
    const text = validateContent(content);
    const r = await store.writeSkill(n, text);
    return `${r.created ? "Created" : "Updated"} skill "${n}".\nURL: ${r.url}`;
  }
  if (action === "edit") {
    const r = await store.editSkill(n, edits);
    if (!r) return missing(n, "Use write to create it.");
    if (!r.changed) return `Edit made no change to "${n}"; nothing written.`;
    const part = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
    return `Edited "${n}": ${part(r.replaced, "replacement")}, ${part(r.deleted, "deletion")}.\nURL: ${r.url}`;
  }
  // delete
  const r = await store.deleteSkill(n);
  if (!r) return missing(n);
  return `Deleted skill "${n}" (page archived).`;
}
