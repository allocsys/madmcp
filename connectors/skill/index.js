// ---------------------------------------------------------------------------
// connectors/skill/index.js
// ---------------------------------------------------------------------------
// Registers the standalone `skill` MCP tool: named markdown instructions kept
// as Notion pages under NOTION_SKILLS_PARENT_PAGE_ID. Glue only: actions.js
// validates and formats, store.js talks to Notion.
// ---------------------------------------------------------------------------

import { z } from "zod";
import { NOTION_SKILLS_PARENT_PAGE_ID } from "../../config.js";
import { doSkill, SKILL_ACTIONS } from "./actions.js";

export async function runSkillAction(args, store) {
  if (!NOTION_SKILLS_PARENT_PAGE_ID && store === undefined) {
    throw new Error("NOTION_SKILLS_PARENT_PAGE_ID is not set. Create a Notion Skills parent page, share it with the integration and set the env var.");
  }
  return doSkill(args, store);
}

export function register(server) {
  server.tool(
    "skill",
    "DOES: Read and manage named skills (reusable markdown instructions) stored in Notion. Use `action` to pick: 'list' shows all skills with a one-line description; 'read' returns one skill's text; 'write' creates or fully replaces a skill; 'edit' applies literal find/replace edits; 'delete' archives a skill. 'write', 'edit' and 'delete' MUTATE Notion state.\nRULE: 'read', 'write', 'edit', 'delete' need name. 'write' needs content (markdown). 'edit' needs edits [{find, replace?, replace_all?}]; all-or-nothing, find must match exactly once unless replace_all, omit replace to delete.\nRULE: skills are separate from checkpoints; use checkpoint for session state, skill for stable how-to knowledge.",
    {
      action:  z.enum(SKILL_ACTIONS).describe("Which operation to perform."),
      name:    z.string().optional().describe("Skill name. Required for read, write, edit, delete."),
      content: z.string().optional().describe("'write' only: full markdown body."),
      edits:   z.array(z.object({
        find:        z.string().min(1).describe("Exact text; must match once unless replace_all."),
        replace:     z.string().optional().describe("Replacement; omit to delete the match."),
        replace_all: z.boolean().optional().describe("Replace every match."),
      })).optional().describe("'edit' only: edits applied in order, all-or-nothing."),
    },
    async (args) => {
      try {
        return { content: [{ type: "text", text: await runSkillAction(args) }] };
      } catch (err) {
        return { content: [{ type: "text", text: err?.message || String(err) }], isError: true };
      }
    }
  );
}
