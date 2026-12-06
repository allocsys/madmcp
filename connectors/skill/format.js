// ---------------------------------------------------------------------------
// connectors/skill/format.js
// ---------------------------------------------------------------------------
// Pure helpers for the `skill` tool. No I/O: name rules, entity ids, content
// checks, one-line descriptions, find/replace edits and list output.
// A skill is one Notion page whose title is the skill name and whose body is
// markdown. Its description is the first non-empty line of the body.
// ---------------------------------------------------------------------------

export const SKILL_INDEX_TAG = "madmcp-skill";
export const ENTITY_PREFIX = "skill:";
export const MAX_NAME_LENGTH = 64;
export const MAX_CONTENT_CHARS = 50000;
export const MAX_DESCRIPTION_CHARS = 120;

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const trunc = (s, n = 60) => (s.length > n ? `${s.slice(0, n)}…` : s);

// Returns the trimmed name, or throws.
export function validateName(name) {
  if (typeof name !== "string" || !name.trim()) throw new Error("'name' is required.");
  const n = name.trim();
  if (n.length > MAX_NAME_LENGTH || !NAME_RE.test(n)) {
    throw new Error(`Invalid skill name "${trunc(n)}": use lowercase letters, digits and single hyphens, max ${MAX_NAME_LENGTH} chars (e.g. "deploy-notes").`);
  }
  return n;
}

export function entityIdFor(name) {
  return ENTITY_PREFIX + validateName(name);
}

// Inverse of entityIdFor; null when the id is not a skill id.
export function nameFromEntityId(entityId) {
  if (typeof entityId !== "string" || !entityId.startsWith(ENTITY_PREFIX)) return null;
  const name = entityId.slice(ENTITY_PREFIX.length);
  return NAME_RE.test(name) && name.length <= MAX_NAME_LENGTH ? name : null;
}

// Normalises line endings and outer whitespace. Throws on empty/oversized.
export function validateContent(content) {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("'content' is required and cannot be empty.");
  }
  const text = content.replace(/\r\n?/g, "\n").trim();
  if (text.length > MAX_CONTENT_CHARS) {
    throw new Error(`Skill content is ${text.length} chars; the limit is ${MAX_CONTENT_CHARS}. Split it into several skills.`);
  }
  return text;
}

// First non-empty line, minus heading marks, a '---' fence line and a leading
// 'description:' label, cut to MAX_DESCRIPTION_CHARS.
export function describeSkill(content) {
  for (const raw of String(content ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || /^-{3,}$/.test(line)) continue;
    const text = line.replace(/^#{1,6}\s*/, "").replace(/^description:\s*/i, "").trim();
    if (!text) continue;
    return text.length > MAX_DESCRIPTION_CHARS ? `${text.slice(0, MAX_DESCRIPTION_CHARS - 1)}…` : text;
  }
  return "";
}

// Literal find/replace edits applied in order, all-or-nothing. Without
// replace_all, `find` must match exactly once. An omitted `replace` deletes.
// Returns { text, replaced, deleted }; throws before anything is applied.
export function applyEdits(text, edits) {
  if (!Array.isArray(edits) || !edits.length) {
    throw new Error("edit requires 'edits' (a non-empty array of { find, replace, replace_all }).");
  }
  let out = text;
  let replaced = 0;
  let deleted = 0;
  for (const [i, e] of edits.entries()) {
    const n = i + 1;
    const find = e?.find;
    if (typeof find !== "string" || !find) throw new Error(`Edit aborted, nothing written — edit #${n}: 'find' must be a non-empty string.`);
    const replace = e.replace ?? "";
    if (typeof replace !== "string") throw new Error(`Edit aborted, nothing written — edit #${n}: 'replace' must be a string.`);
    const count = out.split(find).length - 1;
    if (count === 0) throw new Error(`Edit aborted, nothing written — edit #${n}: "${trunc(find)}" was not found.`);
    if (count > 1 && !e.replace_all) {
      throw new Error(`Edit aborted, nothing written — edit #${n}: "${trunc(find)}" matches ${count} places. Make 'find' longer so it is unique, or set replace_all.`);
    }
    // split/join and a function replacer keep '$&' and friends literal.
    out = e.replace_all ? out.split(find).join(replace) : out.replace(find, () => replace);
    const hits = e.replace_all ? count : 1;
    if (replace === "") deleted += hits;
    else replaced += hits;
  }
  return { text: out, replaced, deleted };
}

// skills: [{ name, description }] -> one line per skill, sorted by name.
export function formatList(skills) {
  if (!skills.length) return "No skills.";
  const rows = [...skills]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => (s.description ? `${s.name} — ${s.description}` : s.name));
  return `Skills (${rows.length}):\n${rows.join("\n")}`;
}
