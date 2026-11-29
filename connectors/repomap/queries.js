// ---------------------------------------------------------------------------
// connectors/repomap/queries.js — read-side of map.query, run directly
// against Neon from madmcp (no Railway worker hop). Ported from
// worker/src/query/index.js -- keep the two in sync if the schema or query
// logic changes; worker/src/query/index.js remains the copy the worker
// itself uses for anything internal to it, this one is madmcp's own.
// ---------------------------------------------------------------------------

import pgvector from "pgvector";
import { query } from "./db.js";
import { embedQuery } from "./embed.js";

export async function getRepoRow(owner, repo) {
  const { rows } = await query(
    `SELECT id, last_scanned_commit, default_ref FROM repos WHERE owner = $1 AND name = $2`,
    [owner, repo]
  );
  return rows[0] || null;
}

// Number of files whose pass 2 (edges + chunks) has not completed for their
// current content: files.fully_indexed_at stays NULL for a file whose pass 2
// failed (the worker retries it on the next scan). A scan that ends 'done' with
// such files still advances repos.last_scanned_commit, so freshness alone
// cannot tell the caller the index is incomplete.
export async function getUnindexedFileCount(repoId) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM files WHERE repo_id = $1 AND fully_indexed_at IS NULL`,
    [repoId]
  );
  return rows[0]?.n ?? 0;
}

// Most recent scan activity for a repo (finish time, else start, else enqueue
// time of the latest job). A queued or running job counts as recent activity,
// so the unindexed-files retry in getFreshness never stacks a second scan on
// top of one that is still in flight. null when the repo has no scan jobs.
export async function getLastScanActivityAt(repoId) {
  const { rows } = await query(
    `SELECT MAX(COALESCE(finished_at, started_at, created_at)) AS at FROM scan_jobs WHERE repo_id = $1`,
    [repoId]
  );
  return rows[0]?.at ?? null;
}

// Semantic search: embeds `text`, returns the top-K most similar chunks in
// the repo ordered by cosine distance (pgvector's <=> operator).
export async function queryChunksDb({ owner, repo, query: text, topK = 10 }) {
  if (!owner || !repo) throw new Error("owner and repo are required");
  if (!text) throw new Error("query text is required");

  const repoRow = await getRepoRow(owner, repo);
  if (!repoRow) return [];

  const limit = Math.max(1, Math.min(Number(topK) || 10, 50));

  const embedding = await embedQuery(text);
  const vec = pgvector.toSql(embedding);

  const { rows } = await query(
    `SELECT c.id, c.content, c.embedding <=> $2 AS distance,
            f.path AS file_path, s.name AS symbol_name, s.qualified_name,
            s.kind, s.start_line, s.end_line
     FROM chunks c
     JOIN files f ON f.id = c.file_id
     LEFT JOIN symbols s ON s.id = c.symbol_id
     WHERE c.repo_id = $1
     ORDER BY c.embedding <=> $2
     LIMIT $3`,
    [repoRow.id, vec, limit]
  );

  return rows.map((r) => ({
    filePath: r.file_path,
    symbolName: r.symbol_name,
    qualifiedName: r.qualified_name,
    kind: r.kind,
    startLine: r.start_line,
    endLine: r.end_line,
    content: r.content,
    distance: r.distance,
  }));
}

// Module-level callers: calls with no enclosing symbol (top-level script code,
// or code inside a callback the parser does not record as a symbol) are stored
// as file-level edges (src_symbol_id NULL, src_file_id set). The symbol walk in
// queryGraphDb cannot follow those, so each calling file is reported once as a
// "<module>" pseudo-symbol, at the depth of the symbol it calls plus one.
// Keep in sync with worker/src/query/index.js.
async function getModuleCallers(repoId, targetIds, startSet, depthById, hops) {
  const { rows } = await query(
    `SELECT DISTINCT f.path AS file_path, e.dst_symbol_id
     FROM edges e JOIN files f ON f.id = e.src_file_id
     WHERE e.repo_id = $1 AND e.edge_type = 'calls' AND e.src_symbol_id IS NULL
       AND e.dst_symbol_id = ANY($2::int[])`,
    [repoId, targetIds]
  );
  const depthByPath = new Map();
  for (const r of rows) {
    const base = startSet.has(r.dst_symbol_id) ? 0 : depthById.get(r.dst_symbol_id) ?? 0;
    const depth = base + 1;
    if (depth > hops) continue;
    if (!depthByPath.has(r.file_path) || depth < depthByPath.get(r.file_path)) {
      depthByPath.set(r.file_path, depth);
    }
  }
  return [...depthByPath].map(([filePath, depth]) => ({
    name: "<module>",
    qualifiedName: null,
    kind: "module",
    filePath,
    startLine: null,
    endLine: null,
    depth,
  }));
}

// Graph traversal: given a symbol name or a file path, walk `depth` hops of
// edges in `direction` ('callers' | 'callees' | 'importers' | 'imports') and
// return the reached symbols/files.
export async function queryGraphDb({ owner, repo, symbol, file, direction = "callees", depth = 1 }) {
  if (!owner || !repo) throw new Error("owner and repo are required");
  if (!symbol && !file) throw new Error("symbol or file is required");

  const repoRow = await getRepoRow(owner, repo);
  if (!repoRow) return [];

  const hops = Math.max(1, Math.min(Number(depth) || 1, 5));
  const fileMode = direction === "importers" || direction === "imports";

  let startIds;
  if (fileMode) {
    const { rows } = await query(`SELECT id FROM files WHERE repo_id = $1 AND path = $2`, [repoRow.id, file]);
    startIds = rows.map((r) => r.id);
  } else if (symbol && file) {
    // Both given -- scope the name lookup to that file so a same-named symbol
    // elsewhere in the repo (e.g. every connector module's own `register`)
    // doesn't get merged into the traversal. Previously `file` was silently
    // ignored here whenever `symbol` was truthy.
    const { rows } = await query(
      `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.repo_id = $1 AND (s.name = $2 OR s.qualified_name = $2) AND f.path = $3`,
      [repoRow.id, symbol, file]
    );
    startIds = rows.map((r) => r.id);
  } else if (symbol) {
    const { rows } = await query(
      `SELECT id FROM symbols WHERE repo_id = $1 AND (name = $2 OR qualified_name = $2)`,
      [repoRow.id, symbol]
    );
    startIds = rows.map((r) => r.id);
  } else {
    const { rows } = await query(
      `SELECT s.id FROM symbols s JOIN files f ON f.id = s.file_id
       WHERE s.repo_id = $1 AND f.path = $2`,
      [repoRow.id, file]
    );
    startIds = rows.map((r) => r.id);
  }
  if (!startIds.length) return [];

  const edgeTypes = fileMode ? ["imports"] : ["calls", "inherits", "references"];
  const forward = direction === "callees" || direction === "imports";
  const srcCol = fileMode ? "src_file_id" : "src_symbol_id";
  const dstCol = fileMode ? "dst_file_id" : "dst_symbol_id";
  const fromCol = forward ? srcCol : dstCol;
  const toCol = forward ? dstCol : srcCol;

  const { rows } = await query(
    `WITH RECURSIVE walk(node_id, depth) AS (
       SELECT unnest($1::int[]), 0
       UNION
       SELECT e.${toCol}, w.depth + 1
       FROM edges e
       JOIN walk w ON e.${fromCol} = w.node_id
       WHERE e.repo_id = $2 AND e.edge_type = ANY($3::text[]) AND w.depth < $4
         AND e.${toCol} IS NOT NULL
     )
     SELECT DISTINCT node_id, MIN(depth) AS depth FROM walk WHERE depth > 0
     GROUP BY node_id`,
    [startIds, repoRow.id, edgeTypes, hops]
  );
  const nodeIds = rows.map((r) => r.node_id);
  const depthById = new Map(rows.map((r) => [r.node_id, r.depth]));

  const moduleCallers =
    direction === "callers"
      ? await getModuleCallers(repoRow.id, [...new Set([...startIds, ...nodeIds])], new Set(startIds), depthById, hops)
      : [];
  if (!nodeIds.length && !moduleCallers.length) return [];

  if (fileMode) {
    const { rows: files } = await query(`SELECT id, path, language FROM files WHERE id = ANY($1::int[])`, [nodeIds]);
    return files.map((f) => ({ filePath: f.path, language: f.language, depth: depthById.get(f.id) }));
  }

  const { rows: symbols } = nodeIds.length
    ? await query(
        `SELECT s.id, s.name, s.qualified_name, s.kind, s.start_line, s.end_line, f.path AS file_path
         FROM symbols s JOIN files f ON f.id = s.file_id
         WHERE s.id = ANY($1::int[])`,
        [nodeIds]
      )
    : { rows: [] };
  const found = symbols.map((s) => ({
    name: s.name,
    qualifiedName: s.qualified_name,
    kind: s.kind,
    filePath: s.file_path,
    startLine: s.start_line,
    endLine: s.end_line,
    depth: depthById.get(s.id),
  }));
  return [...found, ...moduleCallers];
}
