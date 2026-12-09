// ---------------------------------------------------------------------------
// test/notion-checkpoint-lock.test.js
// ---------------------------------------------------------------------------
// Checkpoint actions are serialized per key, so parallel edit/append/todo/save
// calls cannot read the same notes and overwrite each other. Different keys
// still run in parallel. Only notionRequest is mocked; "append" on a key with
// no page does one slow index lookup and returns, which is enough to observe
// whether two calls overlapped.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { doCheckpoint } from "../connectors/notion/tools.js";
import * as client from "../connectors/notion/client.js";

vi.mock("../connectors/notion/client.js", async (importOriginal) => {
  const actual = await importOriginal();
  const mockedNotionRequest = vi.fn();
  actual.clientInternals.notionRequest = mockedNotionRequest;
  return {
    ...actual,
    notionRequest: mockedNotionRequest,
  };
});

const INDEX_QUERY_RE = /^\/databases\/.*\/query$/;

let inFlight = 0;
let maxInFlight = 0;

function mockSlowEmptyIndex() {
  inFlight = 0;
  maxInFlight = 0;
  client.notionRequest.mockImplementation(async (path) => {
    if (!INDEX_QUERY_RE.test(path)) throw new Error(`Unexpected notionRequest call: ${path}`);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 20));
    inFlight--;
    return { results: [] };
  });
}

describe("Notion checkpoint per-key lock", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs two actions on the same key one at a time", async () => {
    mockSlowEmptyIndex();

    const [a, b] = await Promise.all([
      doCheckpoint({ action: "append", key: "same", notes: "x" }),
      doCheckpoint({ action: "append", key: "same", notes: "y" }),
    ]);

    expect(a).toContain("No checkpoint found");
    expect(b).toContain("No checkpoint found");
    expect(maxInFlight).toBe(1);
  });

  it("still runs actions on different keys in parallel", async () => {
    mockSlowEmptyIndex();

    await Promise.all([
      doCheckpoint({ action: "append", key: "one", notes: "x" }),
      doCheckpoint({ action: "append", key: "two", notes: "y" }),
    ]);

    expect(maxInFlight).toBe(2);
  });

  it("does not deadlock on park/unpark with crossed keys", async () => {
    mockSlowEmptyIndex();

    const results = await Promise.all([
      doCheckpoint({ action: "park", key: "a", to: "b" }),
      doCheckpoint({ action: "park", key: "b", to: "a" }),
    ]);

    expect(results.every((r) => r.includes("nothing parked"))).toBe(true);
  });
});
