import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";

// Define hoisted configuration mock
const mockConfig = vi.hoisted(() => ({
  GEMINI_API_KEYS: ["dummy-api-key"],
  GEMINI_API: "https://generativelanguage.googleapis.com/v1beta",
  GEMINI_MODEL: "gemini-flash-latest",
  GEMINI_FALLBACK_MODELS: ["fallback-lite-1", "fallback-lite-2"],
  GEMINI_REQUEST_TIMEOUT_MS: 55000,
}));

vi.mock("../config.js", () => mockConfig);

// Mock @upstash/redis
const mockGet = vi.fn();
const mockSet = vi.fn();
vi.mock("@upstash/redis", () => {
  class MockRedis {
    constructor() {
      this.get = mockGet;
      this.set = mockSet;
    }
  }
  return {
    Redis: MockRedis,
  };
});

// Mock global fetch
const originalFetch = global.fetch;
const originalEnv = { ...process.env };

describe("Gemini Connector - Cooldown logic (cooldown.js)", () => {
  let cooldownModule;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    // Dynamically import to ensure module-level state (redisInitAttempted/redisClient) is reset
    cooldownModule = await import("../connectors/shared/cooldown.js");
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("parseRetryDelaySeconds", () => {
    it("parses retry seconds from error message", () => {
      expect(cooldownModule.parseRetryDelaySeconds("Resource has been exhausted. Please retry in 52.395004654s.")).toBe(53);
      expect(cooldownModule.parseRetryDelaySeconds("retry in 12.5s")).toBe(13);
      expect(cooldownModule.parseRetryDelaySeconds("Some random message with retry in 5s inside.")).toBe(5);
    });

    it("returns null if no retry in pattern matches", () => {
      expect(cooldownModule.parseRetryDelaySeconds("Resource exhausted, try again later.")).toBeNull();
      expect(cooldownModule.parseRetryDelaySeconds("")).toBeNull();
      expect(cooldownModule.parseRetryDelaySeconds(null)).toBeNull();
    });
  });

  describe("Redis configuration and client initialization", () => {
    it("returns null when no env vars are configured", () => {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;
      delete process.env.KV_REST_API_URL;
      delete process.env.KV_REST_API_TOKEN;

      expect(cooldownModule.isRedisConfigured()).toBe(false);
    });

    it("initializes successfully with UPSTASH_REDIS_REST_URL and TOKEN", () => {
      process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token123";

      expect(cooldownModule.isRedisConfigured()).toBe(true);
      expect(cooldownModule.getRedis()).toBeDefined();
    });

    it("initializes successfully with KV_REST_API_URL and TOKEN", () => {
      process.env.KV_REST_API_URL = "https://kv.io";
      process.env.KV_REST_API_TOKEN = "kvtoken123";

      expect(cooldownModule.isRedisConfigured()).toBe(true);
      expect(cooldownModule.getRedis()).toBeDefined();
    });
  });

  describe("isModelCoolingDown and setModelCooldown behavior", () => {
    beforeEach(() => {
      process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token123";
    });

    it("returns false if Redis is not configured", async () => {
      delete process.env.UPSTASH_REDIS_REST_URL;
      delete process.env.UPSTASH_REDIS_REST_TOKEN;

      // Re-import to trigger initialization check without env vars
      vi.resetModules();
      const freshCooldown = await import("../connectors/shared/cooldown.js");
      expect(await freshCooldown.isModelCoolingDown("some-model")).toBe(false);
    });

    it("returns false if key is not found in Redis", async () => {
      mockGet.mockResolvedValueOnce(null);
      const res = await cooldownModule.isModelCoolingDown("gemini-model-x");
      expect(res).toBe(false);
      expect(mockGet).toHaveBeenCalledWith("gemini:cooldown:gemini-model-x");
    });

    it("returns true if key is found in Redis", async () => {
      mockGet.mockResolvedValueOnce("1");
      const res = await cooldownModule.isModelCoolingDown("gemini-model-x");
      expect(res).toBe(true);
    });

    it("fails open and returns false on Redis query error", async () => {
      mockGet.mockRejectedValueOnce(new Error("Redis connection timed out"));
      const res = await cooldownModule.isModelCoolingDown("gemini-model-x");
      expect(res).toBe(false); // fails open
    });

    it("sets cooldown with specified TTL or default TTL", async () => {
      mockSet.mockResolvedValueOnce("OK");
      await cooldownModule.setModelCooldown("gemini-model-x", 30);
      expect(mockSet).toHaveBeenCalledWith("gemini:cooldown:gemini-model-x", "1", { ex: 30 });

      mockSet.mockResolvedValueOnce("OK");
      await cooldownModule.setModelCooldown("gemini-model-x", null);
      expect(mockSet).toHaveBeenCalledWith("gemini:cooldown:gemini-model-x", "1", { ex: 60 });
    });

    it("fails open and does not throw on Redis set error", async () => {
      mockSet.mockRejectedValueOnce(new Error("Redis read-only mode"));
      await expect(cooldownModule.setModelCooldown("gemini-model-x", 30)).resolves.not.toThrow();
    });
  });
});

