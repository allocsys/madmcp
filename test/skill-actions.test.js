// ---------------------------------------------------------------------------
// test/skill-actions.test.js
// ---------------------------------------------------------------------------
// Action dispatch of the skill tool (connectors/skill/actions.js) with an
// injected fake store. No Notion calls.

import { describe, it, expect, vi } from "vitest";
import { doSkill, SKILL_ACTIONS } from "../connectors/skill/actions.js";

function fakeStore(overrides = {}) {
  return {
    listSkills: vi.fn(async () => []),
    readSkill: vi.fn(async () => null),
    writeSkill: vi.fn(async () => ({ created: true, url: "https://n/1" })),
    editSkill: vi.fn(async () => null),
    deleteSkill: vi.fn(async () => null),
    ...overrides,
  };
}

describe("doSkill: action check", () => {
  it("lists the five actions", () => {
    expect(SKILL_ACTIONS).toEqual(["list", "read", "write", "edit", "delete"]);
  });

  it("rejects an unknown or missing action", async () => {
    await expect(doSkill({ action: "nope" }, fakeStore())).rejects.toThrow(/Invalid skill action/);
    await expect(doSkill({}, fakeStore())).rejects.toThrow(/Invalid skill action/);
    await expect(doSkill(undefined, fakeStore())).rejects.toThrow(/Invalid skill action/);
  });
});

describe("doSkill: list", () => {
  it("says so when there are no skills", async () => {
    expect(await doSkill({ action: "list" }, fakeStore())).toBe("No skills.");
  });

  it("lists skills sorted by name with descriptions", async () => {
    const store = fakeStore({
      listSkills: async () => [
        { name: "workflow", description: "How to ship", url: "u2" },
        { name: "deploy", description: "", url: "u1" },
      ],
    });
    expect(await doSkill({ action: "list" }, store)).toBe("Skills (2):\ndeploy\nworkflow — How to ship");
  });

  it("needs no name", async () => {
    const store = fakeStore();
    await doSkill({ action: "list" }, store);
    expect(store.listSkills).toHaveBeenCalledOnce();
  });
});

describe("doSkill: name validation", () => {
  it.each(["read", "write", "edit", "delete"])("%s rejects a missing or bad name before touching the store", async (action) => {
    const store = fakeStore();
    await expect(doSkill({ action, content: "x", edits: [{ find: "a" }] }, store)).rejects.toThrow(/'name' is required/);
    await expect(doSkill({ action, name: "Bad Name", content: "x", edits: [{ find: "a" }] }, store)).rejects.toThrow(/Invalid skill name/);
    for (const fn of Object.values(store)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("doSkill: read", () => {
  it("returns the content", async () => {
    const store = fakeStore({ readSkill: async () => ({ name: "deploy", content: "# Deploy\nsteps", truncated: false }) });
    expect(await doSkill({ action: "read", name: "deploy" }, store)).toBe("# Deploy\nsteps");
  });

  it("flags a truncated read", async () => {
    const store = fakeStore({ readSkill: async () => ({ name: "deploy", content: "partial", truncated: true }) });
    const out = await doSkill({ action: "read", name: "deploy" }, store);
    expect(out).toMatch(/^partial/);
    expect(out).toMatch(/truncated/);
  });

  it("reports a missing skill without throwing", async () => {
    expect(await doSkill({ action: "read", name: "ghost" }, fakeStore())).toBe('No skill "ghost".');
  });

  it("trims the name", async () => {
    const store = fakeStore();
    await doSkill({ action: "read", name: "  deploy  " }, store);
    expect(store.readSkill).toHaveBeenCalledWith("deploy");
  });
});

describe("doSkill: write", () => {
  it("creates and reports the url", async () => {
    const store = fakeStore();
    const out = await doSkill({ action: "write", name: "deploy", content: "  body\r\n" }, store);
    expect(out).toBe('Created skill "deploy".\nURL: https://n/1');
    expect(store.writeSkill).toHaveBeenCalledWith("deploy", "body");
  });

  it("reports an update", async () => {
    const store = fakeStore({ writeSkill: async () => ({ created: false, url: "https://n/2" }) });
    expect(await doSkill({ action: "write", name: "deploy", content: "b" }, store)).toBe('Updated skill "deploy".\nURL: https://n/2');
  });

  it("rejects empty content before touching the store", async () => {
    const store = fakeStore();
    await expect(doSkill({ action: "write", name: "deploy", content: "   " }, store)).rejects.toThrow(/'content' is required/);
    expect(store.writeSkill).not.toHaveBeenCalled();
  });
});

describe("doSkill: edit", () => {
  const edits = [{ find: "a", replace: "b" }];

  it("reports counts with singular and plural forms", async () => {
    const one = fakeStore({ editSkill: async () => ({ changed: true, replaced: 1, deleted: 0, url: "u" }) });
    expect(await doSkill({ action: "edit", name: "deploy", edits }, one)).toBe('Edited "deploy": 1 replacement, 0 deletions.\nURL: u');
    const many = fakeStore({ editSkill: async () => ({ changed: true, replaced: 2, deleted: 1, url: "u" }) });
    expect(await doSkill({ action: "edit", name: "deploy", edits }, many)).toBe('Edited "deploy": 2 replacements, 1 deletion.\nURL: u');
  });

  it("says when nothing changed", async () => {
    const store = fakeStore({ editSkill: async () => ({ changed: false, replaced: 0, deleted: 0, url: "u" }) });
    expect(await doSkill({ action: "edit", name: "deploy", edits }, store)).toMatch(/no change/);
  });

  it("points to write when the skill is missing", async () => {
    expect(await doSkill({ action: "edit", name: "ghost", edits }, fakeStore())).toBe('No skill "ghost". Use write to create it.');
  });

  it("passes the edits through to the store", async () => {
    const store = fakeStore();
    await doSkill({ action: "edit", name: "deploy", edits }, store);
    expect(store.editSkill).toHaveBeenCalledWith("deploy", edits);
  });
});

describe("doSkill: delete", () => {
  it("confirms a delete", async () => {
    const store = fakeStore({ deleteSkill: async () => ({ url: "u" }) });
    expect(await doSkill({ action: "delete", name: "deploy" }, store)).toBe('Deleted skill "deploy" (page archived).');
  });

  it("reports a missing skill", async () => {
    expect(await doSkill({ action: "delete", name: "ghost" }, fakeStore())).toBe('No skill "ghost".');
  });
});

describe("doSkill: store errors", () => {
  it("lets store errors through", async () => {
    const store = fakeStore({ readSkill: async () => { throw new Error("Notion 500"); } });
    await expect(doSkill({ action: "read", name: "deploy" }, store)).rejects.toThrow("Notion 500");
  });
});
