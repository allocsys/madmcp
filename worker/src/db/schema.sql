-- repo_map schema (Neon Postgres + pgvector)

CREATE EXTENSION IF NOT EXISTS vector;

-- one row per repo being tracked
CREATE TABLE IF NOT EXISTS repos (
  id            SERIAL PRIMARY KEY,
  owner         TEXT NOT NULL,
  name          TEXT NOT NULL,
  default_ref   TEXT NOT NULL DEFAULT 'main',
  last_scanned_commit TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner, name)
);

-- scan job tracking (queue + status, polled by madmcp)
CREATE TABLE IF NOT EXISTS scan_jobs (
  id            SERIAL PRIMARY KEY,
  repo_id       INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  ref           TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'queued', -- queued | running | done | failed
  error         TEXT,
  claimed_by    TEXT,                            -- machine/instance id, for SKIP LOCKED safety
  files_scanned INTEGER DEFAULT 0,
  files_changed INTEGER DEFAULT 0,
  chunks_embedded INTEGER DEFAULT 0,
  files_total   INTEGER DEFAULT 0,  -- files needing (re)processing this scan, set once diffing is done
  files_done    INTEGER DEFAULT 0,  -- files finished (success or failure) in pass 2 so far -- lets callers show progress while status is still 'running'
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  progress_at   TIMESTAMPTZ,        -- last claim/progress tick while running; map flags a running job with no progress for a while as stalled
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_scan_jobs_status ON scan_jobs (status);
-- Idempotent for existing deployed DBs where the table predates these columns.
ALTER TABLE scan_jobs ADD COLUMN IF NOT EXISTS files_total INTEGER DEFAULT 0;
ALTER TABLE scan_jobs ADD COLUMN IF NOT EXISTS files_done INTEGER DEFAULT 0;
ALTER TABLE scan_jobs ADD COLUMN IF NOT EXISTS progress_at TIMESTAMPTZ;

-- one row per file, keyed by content hash for incremental re-scans
CREATE TABLE IF NOT EXISTS files (
  id            SERIAL PRIMARY KEY,
  repo_id       INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path          TEXT NOT NULL,
  language      TEXT,
  content_hash  TEXT NOT NULL,
  last_scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Set only once this file's edges+chunks (pass 2, queue.js) have actually
  -- been committed for its CURRENT content_hash -- NULL means "symbols were
  -- parsed and this row exists, but the file is not fully indexed yet"
  -- (either mid-scan, or pass 2 failed for it last time). Reset to NULL on
  -- every upsertFile call so a content change always clears it until pass 2
  -- re-completes. getKnownFileHashes only returns rows where this is set,
  -- so a partially-indexed file's hash is never trusted for the "unchanged,
  -- skip it" diff -- it keeps getting retried every scan until pass 2
  -- actually succeeds for it. Without this, one file's embedding failure
  -- (e.g. an oversized chunk, see chunk.js) would commit its content_hash
  -- in pass 1 regardless, and every future scan would then see "unchanged"
  -- and permanently skip re-indexing it -- symbols exist, edges/chunks never
  -- do, and nothing would ever try again.
  fully_indexed_at TIMESTAMPTZ,
  UNIQUE (repo_id, path)
);
CREATE INDEX IF NOT EXISTS idx_files_repo ON files (repo_id);
-- Idempotent for existing deployed DBs where the table predates this column.
ALTER TABLE files ADD COLUMN IF NOT EXISTS fully_indexed_at TIMESTAMPTZ;

-- one row per symbol (function/class/method/const-fn, language-agnostic)
CREATE TABLE IF NOT EXISTS symbols (
  id            SERIAL PRIMARY KEY,
  repo_id       INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  file_id       INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,       -- function | class | method | interface | ...
  name          TEXT NOT NULL,
  qualified_name TEXT,               -- e.g. ClassName.methodName
  start_line    INTEGER,
  end_line      INTEGER,
  signature     TEXT
);
CREATE INDEX IF NOT EXISTS idx_symbols_repo ON symbols (repo_id);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols (file_id);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols (name);

-- graph edges between symbols/files: calls, imports, inherits, references
CREATE TABLE IF NOT EXISTS edges (
  id            SERIAL PRIMARY KEY,
  repo_id       INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  src_symbol_id INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  -- SET NULL (not CASCADE): when a callee's file is re-indexed its symbols are
  -- deleted and reinserted with new ids. Cascading here wiped the call edges
  -- of every OTHER (unchanged, not re-parsed) file pointing at them, and nothing
  -- ever re-created those edges. With SET NULL the edge survives as unresolved
  -- and the post-scan re-resolve pass (callee_name below) heals it.
  dst_symbol_id INTEGER REFERENCES symbols(id) ON DELETE SET NULL,
  src_file_id   INTEGER REFERENCES files(id) ON DELETE CASCADE,
  dst_file_id   INTEGER REFERENCES files(id) ON DELETE CASCADE,
  edge_type     TEXT NOT NULL,        -- calls | imports | inherits | references
  callee_name   TEXT,                 -- calls: callee name as written (member prefix stripped), kept so the edge can be re-resolved from DB state
  import_specifier TEXT               -- imports: raw specifier as written, kept so the edge can be re-resolved
);
CREATE INDEX IF NOT EXISTS idx_edges_repo ON edges (repo_id);
CREATE INDEX IF NOT EXISTS idx_edges_src_symbol ON edges (src_symbol_id);
CREATE INDEX IF NOT EXISTS idx_edges_dst_symbol ON edges (dst_symbol_id);

-- Idempotent for existing deployed DBs where edges predates these changes.
-- Safe to run repeatedly (run it on the Render DB before deploying the worker).
ALTER TABLE edges ADD COLUMN IF NOT EXISTS callee_name TEXT;
ALTER TABLE edges ADD COLUMN IF NOT EXISTS import_specifier TEXT;
DO $$
BEGIN
  -- Switch edges.dst_symbol_id from ON DELETE CASCADE to ON DELETE SET NULL,
  -- only if it is not already SET NULL (confdeltype 'n').
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'edges'::regclass
      AND conname = 'edges_dst_symbol_id_fkey'
      AND confdeltype <> 'n'
  ) THEN
    ALTER TABLE edges DROP CONSTRAINT edges_dst_symbol_id_fkey;
    ALTER TABLE edges ADD CONSTRAINT edges_dst_symbol_id_fkey
      FOREIGN KEY (dst_symbol_id) REFERENCES symbols(id) ON DELETE SET NULL;
  END IF;
