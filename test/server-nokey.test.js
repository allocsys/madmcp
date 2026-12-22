import { describe, it, expect, vi } from "vitest";

describe("auth with MCP_SHARED_KEY unset", () => {
  it.each([["post", "/mcp"], ["post", "/mcp/anything"], ["get", "/"]])(
    "refuses %s %s with 503",
    async (method, path) => {
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("MCP_SHARED_KEY", "");
      const { app } = await import("../server.js");
      const { default: request } = await import("supertest");
      const res = await request(app)[method](path);
      expect(res.status).toBe(503);
    },
  );
});
