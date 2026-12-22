import { describe, it, expect, vi, afterEach } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

async function load(checkpoints) {
  vi.stubEnv("NOTION_SYNC_PARENT_PAGE_ID", "sync-parent");
  vi.stubEnv("NOTION_CHECKPOINTS_PARENT_PAGE_ID", checkpoints);
  vi.resetModules();
  return import("../config.js");
}

describe("NOTION_CHECKPOINTS_PARENT_PAGE_ID", () => {
  it("uses its own env var when set", async () => {
    expect((await load("folder")).NOTION_CHECKPOINTS_PARENT_PAGE_ID).toBe("folder");
  });
  it("falls back to the sync parent", async () => {
    expect((await load("")).NOTION_CHECKPOINTS_PARENT_PAGE_ID).toBe("sync-parent");
  });
});
