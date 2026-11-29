// ---------------------------------------------------------------------------
// test/repomap-queries.test.js — unit tests for connectors/repomap/queries.js
// Covers:
//   - queryChunksDb and queryGraphDb success paths and edge cases
//   - argument validation errors (missing parameters)
//   - empty database results handling (missing repo, missing symbols/files, no walk path)
//   - different queryGraphDb directions/modes (fileMode/imports vs symbolMode/callers)
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../connectors/repomap/db.js", () => ({
  query: vi.fn(),
}));

vi.mock("../connectors/repomap/embed.js", () => ({
  embedQuery: vi.fn(),
}));

describe("connectors/repomap/queries.js", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("getUnindexedFileCount", () => {
    it("counts the repo's files whose fully_indexed_at is NULL", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockResolvedValueOnce({ rows: [{ n: 4 }] });

      const { getUnindexedFileCount } = await import("../connectors/repomap/queries.js");
      const n = await getUnindexedFileCount(7);

      expect(n).toBe(4);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toMatch(/FROM files WHERE repo_id = \$1 AND fully_indexed_at IS NULL/);
      expect(params).toEqual([7]);
    });

    it("returns 0 when the query yields no row", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockResolvedValueOnce({ rows: [] });

      const { getUnindexedFileCount } = await import("../connectors/repomap/queries.js");
      expect(await getUnindexedFileCount(7)).toBe(0);
    });
  });

  describe("getLastScanActivityAt", () => {
    it("returns the latest scan job activity time for the repo", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      const at = new Date("2026-11-29T10:00:00Z");
      query.mockResolvedValueOnce({ rows: [{ at }] });

      const { getLastScanActivityAt } = await import("../connectors/repomap/queries.js");
      expect(await getLastScanActivityAt(7)).toBe(at);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toMatch(/FROM scan_jobs WHERE repo_id = \$1/);
      expect(params).toEqual([7]);
    });

    it("returns null when the repo has no scan jobs", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockResolvedValueOnce({ rows: [{ at: null }] });

      const { getLastScanActivityAt } = await import("../connectors/repomap/queries.js");
      expect(await getLastScanActivityAt(7)).toBeNull();
    });
  });

  describe("queryChunksDb", () => {
    it("throws if owner or repo is missing", async () => {
      const { queryChunksDb } = await import("../connectors/repomap/queries.js");
      await expect(queryChunksDb({ repo: "r", query: "q" })).rejects.toThrow(/owner and repo are required/);
      await expect(queryChunksDb({ owner: "o", query: "q" })).rejects.toThrow(/owner and repo are required/);
    });

    it("throws if query text is missing", async () => {
      const { queryChunksDb } = await import("../connectors/repomap/queries.js");
      await expect(queryChunksDb({ owner: "o", repo: "r" })).rejects.toThrow(/query text is required/);
    });

    it("returns empty array if repo does not exist in DB", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockResolvedValueOnce({ rows: [] }); // getRepoRow returns empty rows

      const { queryChunksDb } = await import("../connectors/repomap/queries.js");
      const results = await queryChunksDb({ owner: "o", repo: "r", query: "q" });

      expect(results).toEqual([]);
      const [sql, params] = query.mock.calls[0];
      expect(sql).toMatch(/SELECT .*FROM repos WHERE owner = \$1 AND name = \$2/s);
      expect(sql).toMatch(/last_scanned_commit/);
      expect(sql).toMatch(/default_ref/);
      expect(params).toEqual(["o", "r"]);
    });

    it("successfully embeds text and runs pgvector semantic search query", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      const { embedQuery } = await import("../connectors/repomap/embed.js");

      query.mockResolvedValueOnce({ rows: [{ id: 42 }] }); // getRepoRow
      embedQuery.mockResolvedValueOnce([0.1, 0.2]); // embedQuery
      query.mockResolvedValueOnce({ // chunk query results
        rows: [
          {
            id: 101,
            content: "const a = 1;",
            distance: 0.15,
            file_path: "src/a.js",
            symbol_name: "a",
            qualified_name: "mod.a",
            kind: "variable",
            start_line: 1,
            end_line: 1,
          }
        ]
      });

      const { queryChunksDb } = await import("../connectors/repomap/queries.js");
      const results = await queryChunksDb({ owner: "owner", repo: "repo", query: "hello", topK: 5 });

      expect(results).toEqual([
        {
          filePath: "src/a.js",
          symbolName: "a",
          qualifiedName: "mod.a",
          kind: "variable",
          startLine: 1,
          endLine: 1,
          content: "const a = 1;",
          distance: 0.15,
        }
      ]);

      expect(query).toHaveBeenCalledTimes(2);
      expect(embedQuery).toHaveBeenCalledWith("hello");
    });

    describe("topK clamping", () => {
      async function runWithTopK(topK) {
        const { query } = await import("../connectors/repomap/db.js");
        const { embedQuery } = await import("../connectors/repomap/embed.js");
        query.mockResolvedValueOnce({ rows: [{ id: 42 }] }); // getRepoRow
        embedQuery.mockResolvedValueOnce([0.1]);
        query.mockResolvedValueOnce({ rows: [] }); // chunk query

        const { queryChunksDb } = await import("../connectors/repomap/queries.js");
        await queryChunksDb({ owner: "o", repo: "r", query: "q", topK });

        const [, params] = query.mock.calls[1]; // second query() call is the chunk search
        return params[2]; // LIMIT $3
      }

      it("passes a normal topK through unchanged", async () => {
        expect(await runWithTopK(5)).toBe(5);
      });

      it("defaults to 10 when topK is omitted", async () => {
        const { query } = await import("../connectors/repomap/db.js");
        const { embedQuery } = await import("../connectors/repomap/embed.js");
        query.mockResolvedValueOnce({ rows: [{ id: 42 }] });
        embedQuery.mockResolvedValueOnce([0.1]);
        query.mockResolvedValueOnce({ rows: [] });

        const { queryChunksDb } = await import("../connectors/repomap/queries.js");
        await queryChunksDb({ owner: "o", repo: "r", query: "q" });

        const [, params] = query.mock.calls[1];
        expect(params[2]).toBe(10);
      });

      it("treats an explicit 0 as omitted and falls back to the default of 10 (Number(0) || 10, same pattern depth's clamp already uses) -- avoids the original bug (LIMIT 0 = no rows) via the default rather than a floor", async () => {
        expect(await runWithTopK(0)).toBe(10);
      });

      it("clamps a negative value up to 1, instead of Postgres throwing 'LIMIT must not be negative'", async () => {
        expect(await runWithTopK(-5)).toBe(1);
      });

      it("clamps an oversized value down to the ceiling of 50", async () => {
        expect(await runWithTopK(9999)).toBe(50);
      });

      it("clamps a non-numeric value to the default of 10", async () => {
        expect(await runWithTopK("not a number")).toBe(10);
      });
    });
  });

  describe("queryGraphDb", () => {
    it("throws if owner or repo is missing", async () => {
      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      await expect(queryGraphDb({ repo: "r", symbol: "s" })).rejects.toThrow(/owner and repo are required/);
    });

    it("throws if symbol and file are both missing", async () => {
      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      await expect(queryGraphDb({ owner: "o", repo: "r" })).rejects.toThrow(/symbol or file is required/);
    });

    it("returns empty array if repo does not exist", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockResolvedValueOnce({ rows: [] }); // getRepoRow

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({ owner: "o", repo: "r", symbol: "s" });

      expect(results).toEqual([]);
    });

    it("returns empty array if startIds are empty", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockResolvedValueOnce({ rows: [{ id: 42 }] }); // getRepoRow
      query.mockResolvedValueOnce({ rows: [] }); // startIds (symbol not found)

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({ owner: "o", repo: "r", symbol: "s" });

      expect(results).toEqual([]);
    });

    it("handles graph traversal with file mode (direction: imports)", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockImplementation((sql, params) => {
        if (sql.includes("FROM repos WHERE")) {
          return Promise.resolve({ rows: [{ id: 42 }] });
        }
        if (sql.includes("SELECT id FROM files WHERE")) {
          return Promise.resolve({ rows: [{ id: 201 }] });
        }
        if (sql.includes("WITH RECURSIVE walk")) {
          return Promise.resolve({ rows: [{ node_id: 202, depth: 1 }] });
        }
        if (sql.includes("SELECT id, path, language FROM files WHERE")) {
          return Promise.resolve({ rows: [{ id: 202, path: "src/b.js", language: "javascript" }] });
        }
        return Promise.reject(new Error("unexpected sql: " + sql));
      });

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({
        owner: "o",
        repo: "r",
        file: "src/a.js",
        direction: "imports",
        depth: 2,
      });

      expect(results).toEqual([
        { filePath: "src/b.js", language: "javascript", depth: 1 },
      ]);
    });

    it("handles graph traversal with symbol mode (direction: callers)", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockImplementation((sql, params) => {
        if (sql.includes("FROM repos WHERE")) {
          return Promise.resolve({ rows: [{ id: 42 }] });
        }
        if (sql.includes("SELECT id FROM symbols WHERE")) {
          return Promise.resolve({ rows: [{ id: 501 }] });
        }
        if (sql.includes("WITH RECURSIVE walk")) {
          return Promise.resolve({ rows: [{ node_id: 502, depth: 1 }] });
        }
        if (sql.includes("SELECT s.id, s.name")) {
          return Promise.resolve({
            rows: [{
              id: 502,
              name: "callerFunc",
              qualified_name: "callerFunc",
              kind: "function",
              start_line: 10,
              end_line: 15,
              file_path: "src/b.js",
            }],
          });
        }
        if (sql.includes("e.src_symbol_id IS NULL")) {
          return Promise.resolve({ rows: [] }); // module-level callers: none
        }
        return Promise.reject(new Error("unexpected sql: " + sql));
      });

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({
        owner: "o",
        repo: "r",
        symbol: "targetFunc",
        direction: "callers",
        depth: 1,
      });

      expect(results).toEqual([
        {
          name: "callerFunc",
          qualifiedName: "callerFunc",
          kind: "function",
          filePath: "src/b.js",
          startLine: 10,
          endLine: 15,
          depth: 1,
        },
      ]);
    });

    it("returns empty if graph traversal returns no nodeIds", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockImplementation((sql, params) => {
        if (sql.includes("FROM repos WHERE")) {
          return Promise.resolve({ rows: [{ id: 42 }] });
        }
        if (sql.includes("SELECT id FROM symbols WHERE")) {
          return Promise.resolve({ rows: [{ id: 501 }] });
        }
        if (sql.includes("WITH RECURSIVE walk")) {
          return Promise.resolve({ rows: [] }); // no nodes reached
        }
        if (sql.includes("e.src_symbol_id IS NULL")) {
          return Promise.resolve({ rows: [] }); // module-level callers: none
        }
        return Promise.reject(new Error("unexpected sql: " + sql));
      });

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({
        owner: "o",
        repo: "r",
        symbol: "targetFunc",
        direction: "callers",
      });

      expect(results).toEqual([]);
    });

    it("defaults to reading symbols in file when only file is given with callers direction", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      query.mockImplementation((sql, params) => {
        if (sql.includes("FROM repos WHERE")) {
          return Promise.resolve({ rows: [{ id: 42 }] });
        }
        if (sql.includes("SELECT s.id FROM symbols s JOIN files f") && sql.includes("f.path = $2")) {
          return Promise.resolve({ rows: [{ id: 501 }] });
        }
        if (sql.includes("WITH RECURSIVE walk")) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes("e.src_symbol_id IS NULL")) {
          return Promise.resolve({ rows: [] }); // module-level callers: none
        }
        return Promise.reject(new Error("unexpected sql: " + sql));
      });

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({
        owner: "o",
        repo: "r",
        file: "src/a.js",
        direction: "callers",
      });

      expect(results).toEqual([]);
    });

    it("scopes the symbol lookup to file when both symbol and file are given (previously file was silently ignored)", async () => {
      const { query } = await import("../connectors/repomap/db.js");
      let capturedSql, capturedParams;
      query.mockImplementation((sql, params) => {
        if (sql.includes("FROM repos WHERE")) {
          return Promise.resolve({ rows: [{ id: 42 }] });
        }
        if (sql.includes("SELECT s.id FROM symbols s JOIN files f") && sql.includes("f.path = $3")) {
          capturedSql = sql;
          capturedParams = params;
          return Promise.resolve({ rows: [{ id: 777 }] });
        }
        if (sql.includes("WITH RECURSIVE walk")) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes("e.src_symbol_id IS NULL")) {
          return Promise.resolve({ rows: [] }); // module-level callers: none
        }
        return Promise.reject(new Error("unexpected sql: " + sql));
      });

      const { queryGraphDb } = await import("../connectors/repomap/queries.js");
      const results = await queryGraphDb({
        owner: "o",
        repo: "r",
        symbol: "register",
        file: "connectors/repomap/tools.js",
        direction: "callers",
      });

      expect(results).toEqual([]);
      expect(capturedSql).toMatch(/WHERE s\.repo_id = \$1 AND \(s\.name = \$2 OR s\.qualified_name = \$2\) AND f\.path = \$3/);
      expect(capturedParams).toEqual([42, "register", "connectors/repomap/tools.js"]);
    });
  });
});
