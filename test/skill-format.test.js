// ---------------------------------------------------------------------------
// test/skill-format.test.js
// ---------------------------------------------------------------------------
// Pure helpers of the skill tool (connectors/skill/format.js). No I/O.

import { describe, it, expect } from "vitest";
import {
  SKILL_INDEX_TAG, ENTITY_PREFIX, MAX_CONTENT_CHARS, MAX_DESCRIPTION_CHARS,
  validateName, entityIdFor, nameFromEntityId, validateContent, describeSkill, applyEdits, formatList,
} from "../connectors/skill/format.js";

describe("constants", () => {
  it("uses its own tag, distinct from the checkpoint tag", () => {
    expect(SKILL_INDEX_TAG).toBe("madmcp-skill");
    expect(SKILL_INDEX_TAG).not.toBe("madmcp-checkpoint");
    expect(ENTITY_PREFIX).toBe("skill:");
  });
});

describe("validateName", () => {
  it("accepts lowercase slugs and trims", () => {
    expect(validateName("deploy")).toBe("deploy");
    expect(validateName("  deploy-notes-2 ")).toBe("deploy-notes-2");
  });

  it("rejects empty, non-string and malformed names", () => {
    expect(() => validateName(undefined)).toThrow(/required/);
    expect(() => validateName("  ")).toThrow(/required/);
    for (const bad of ["Deploy", "a b", "a--b", "-a", "a-", "a_b", "skill:x", "a/b"]) {
      expect(() => validateName(bad)).toThrow(/Invalid skill name/);
    }
  });

  it("rejects names over 64 chars", () => {
    expect(validateName("a".repeat(64))).toHaveLength(64);
    expect(() => validateName("a".repeat(65))).toThrow(/Invalid skill name/);
  });
});

describe("entity ids", () => {
  it("round-trips a name", () => {
    expect(entityIdFor("deploy")).toBe("skill:deploy");
    expect(nameFromEntityId("skill:deploy")).toBe("deploy");
  });

  it("returns null for non-skill or malformed ids", () => {
    expect(nameFromEntityId("checkpoint-latest")).toBeNull();
    expect(nameFromEntityId("skill:")).toBeNull();
    expect(nameFromEntityId("skill:Bad Name")).toBeNull();
    expect(nameFromEntityId(undefined)).toBeNull();
  });

  it("entityIdFor validates the name", () => {
    expect(() => entityIdFor("Bad Name")).toThrow(/Invalid skill name/);
  });
});

describe("validateContent", () => {
  it("normalises line endings and trims", () => {
    expect(validateContent("\r\n a\r\nb \n\n")).toBe("a\nb");
  });

  it("rejects empty and non-string content", () => {
    expect(() => validateContent("")).toThrow(/required/);
    expect(() => validateContent("  \n ")).toThrow(/required/);
    expect(() => validateContent(null)).toThrow(/required/);
  });

  it("enforces the size limit", () => {
    expect(validateContent("x".repeat(MAX_CONTENT_CHARS))).toHaveLength(MAX_CONTENT_CHARS);
    expect(() => validateContent("x".repeat(MAX_CONTENT_CHARS + 1))).toThrow(/limit/);
  });
});

describe("describeSkill", () => {
  it("uses the first non-empty line", () => {
    expect(describeSkill("\n\nHow to deploy\nmore")).toBe("How to deploy");
  });

  it("strips heading marks, fences and a description label", () => {
    expect(describeSkill("## Deploy steps")).toBe("Deploy steps");
    expect(describeSkill("---\ndescription: Deploy steps\n---\nbody")).toBe("Deploy steps");
  });

  it("truncates long lines", () => {
    const d = describeSkill("y".repeat(500));
    expect(d).toHaveLength(MAX_DESCRIPTION_CHARS);
    expect(d.endsWith("…")).toBe(true);
  });

  it("returns an empty string when there is no text", () => {
    expect(describeSkill("")).toBe("");
    expect(describeSkill("---\n#\n")).toBe("");
    expect(describeSkill(undefined)).toBe("");
  });
});

describe("applyEdits", () => {
  it("replaces a unique match and counts it", () => {
    expect(applyEdits("a b c", [{ find: "b", replace: "X" }])).toEqual({ text: "a X c", replaced: 1, deleted: 0 });
  });

  it("deletes when replace is omitted", () => {
    expect(applyEdits("a b c", [{ find: " b" }])).toEqual({ text: "a c", replaced: 0, deleted: 1 });
  });

  it("applies edits in order", () => {
    expect(applyEdits("one", [{ find: "one", replace: "two" }, { find: "two", replace: "three" }]).text).toBe("three");
  });

  it("requires a unique match unless replace_all", () => {
    expect(() => applyEdits("x x", [{ find: "x", replace: "y" }])).toThrow(/matches 2 places/);
    expect(applyEdits("x x", [{ find: "x", replace: "y", replace_all: true }])).toEqual({ text: "y y", replaced: 2, deleted: 0 });
  });

  it("is all-or-nothing: a later failure throws", () => {
    expect(() => applyEdits("abc", [{ find: "a", replace: "z" }, { find: "nope", replace: "q" }])).toThrow(/edit #2.*not found/);
  });

  it("keeps $ patterns literal", () => {
    expect(applyEdits("cost", [{ find: "cost", replace: "$& $1" }]).text).toBe("$& $1");
  });

  it("validates the edits array and each edit", () => {
    expect(() => applyEdits("a", [])).toThrow(/non-empty array/);
    expect(() => applyEdits("a", undefined)).toThrow(/non-empty array/);
    expect(() => applyEdits("a", [{ find: "" }])).toThrow(/edit #1.*'find'/);
    expect(() => applyEdits("a", [{ find: "a", replace: 5 }])).toThrow(/edit #1.*'replace'/);
  });
});

describe("formatList", () => {
  it("reports an empty list", () => {
    expect(formatList([])).toBe("No skills.");
  });

  it("sorts by name and omits an empty description", () => {
    const out = formatList([
      { name: "workflow", description: "Branch and PR flow" },
      { name: "deploy", description: "" },
    ]);
    expect(out).toBe("Skills (2):\ndeploy\nworkflow — Branch and PR flow");
  });
});
