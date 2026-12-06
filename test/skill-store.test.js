// ---------------------------------------------------------------------------
// test/skill-store.test.js
// ---------------------------------------------------------------------------
// listSkills (connectors/skill/store.js). Only the I/O boundaries are mocked:
// notionRequest and fetchPageMarkdown.

import { describe, it, expect, vi, beforeEach } from "vitest";
import * as client from "../connectors/notion/client.js";
import * as markdown from "../connectors/notion/markdown.js";
import { listSkills, isMissingTagOption } from "../connectors/skill/store.js";

vi.mock("../connectors/notion/client.js", async (importOriginal) => {
  const actual = await importOriginal();
  const mocked = vi.fn();
  actual.clientInternals.notionRequest = mocked;
  return { ...actual, notionRequest: mocked };
});

vi.mock("../connectors/notion/markdown.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, fetchPageMarkdown: vi.fn() };
});

const MISSING_OPTION = 'Notion API error (400): multi_select option "madmcp-skill" not found for property "Tags". Available options: "checkpoint".';

const row = (name, pageId, url) => ({
  properties: {
    EntityId: { rich_text: [{ plain_text: `skill:${name}`, text: { content: `skill:${name}` } }] },
    PageId: { rich_text: [{ plain_text: pageId, text: { content: pageId } }] },
    Url: { url },
  },
});

beforeEach(() => {
  client.notionRequest.mockReset();
  markdown.fetchPageMarkdown.mockReset();
});

describe("isMissingTagOption", () => {
  it("matches the Notion error for a missing multi_select option", () => {
    expect(isMissingTagOption(new Error(MISSING_OPTION))).toBe(true);
  });

  it("ignores other errors", () => {
    expect(isMissingTagOption(new Error("Notion API error (500): boom"))).toBe(false);
    expect(isMissingTagOption(undefined)).toBe(false);
  });
});

describe("listSkills", () => {
  it("returns no skills when the tag option does not exist yet", async () => {
    client.notionRequest.mockRejectedValue(new Error(MISSING_OPTION));
    expect(await listSkills()).toEqual([]);
    expect(markdown.fetchPageMarkdown).not.toHaveBeenCalled();
  });

  it("still throws other Notion errors", async () => {
    client.notionRequest.mockRejectedValue(new Error("Notion API error (500): boom"));
    await expect(listSkills()).rejects.toThrow(/500/);
  });

  it("lists skills with a description from the page body", async () => {
    client.notionRequest.mockResolvedValue({ results: [row("deploy", "p1", "https://n/1")], has_more: false });
    markdown.fetchPageMarkdown.mockResolvedValue({ markdown: "# How to deploy\nsteps", truncated: false });
    expect(await listSkills()).toEqual([{ name: "deploy", description: "How to deploy", url: "https://n/1" }]);
  });

  it("lists a skill whose page cannot be read", async () => {
    client.notionRequest.mockResolvedValue({ results: [row("deploy", "p1", "https://n/1")], has_more: false });
    markdown.fetchPageMarkdown.mockRejectedValue(new Error("nope"));
    expect(await listSkills()).toEqual([{ name: "deploy", description: "(unreadable)", url: "https://n/1" }]);
  });
});