END $$;
-- Unresolved edges the re-resolve pass scans after each scan.
CREATE INDEX IF NOT EXISTS idx_edges_unresolved_calls ON edges (repo_id)
  WHERE edge_type = 'calls' AND dst_symbol_id IS NULL AND callee_name IS NOT NULL;

-- per-function/class chunk text + embedding, for semantic search
CREATE TABLE IF NOT EXISTS chunks (
  id            SERIAL PRIMARY KEY,
  repo_id       INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  symbol_id     INTEGER REFERENCES symbols(id) ON DELETE CASCADE,
  file_id       INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  content       TEXT NOT NULL,
  embedding     vector(1536),         -- text-embedding-3-small dimension
  content_hash  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_chunks_repo ON chunks (repo_id);
-- ivfflat requires ANALYZE after bulk load; fine to add once table has data
-- CREATE INDEX idx_chunks_embedding ON chunks USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);

-- ---------------------------------------------------------------------------
-- notion_page_embeddings -- Phase 2 of the Notion connector overhaul
-- (plan-madmcp-notion-overhaul on Notion). One row per embedded Notion page,
-- keyed by Notion's own page_id (a UUID string, not a FK into repos/files --
-- this table is intentionally independent of the repo_map scan tables
-- above, it just reuses the same Neon database and the same Gemini
-- embedding pipeline shape).
--
-- WRITE PATH: this server (worker/, on Render) is the only writer, via the
-- /notion/embed route (worker/src/server.js) -- madmcp's Vercel deployment
-- only holds a read-only Neon role (REPO_MAP_DATABASE_URL), so
-- doCreatePage/doUpdatePage (connectors/notion/tools.js) call that route
-- rather than writing here directly, same split as repos/files/chunks above.
--
-- READ PATH: madmcp reads this directly from Vercel via its read-only role
-- for (a) notion_find's semantic rerank of keyword-search candidates and
-- (b) the fuzzy-dedup check in doCreatePage, before a new entity_id page is
-- created. Both are plain SELECTs, no write-restriction concern.
--
-- BACKFILL: lazy, not batch (2026-09-27 decision) -- a page only gets a row
-- here once it's actually touched (created, updated, or seen as a
-- notion_find search candidate) after this table existed. Years of
-- pre-existing unembedded pages are not backfilled up front; dedup/rerank
-- quality for those ramps up as they're naturally touched.
CREATE TABLE IF NOT EXISTS notion_page_embeddings (
  page_id       TEXT PRIMARY KEY,      -- Notion page UUID (as returned by the Notion API, dashes included)
  content_hash  TEXT NOT NULL,         -- sha256 of the text that was embedded (title + body) -- skip re-embedding on a no-op update, same pattern as files.content_hash
  embedding     vector(1536),          -- gemini-embedding-2, Matryoshka-truncated to 1536 dims -- same model/dimension as chunks.embedding above, see worker/src/embed/gemini.js
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- ivfflat needs ANALYZE after bulk load; skip until this table has
-- meaningful volume, same reasoning as idx_chunks_embedding above. Lookups
-- today are always scoped by page_id (dedup/rerank check a small candidate
-- set from a keyword search), not an unfiltered top-K scan of every
-- embedded Notion page, so a full index isn't urgent even at moderate scale.
-- CREATE INDEX idx_notion_page_embeddings_embedding ON notion_page_embeddings USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
