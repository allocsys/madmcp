# API Key Setup

Quick reference for provisioning madmcp's connector credentials. Click a button to jump straight to that provider's key-creation page, copy the generated value, then paste it into the server's env vars (Vercel/Render dashboard).

None of these providers support auto-injecting the key back into our env — you still copy/paste manually. This page just skips the "where do I even go" step.

---

### GitHub — `GITHUB_TOKEN`
[![Create GitHub Token](https://img.shields.io/badge/Create-GitHub_Token-181717?style=for-the-badge&logo=github)](https://github.com/settings/tokens/new)
> If you want the Codespaces tools (`codespace_manage`) to work, this PAT also needs the **`codespace`** scope checked — it's not implied by the repo scopes you'd otherwise pick. A 403/insufficient-scope response from those tools means the token needs to be reissued with it added.

### Cloudflare — `CLOUDFLARE_API_TOKEN`
[![Create Cloudflare Token](https://img.shields.io/badge/Create-Cloudflare_Token-F38020?style=for-the-badge&logo=cloudflare)](https://dash.cloudflare.com/profile/api-tokens)

### Cloudflare Account ID — `CLOUDFLARE_ACCOUNT_ID`
[![Find Cloudflare Account ID](https://img.shields.io/badge/Find-Account_ID-F38020?style=for-the-badge&logo=cloudflare)](https://dash.cloudflare.com/)
> Not a key you create — just copy it from the account overview sidebar.

### Notion — `NOTION_TOKEN`
[![Create Notion Integration](https://img.shields.io/badge/Create-Notion_Integration-000000?style=for-the-badge&logo=notion)](https://www.notion.so/my-integrations)

### Mem0 — `MEM0_API_KEY`
[![Create Mem0 API Key](https://img.shields.io/badge/Create-Mem0_API_Key-6E56CF?style=for-the-badge)](https://app.mem0.ai/dashboard/api-keys)

### Gemini — `GEMINI_API_KEYS`
[![Create Gemini API Key](https://img.shields.io/badge/Create-Gemini_API_Key-4285F4?style=for-the-badge&logo=googlegemini)](https://aistudio.google.com/apikey)
> Comma-separated list — same reasoning as `EXA_API_KEYS`/`OPENROUTER_API_KEYS`/`GROQ_API_KEYS` above (rate-limit headroom + account isolation). The connector cascades model-first: for each model in `GEMINI_MODEL` + `GEMINI_FALLBACK_MODELS` it tries every key (starting from a rotating offset) before dropping to the next model, so the strongest model is used across all keys before any fallback. A rejected key (401/403) is skipped for that model. Google applies quota per project, not per key, so extra keys only add rate-limit headroom if each one comes from a separate Google Cloud project. The legacy singular `GEMINI_API_KEY` still works if you only have one key — `GEMINI_API_KEYS` just wasn't set yet.

### Exa — `EXA_API_KEYS`
[![Create Exa API Key](https://img.shields.io/badge/Create-Exa_API_Key-000000?style=for-the-badge)](https://dashboard.exa.ai/api-keys)
> Comma-separated list — you can generate multiple keys and combine them.

### OpenRouter — `OPENROUTER_API_KEYS`
[![Create OpenRouter API Key](https://img.shields.io/badge/Create-OpenRouter_Key-6467F2?style=for-the-badge)](https://openrouter.ai/keys)
> Comma-separated list — same reasoning as `EXA_API_KEYS` above (rate-limit headroom + account isolation). Backs the optional `provider: "glm"` mode of `delegate_agent` (GLM via OpenRouter) — leave unset to stick with the default Gemini provider.

### Groq — `GROQ_API_KEYS`
[![Create Groq API Key](https://img.shields.io/badge/Create-Groq_API_Key-F55036?style=for-the-badge)](https://console.groq.com/keys)
> Comma-separated list — same reasoning as `EXA_API_KEYS`/`OPENROUTER_API_KEYS` above. Backs the optional `provider: "groq"` mode of `delegate_agent` — free-tier request/token-rate-limited rather than credit-balance-gated (unlike OpenRouter/GLM), so it's the practical free alternative while `provider: "glm"` is blocked on account credit. Leave unset to stick with the default Gemini provider.

### B.AI — `BAI_API_KEYS`
[![Create B.AI API Key](https://img.shields.io/badge/Create-B.AI_API_Key-00A67E?style=for-the-badge)](https://chat.b.ai/chat)
> Comma-separated list — same reasoning as `EXA_API_KEYS`/`OPENROUTER_API_KEYS`/`GROQ_API_KEYS` above (rate-limit headroom + account isolation). Backs the optional `provider: "bai"` mode of `delegate_agent` — key-rotation-only cascade over multiple keys with deliberately NO model-fallback cascade, currently wired to the free GLM-5.3-Flash model only. Leave unset to stick with the default Gemini provider.

### Context7 — `CONTEXT7_API_KEY` (optional)
Works unauthenticated at low rate limits — only provision this if you're hitting limits.

### Jules — `JULES_API_KEY`
[![Create Jules API Key](https://img.shields.io/badge/Create-Jules_API_Key-4285F4?style=for-the-badge&logo=googlegemini)](https://jules.google.com/settings#api)
> Unlike Context7, there's no unauthenticated tier — required for any `jules_*` tool to work. Max 3 keys per account. Alpha API per Google's own docs, so endpoint shapes may change without notice.

### Upstash Redis / Vercel KV — `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` + `KV_REST_API_TOKEN`) (optional)
[![Create Upstash Redis](https://img.shields.io/badge/Create-Upstash_Redis-00E9A3?style=for-the-badge)](https://console.upstash.com/redis)
> Optional — persists per-model rate-limit cooldowns (shared across Gemini, GLM, Groq, and B.AI) and `delegate_agent` resume checkpoints across calls. Fails open (no cross-call memory, but nothing breaks) if unset. On Vercel, easier to add via **Storage → Create Database → Upstash for Redis** (Marketplace integration) instead of the link above — either path works, just note which var names your integration hands you (the two naming pairs above are interchangeable, `connectors/shared/cooldown.js` accepts either).

### MCP_SHARED_KEY — your own secret (not a provider credential)
[![Generate Secret](https://img.shields.io/badge/Generate-Random_Secret-333333?style=for-the-badge)](https://generate-secret.vercel.app/32)
> This one isn't issued by any provider — it's just a long random string you make up yourself, used to lock down this server's `/mcp` endpoint. The badge above is a small third-party generator (the same one NextAuth's own docs point to) that generates the string client-side and shows it to you to copy. If you'd rather not depend on an external site, run this locally instead — it never leaves your machine:
> ```
> openssl rand -hex 32
> ```

### map.query / map.index — `REPO_MAP_WORKER_URL`, `REPO_MAP_SHARED_SECRET`, `REPO_MAP_DATABASE_URL` (optional)
None of these come from a provider either — they're the connection details for madmcp's own repo_map worker (a separate service on Railway that clones, parses, and embeds repos into a code graph). All three are optional at startup: unset, the `map.query`/`map.index` tools (formerly named `repo_map`/`repo_map_scan`) just stay disabled like any other unconfigured connector.

- **`REPO_MAP_WORKER_URL`** — the deployed worker's base URL (e.g. its Railway public domain). Used for the scan/status calls (`map.index`) that only the worker can do, since it's the only thing that writes to the database.
- **`REPO_MAP_SHARED_SECRET`** — a long random string, generated the same way as `MCP_SHARED_KEY` above:
  ```
  openssl rand -hex 32
  ```
  Must be set to the **same value** in two places: this server's env (so it can authenticate to the worker) and the worker's own env on Railway (so it knows which callers to accept). Set both together — updating one without the other breaks scan requests with a 401.
- **`REPO_MAP_DATABASE_URL`** — a Postgres connection string for a **read-only** Neon role (conventionally named `repo_map_ro`), separate from the worker's own read-write `DATABASE_URL`. `map.query`'s search/graph modes query Neon directly from this server rather than round-tripping through the worker, so this needs its own credential. Rotate it by resetting the role's password in the Neon console/API and pasting the new connection string here — the worker is unaffected since it uses a different (read-write) role entirely.

> **Creating the read-only role:** do NOT create it in the Neon console: console-created roles join `neon_superuser` (granted by `cloud_admin`), which only Neon can revoke, so the role would not be read-only. Create it with SQL instead, then grant SELECT on each table madmcp reads:
> ```sql
> CREATE ROLE repo_map_ro LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
> GRANT CONNECT ON DATABASE neondb TO repo_map_ro;
> GRANT USAGE ON SCHEMA public TO repo_map_ro;
> GRANT SELECT ON public.chunks, public.edges, public.files, public.repos, public.symbols, public.notion_page_embeddings TO repo_map_ro;
> ```
> Grants are not automatic: a new table that madmcp reads needs its own `GRANT SELECT ... TO repo_map_ro`, or the query fails with a permission error. `scan_jobs` is deliberately not granted (worker-only).

> **Rotation note:** both `REPO_MAP_SHARED_SECRET` and the `repo_map_ro` password are plain secrets with no expiry — rotate them periodically the same way you would any other long-lived credential. After rotating either one, this server needs a fresh deployment to pick up the new env var value (Vercel doesn't auto-redeploy on an env var edit the way Railway does); trigger one manually from the dashboard or CLI.

---

## ⚠️ Advanced: GitHub App credentials
`GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY`

[![Create GitHub App](https://img.shields.io/badge/Create-GitHub_App-181717?style=for-the-badge&logo=github)](https://github.com/settings/apps/new)

This isn't a single key — it's a multi-step flow:
1. Create the App at the link above.
2. Install it on the target repo/org to get the **Installation ID**.
3. Generate and download a **private key** (`.pem`) from the App settings page.
4. Copy the **App ID** from the App's general settings.

---

## Where to paste these
Set each value as an environment variable in the deployment platform's dashboard (Vercel Project Settings → Environment Variables, or Render's dashboard for `render.yaml`-based services). All connector tokens are optional at startup — missing ones just disable that connector's tools rather than crashing the server.