describe("Gemini Connector - Client and Cascading Cascade (client.js)", () => {
  let clientModule;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockConfig.GEMINI_API_KEYS = ["dummy-api-key"];
    mockConfig.GEMINI_MODEL = "gemini-flash-latest";
    mockConfig.GEMINI_FALLBACK_MODELS = ["fallback-lite-1", "fallback-lite-2"];
    process.env = { ...originalEnv };

    clientModule = await import("../connectors/gemini/client.js");
  });

  afterEach(() => {
    process.env = originalEnv;
    global.fetch = originalFetch;
  });

  it("throws error if GEMINI_API_KEYS is empty", async () => {
    mockConfig.GEMINI_API_KEYS = [];
    await expect(clientModule.geminiGenerate("hello")).rejects.toThrow("No Gemini API key configured");
  });

  it("succeeds when fetch returns candidate content", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{ text: "Hello response!" }],
          },
          finishReason: "STOP",
        }],
      }),
    });

    const res = await clientModule.geminiGenerate("test prompt");
    expect(res).toBe("Hello response!");
    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toContain("gemini-flash-latest:generateContent");
    expect(init.headers["x-goog-api-key"]).toBe("dummy-api-key");
  });

  it("throws error if candidate response is empty or finished with non-stop reason", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({
        candidates: [{
          finishReason: "SAFETY",
        }],
      }),
    });

    await expect(clientModule.geminiGenerate("dangerous content")).rejects.toThrow("Gemini returned no text output (finishReason: SAFETY)");
  });

  it("handles network timeouts and maps them to transient errors", async () => {
    global.fetch = vi.fn().mockRejectedValue({
      name: "AbortError",
      message: "The operation was aborted.",
    });

    await expect(clientModule.geminiGenerate("timeout please")).rejects.toThrow("Gemini request timed out after 55000ms");
  });

  it("handles direct API HTTP errors immediately if not 429/503", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: "Bad Request",
      text: async () => JSON.stringify({ error: { message: "Invalid argument shape" } }),
    });

    await expect(clientModule.geminiGenerate("bad payload")).rejects.toThrow("Gemini API error (400): Invalid argument shape");
    expect(global.fetch).toHaveBeenCalledTimes(1); // No cascade on 400
  });

  it("cascades through fallback models on 429 and records model cooldown", async () => {
    // Enable Redis in env
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token123";
    mockGet.mockResolvedValue(null); // No models cooling down initially

    // 1st model (gemini-flash-latest) returns 429
    global.fetch = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { message: "Resource exhausted. Please retry in 5s." } }),
      })
      // 2nd model (fallback-lite-1) returns 503
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: "Service Unavailable",
        text: async () => "Overloaded",
      })
      // 3rd model (fallback-lite-2) succeeds
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({
          candidates: [{
            content: { parts: [{ text: "Fallback success!" }] },
          }],
        }),
      });

    const res = await clientModule.geminiGenerate("trigger cascades");
    expect(res).toBe("Fallback success!");
    expect(global.fetch).toHaveBeenCalledTimes(3);

    // Verify cooldown is recorded for 1st model (gemini-flash-latest) with 5 seconds TTL
    expect(mockSet).toHaveBeenCalledWith("gemini:cooldown:gemini-flash-latest", "1", { ex: 5 });
  });

  it("skips models that are currently cooling down in Redis", async () => {
    process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token123";

    // gemini-flash-latest and fallback-lite-1 are cooling down; keyed on the
    // Redis key (not call order) since each call also does a per-key bad-key check.
    mockGet.mockImplementation(async (k) =>
      k === "gemini:cooldown:gemini-flash-latest" || k === "gemini:cooldown:fallback-lite-1" ? "1" : null);

    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      text: async () => JSON.stringify({
        candidates: [{
          content: { parts: [{ text: "Only fallback-lite-2 was called!" }] },
        }],
      }),
    });

    const res = await clientModule.geminiGenerate("test prompt");
    expect(res).toBe("Only fallback-lite-2 was called!");
    expect(global.fetch).toHaveBeenCalledTimes(1);

    const [url] = global.fetch.mock.calls[0];
    expect(url).toContain("fallback-lite-2:generateContent");
  });

  it("honors explicitly requested model and does NOT cascade to fallback models", async () => {
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: async () => JSON.stringify({ error: { message: "Exhausted" } }),
    });

    // Requesting fallback-lite-1 explicitly. Since it is not process.env.GEMINI_MODEL,
    // it should not cascade to fallback-lite-2 on 429.
    await expect(clientModule.geminiGenerate("explicit model", { model: "fallback-lite-1" })).rejects.toThrow("Gemini API error (429): Exhausted");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("cascades to the next model on 404 (retired/unknown model ID)", async () => {
    global.fetch = vi.fn()
      // primary model ID retired -> 404
      .mockResolvedValueOnce({ ok: false, status: 404, statusText: "Not Found", text: async () => JSON.stringify({ error: { message: "Model not found" } }) })
      // fallback-lite-1 succeeds
      .mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "fallback after 404" }] } }] }),
      });

    const res = await clientModule.geminiGenerate("retired primary");
    expect(res).toBe("fallback after 404");
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[1][0]).toContain("fallback-lite-1:generateContent");
  });

  it("throws the 404 if the last model in the cascade is also gone", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      statusText: "Not Found",
      text: async () => JSON.stringify({ error: { message: "Model not found" } }),
    });

    await expect(clientModule.geminiGenerate("everything retired")).rejects.toThrow("Gemini API error (404): Model not found");
    // primary + 2 fallbacks, one key each
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  describe("multi-key cascade (GEMINI_API_KEYS)", () => {
    beforeEach(() => {
      mockConfig.GEMINI_API_KEYS = ["key-0", "key-1"];
    });

    it("skips remaining keys and advances to the next model on 404", async () => {
      global.fetch = vi.fn()
        // key-0, gemini-flash-latest -> 404 (ID is gone under every key, so key-1 must not be tried)
        .mockResolvedValueOnce({ ok: false, status: 404, statusText: "Not Found", text: async () => JSON.stringify({ error: { message: "Model not found" } }) })
        // key-0, fallback-lite-1 -> succeeds
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "next model after 404" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("404 on multi-key");
      expect(res).toBe("next model after 404");
      expect(global.fetch).toHaveBeenCalledTimes(2);

      const [url, init] = global.fetch.mock.calls[1];
      expect(url).toContain("fallback-lite-1:generateContent");
      expect(init.headers["x-goog-api-key"]).toBe("key-0");
    });

    it("exhausts every key on the primary model before falling back to fallback-lite-1", async () => {
      global.fetch = vi.fn()
        // key-0, gemini-flash-latest -> 429
        .mockResolvedValueOnce({ ok: false, status: 429, text: async () => JSON.stringify({ error: { message: "Exhausted" } }) })
        // key-1, gemini-flash-latest -> 429 (primary model now exhausted across every key)
        .mockResolvedValueOnce({ ok: false, status: 429, text: async () => JSON.stringify({ error: { message: "Exhausted" } }) })
        // key-0, fallback-lite-1 -> succeeds (cascade drops to the next model and restarts from key-0, not key-1)
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "fallback model on key 0 success" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("trigger model-first cascade");
      expect(res).toBe("fallback model on key 0 success");
      expect(global.fetch).toHaveBeenCalledTimes(3);

      // 3rd call is the first attempt on the fallback model -- must use key-0's
      // header (cascade restarts key rotation from key-0 for each new model),
      // not key-1's.
      const [url, init] = global.fetch.mock.calls[2];
      expect(url).toContain("fallback-lite-1:generateContent");
      expect(init.headers["x-goog-api-key"]).toBe("key-0");
    });

    it("jumps straight to the next key on 401/403 without cascading remaining models", async () => {
      global.fetch = vi.fn()
        // key-0, gemini-flash-latest -> 403 (bad/revoked key)
        .mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden", text: async () => JSON.stringify({ error: { message: "Invalid API key" } }) })
        // key-1, gemini-flash-latest -> succeeds
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "key 1 rescued it" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("bad key on key 0");
      expect(res).toBe("key 1 rescued it");
      // Only 2 calls -- fallback-lite-1/fallback-lite-2 on key-0 were never tried.
      expect(global.fetch).toHaveBeenCalledTimes(2);
    });

    it("treats 400 'API key not valid' as a bad key and rotates instead of hard-failing", async () => {
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 400, statusText: "Bad Request", text: async () => JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }) })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "key 1 rescued it" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("invalid key on key 0");
      expect(res).toBe("key 1 rescued it");
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch.mock.calls[1][1].headers["x-goog-api-key"]).toBe("key-1");
    });

    it("does not retry a rejected key on later models within the same call", async () => {
      global.fetch = vi.fn()
        // key-0, primary -> 403 (rejected)
        .mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden", text: async () => JSON.stringify({ error: { message: "Permission denied" } }) })
        // key-1, primary -> 429
        .mockResolvedValueOnce({ ok: false, status: 429, text: async () => JSON.stringify({ error: { message: "Exhausted" } }) })
        // fallback-lite-1: key-0 must be skipped, so the next call is key-1
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "skipped dead key" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("dead key then fallback");
      expect(res).toBe("skipped dead key");
      expect(global.fetch).toHaveBeenCalledTimes(3);
      const [url, init] = global.fetch.mock.calls[2];
      expect(url).toContain("fallback-lite-1:generateContent");
      expect(init.headers["x-goog-api-key"]).toBe("key-1");
    });

    it("records a 10-minute per-key cooldown (keyed by key hash) when a key is rejected", async () => {
      process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token123";
      mockGet.mockResolvedValue(null);
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 403, statusText: "Forbidden", text: async () => JSON.stringify({ error: { message: "Permission denied" } }) })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
        });

      await clientModule.geminiGenerate("reject key-0");
      const hash = createHash("sha256").update("key-0").digest("hex").slice(0, 12);
      expect(mockSet).toHaveBeenCalledWith(`gemini-badkey:cooldown:${hash}`, "1", { ex: 600 });
    });

    it("skips a key with a recorded bad-key cooldown without spending a request", async () => {
      process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token123";
      const hash = createHash("sha256").update("key-0").digest("hex").slice(0, 12);
      mockGet.mockImplementation(async (k) => (k === `gemini-badkey:cooldown:${hash}` ? "1" : null));
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "key 1 only" }] } }] }),
      });

      const res = await clientModule.geminiGenerate("key-0 is cooling down");
      expect(res).toBe("key 1 only");
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch.mock.calls[0][1].headers["x-goog-api-key"]).toBe("key-1");
    });

    it("rotates the starting key across separate calls instead of always starting at key-0", async () => {
      // 1st call: succeeds immediately on whichever key it starts on (key-0,
      // since keyRotationCounter starts at 0 for a freshly imported module).
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "first call" }] } }] }),
      });
      await clientModule.geminiGenerate("first call");
      expect(global.fetch.mock.calls[0][1].headers["x-goog-api-key"]).toBe("key-0");

      // 2nd call on the SAME imported module: keyRotationCounter has advanced,
      // so this call's cascade must start at key-1 instead of looping back to
      // key-0 -- that's the whole point of the rotation.
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "second call" }] } }] }),
      });
      await clientModule.geminiGenerate("second call");
      expect(global.fetch.mock.calls[0][1].headers["x-goog-api-key"]).toBe("key-1");
    });

    it("wraps the rotation back to key-0 once it cycles past the last key", async () => {
      // 2 keys configured (key-0, key-1) via the outer beforeEach. Drive the
      // rotation counter through 3 full calls: key-0 -> key-1 -> key-0 again.
      for (const expectedKey of ["key-0", "key-1", "key-0"]) {
        global.fetch = vi.fn().mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
        });
        await clientModule.geminiGenerate("rotation cycle");
        expect(global.fetch.mock.calls[0][1].headers["x-goog-api-key"]).toBe(expectedKey);
      }
    });
  });

  describe("Flash-Lite thinking level", () => {
    it("adds thinkingLevel medium for gemini-3.5-flash-lite only", async () => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
      });

      await clientModule.geminiGenerate("lite", { model: "gemini-3.5-flash-lite", maxOutputTokens: 100 });
      const sentLite = JSON.parse(global.fetch.mock.calls[0][1].body);
      expect(sentLite.generationConfig).toEqual({ maxOutputTokens: 100, thinkingConfig: { thinkingLevel: "medium" } });

      await clientModule.geminiGenerate("other", { model: "gemini-3.8-flash" });
      const sentOther = JSON.parse(global.fetch.mock.calls[1][1].body);
      expect(sentOther.generationConfig).toBeUndefined();
    });
  });

  describe("transient-error cooldown recording (503 / network timeout)", () => {
    beforeEach(() => {
      process.env.UPSTASH_REDIS_REST_URL = "https://upstash.io";
      process.env.UPSTASH_REDIS_REST_TOKEN = "token123";
      mockGet.mockResolvedValue(null); // nothing cooling down initially
    });

    it("records a model-wide 60s cooldown on a 503 (overloaded) response", async () => {
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable", text: async () => "Overloaded" })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "recovered" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("trigger 503");
      expect(res).toBe("recovered");
      expect(mockSet).toHaveBeenCalledWith("gemini-model:cooldown:gemini-flash-latest", "1", { ex: 60 });
    });

    it("records a model-wide 180s cooldown on a request timeout", async () => {
      global.fetch = vi.fn()
        .mockRejectedValueOnce({ name: "AbortError", message: "The operation was aborted." })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "recovered from timeout" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("trigger timeout");
      expect(res).toBe("recovered from timeout");
      expect(mockSet).toHaveBeenCalledWith("gemini-model:cooldown:gemini-flash-latest", "1", { ex: 180 });
    });

    it("skips the remaining keys on a 503 and advances to the next model", async () => {
      mockConfig.GEMINI_API_KEYS = ["key-0", "key-1"];
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable", text: async () => "Overloaded" })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "next model" }] } }] }),
        });

      const res = await clientModule.geminiGenerate("503 on multi-key");
      expect(res).toBe("next model");
      // key-1 on the overloaded primary must NOT be tried.
      expect(global.fetch).toHaveBeenCalledTimes(2);
      const [url, init] = global.fetch.mock.calls[1];
      expect(url).toContain("fallback-lite-1:generateContent");
      expect(init.headers["x-goog-api-key"]).toBe("key-0");
    });

    it("skips a model with a recorded model-wide cooldown without spending a request", async () => {
      mockGet.mockImplementation(async (k) => (k === "gemini-model:cooldown:gemini-flash-latest" ? "1" : null));
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "fallback only" }] } }] }),
      });

      const res = await clientModule.geminiGenerate("primary is cooling down");
      expect(res).toBe("fallback only");
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch.mock.calls[0][0]).toContain("fallback-lite-1:generateContent");
    });

    it("never skips the final model on a model-wide cooldown", async () => {
      mockGet.mockImplementation(async (k) => (k.startsWith("gemini-model:cooldown:") ? "1" : null));
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "last resort" }] } }] }),
      });

      const res = await clientModule.geminiGenerate("everything is cooling down");
      expect(res).toBe("last resort");
      expect(global.fetch).toHaveBeenCalledTimes(1);
      expect(global.fetch.mock.calls[0][0]).toContain("fallback-lite-2:generateContent");
    });

    it("uses the shorter timeout for models with fallbacks behind them and the full one for the final model", async () => {
      const spy = vi.spyOn(global, "setTimeout");
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
      });

      await clientModule.geminiGenerate("non-final");
      expect(spy).toHaveBeenCalledWith(expect.any(Function), 35000);

      spy.mockClear();
      // An explicit model has no fallbacks, so it is the final model.
      await clientModule.geminiGenerate("final only", { model: "fallback-lite-1" });
      expect(spy).toHaveBeenCalledWith(expect.any(Function), 55000);
      spy.mockRestore();
    });

    it("logs one line per failed attempt (model, key position, reason, ms)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      global.fetch = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 503, statusText: "Service Unavailable", text: async () => "Overloaded" })
        .mockResolvedValueOnce({
          ok: true,
          text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
        });

      await clientModule.geminiGenerate("log it");
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[gemini-cascade\] model=gemini-flash-latest key=#0 http 503 after \d+ms$/));
      warn.mockRestore();
    });

    it("does NOT record a cooldown on a non-retryable error (400)", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false, status: 400, statusText: "Bad Request", text: async () => JSON.stringify({ error: { message: "Invalid argument" } }),
      });

      await expect(clientModule.geminiGenerate("bad payload")).rejects.toThrow("Gemini API error (400)");
      expect(mockSet).not.toHaveBeenCalled();
    });
  });

  describe("geminiChat (multi-turn function-calling support)", () => {
    it("successfully returns the entire candidate object", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              role: "model",
              parts: [{
                functionCall: { name: "get_pull_requests", args: { owner: "allocsys" } },
              }],
            },
            finishReason: "STOP",
          }],
        }),
      });

      const contents = [{ role: "user", parts: [{ text: "check PRs" }] }];
      const candidate = await clientModule.geminiChat(contents, {
        tools: [{ functionDeclarations: [] }],
      });

      expect(candidate.content.role).toBe("model");
      expect(candidate.content.parts[0].functionCall.name).toBe("get_pull_requests");
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it("throws error if no candidates are returned", async () => {
      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        text: async () => JSON.stringify({}),
      });

      const contents = [{ role: "user", parts: [{ text: "hello" }] }];
      await expect(clientModule.geminiChat(contents)).rejects.toThrow("Gemini returned no candidates.");
    });
  });
});
