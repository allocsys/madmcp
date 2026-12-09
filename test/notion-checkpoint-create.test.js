// ---------------------------------------------------------------------------
// test/notion-checkpoint-create.test.js
// ---------------------------------------------------------------------------
// Creating a checkpoint page must be lean (no fuzzy-dedup / link-candidate
// searches, so no auto relations), must not embed into Neon, and must not hide
// a failed index write behind a plain success message.
// Same mocking strategy as test/notion-checkpoint-title.test.js.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { doCheckpoint } from "../connectors/notion/tools.js";
import * as client from "../connectors/notion/client.js";
import { triggerNotionEmbed } from "../connectors/notion/embed_client.js";
import { findLinkCandidates } from "../connectors/notion/linking.js";
import { findSimilarPages } from "../connectors/notion/embed_queries.js";

vi.mock("../connectors/notion/client.js", async (importOriginal) => {
  const actual = await importOriginal();
  const mockedNotionRequest = vi.fn();
  actual.clientInternals.notionRequest = mockedNotionRequest;
  return {
    ...actual,
    notionRequest: mockedNotionRequest,
  };
});
vi.mock("../connectors/notion/embed_client.js", () => ({ triggerNotionEmbed: vi.fn(async () => {}) }));
vi.mock("../connectors/notion/linking.js", async (importOriginal) => ({
  ...(await importOriginal()),
  findLinkCandidates: vi.fn(async () => ({ strong: [], medium: [] })),
}));
vi.mock("../connectors/notion/embed_queries.js", async (importOriginal) => ({
  ...(await importOriginal()),
  findSimilarPages: vi.fn(async () => []),
}));

const INDEX_QUERY_RE = /^\/databases\/.*\/query$/;

function mockEmptyWorkspace({ failIndexWrite = false } = {}) {
  client.notionRequest.mockImplementation(async (path, opts = {}) => {
    const method = opts.method || "GET";
    if (INDEX_QUERY_RE.test(path)) return { results: [] };
    if (path === "/pages" && method === "POST") {
      if (opts.body?.parent?.database_id) {
        if (failIndexWrite) throw new Error("Notion API error (500): index down");
        return { id: "index-row-new" };
      }
      return { id: "page-new", url: "https://notion.so/page-new" };
    }
    if (/^\/pages\/[\w-]+$/.test(path) && method === "PATCH") return {};
    if (/^\/blocks\/[\w-]+\/children/.test(path) && method === "PATCH") return {};
    throw new Error(`Unexpected notionRequest call in this test: ${method} ${path}`);
  });
}

describe("Notion checkpoint create path", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates lean: no dedup/link searches and no embed", async () => {
    mockEmptyWorkspace();

    const result = await doCheckpoint({ action: "save", key: "lean-key", notes: "some notes" });

    expect(result).toContain("Checkpoint saved successfully");
    expect(result).toContain("https://notion.so/page-new");
    expect(findSimilarPages).not.toHaveBeenCalled();
    expect(findLinkCandidates).not.toHaveBeenCalled();
    expect(triggerNotionEmbed).not.toHaveBeenCalled();
  });

  it("warns when the index entry could not be written", async () => {
    mockEmptyWorkspace({ failIndexWrite: true });

    const result = await doCheckpoint({ action: "save", key: "unindexed", notes: "some notes" });

    expect(result).toContain("Checkpoint saved successfully");
    expect(result).toContain("index entry could not be written");
    expect(result).toContain("index down");
  });
});
