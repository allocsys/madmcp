// connectors/delegate/agent/functions.js

import { DEFAULT_OWNER } from "../../../config.js";
import { cfAccountRequest } from "../../cloudflare/client.js";
import { context7Request } from "../../context7/client.js";
import { extractRepoQualifier, fallbackCodeSearch } from "../../github/code_search.js";
import { githubRequest } from "../../github/client.js";
import { mem0Request } from "../../mem/client.js";
import { notionBlocksToText, notionDatabaseTitle, notionPageTitle, notionRequest, notionRichTextToString } from "../../notion/client.js";
import { queryTelemetry, toEpochMillis } from "../../cloudflare/observability.js";
import { readFileViaBlob } from "../../github/helpers.js";
import { simpleLineDiff, sliceFileContentForModel } from "./history.js";

export const FUNCTIONS = [
  {
    name: "github_read_file",
    description: "Read a file's contents from a GitHub repository. ALWAYS call with no char_offset/char_limit first -- this returns the whole file up to 30,000 chars in one call (the common case), or the first 30,000 chars plus the file's total length and the exact char_offset to continue from if it's longer -- there is no separate chunked/paginated tool, this same function does both. Only pass char_offset/char_limit once you actually have a reason to: either THIS function's own prior response on this SAME file already told you it's longer than 30,000 chars and gave you the offset to continue, or a github_search_code hit already reports a specific line deep inside a file you independently know is large. Do not guess an offset on a file whose real size you haven't confirmed -- if in doubt, call with no params.",
    parameters: {
      type: "object",
      properties: {
        owner:       { type: "string", description: `Repository owner (default "${DEFAULT_OWNER}" if omitted)` },
        repo:        { type: "string", description: "Repository name" },
        path:        { type: "string", description: "File path within the repo" },
        ref:         { type: "string", description: "Branch, tag, or commit SHA (default: repo default branch)" },
        char_offset: { type: "number", description: "Character offset to start reading from. Omit for default behavior (whole file, or its first 30,000 chars if longer)." },
        char_limit:  { type: "number", description: "Maximum number of characters to return (default 30000, max 100000). Ignored if char_offset is also omitted." },
      },
      required: ["repo", "path"],
    },
    execute: async ({ owner = DEFAULT_OWNER, repo, path, ref, char_offset, char_limit }) => {
      const content = await readFileViaBlob(owner, repo, path, ref);
      return sliceFileContentForModel(content, path, { char_offset, char_limit });
    },
  },
  {
    name: "github_get_file_tree",
    description: "Recursively list all files and folders in a GitHub repository.",
    parameters: {
      type: "object",
      properties: {
        owner: { type: "string", description: "Repository owner" },
        repo:  { type: "string", description: "Repository name" },
        ref:   { type: "string", description: "Branch, tag, or commit SHA (default: repo default branch)" },
      },
      required: ["owner", "repo"],
    },
    execute: async ({ owner, repo, ref }) => {
      let treeSha;
      if (ref) {
        try {
          const refData = await githubRequest(`/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(ref)}`);
          treeSha = refData.object.sha;
        } catch { treeSha = ref; }
      } else {
        const repoData   = await githubRequest(`/repos/${owner}/${repo}`);
        const branchData = await githubRequest(`/repos/${owner}/${repo}/git/ref/heads/${repoData.default_branch}`);
        treeSha = branchData.object.sha;
      }
      const data = await githubRequest(`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`);
      return data.tree.map((item) => `${item.type === "tree" ? "dir " : "file"} ${item.path}`).join("\n");
    },
  },
  {
    name: "github_list_commits",
    description: "List recent commits on a branch in a GitHub repository.",
    parameters: {
      type: "object",
      properties: {
        owner:    { type: "string", description: `Repository owner (default "${DEFAULT_OWNER}" if omitted)` },
        repo:     { type: "string", description: "Repository name" },
        branch:   { type: "string", description: "Branch name (default: repo default branch)" },
        per_page: { type: "number", description: "Number of commits to return (default 20, max 100)" },
      },
      required: ["repo"],
    },
    execute: async ({ owner = DEFAULT_OWNER, repo, branch, per_page = 20 }) => {
      const query = new URLSearchParams({ per_page: String(Math.min(per_page, 100)) });
      if (branch) query.set("sha", branch);
      const data = await githubRequest(`/repos/${owner}/${repo}/commits?${query}`);
      return data.map((c) => `${c.sha.slice(0, 7)} — ${c.commit.message.split("\n")[0]} (${c.commit.author?.name}, ${c.commit.author?.date?.slice(0, 10)})`).join("\n");
    },
  },
  {
    name: "github_search_issues",
    description: "Search issues and pull requests across GitHub using GitHub's issue-search syntax (label:, is:issue, is:open, stars:>N, org:, repo:, -repo:, -org:, no:assignee, etc., combined with spaces as AND). Useful for cross-repo discovery like good-first-issue scanning -- github_read_file/github_get_file_tree only work within a single already-known repo.",
    parameters: {
      type: "object",
      properties: {
        query:    { type: "string", description: "GitHub issue-search query string, e.g. 'label:\"good first issue\" is:open is:issue no:assignee stars:>2000 -org:someorg'" },
        sort:     { type: "string", description: "Sort field: created, updated, or comments (default: best-match relevance)" },
        order:    { type: "string", description: "Sort order: asc or desc (default: desc)" },
        per_page: { type: "number", description: "Number of results to return, max 100 (default 20)" },
      },
      required: ["query"],
    },
    execute: async ({ query, sort, order = "desc", per_page = 20 }) => {
      let path = `/search/issues?q=${encodeURIComponent(query)}&order=${order}&per_page=${Math.min(per_page, 100)}`;
      if (sort) path += `&sort=${sort}`;
      const data = await githubRequest(path);
      if (!data.items?.length) return "No results found.";
      const lines = data.items.map((item) => {
        const kind = item.pull_request ? "PR" : "Issue";
        const labels = item.labels?.length ? ` [${item.labels.map((l) => l.name).join(", ")}]` : "";
        const assignee = item.assignee ? ` (assigned: ${item.assignee.login})` : " (unassigned)";
        return `${kind} #${item.number} [${item.state}] ${item.title}${labels}${assignee} -- ${item.repository_url.replace("https://api.github.com/repos/", "")} | created ${item.created_at.slice(0, 10)} | ${item.html_url}`;
      });
      const text = `Found ${data.total_count} total result(s), showing ${data.items.length}:\n${lines.join("\n")}`;
      return text.length > 20000 ? text.slice(0, 20000) + "\n...[truncated]" : text;
    },
  },
  {
    name: "cf_query_logs",
    description: "Query Cloudflare Workers Observability logs/traces/events for a time range.",
    parameters: {
      type: "object",
      properties: {
        timeframe_from: { type: "string", description: "Start of time range, ISO 8601 or epoch millis" },
        timeframe_to:   { type: "string", description: "End of time range, ISO 8601 or epoch millis" },
        script_name:    { type: "string", description: "Optional: scope to one Worker script" },
        limit:          { type: "number", description: "Max results (default ~100)" },
      },
      required: ["timeframe_from", "timeframe_to"],
    },
    execute: async ({ timeframe_from, timeframe_to, script_name, limit }) => {
      const data = await queryTelemetry({ timeframe_from, timeframe_to, script_name, limit });
      return JSON.stringify(data).slice(0, 30000);
    },
  },
  {
    name: "notion_get_page",
    description: "Read a Notion page's title and text content by page ID (read-only). Use this after notion_search finds a candidate page, to actually see what's on it -- notion_search only returns titles/ids, not content.",
    parameters: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Notion page ID, e.g. from notion_search results" },
      },
      required: ["page_id"],
    },
    execute: async ({ page_id }) => {
      const [page, blocksData] = await Promise.all([
        notionRequest(`/pages/${page_id}`),
        notionRequest(`/blocks/${page_id}/children?page_size=100`),
      ]);
      const title   = notionPageTitle(page);
      const blocks  = blocksData.results || [];
      const content = notionBlocksToText(blocks) || "(no content)";
      const hasMore = blocksData.has_more ? "\n[note: page has more than 100 blocks, only the first 100 are shown]" : "";
      const text = `# ${title}\n${content}${hasMore}`;
      return text.length > 20000 ? text.slice(0, 20000) + "\n...[truncated]" : text;
    },
  },
  {
    name: "notion_search",
    description: "Search pages and databases in the Notion workspace (read-only).",
    parameters: {
      type: "object",
      properties: {
        query:       { type: "string", description: "Search query string" },
        filter_type: { type: "string", description: "Restrict to 'page' or 'database' (optional)" },
        page_size:   { type: "number", description: "Number of results (default 10, max 100)" },
      },
      required: ["query"],
    },
    execute: async ({ query, filter_type, page_size = 10 }) => {
      const body = { query, page_size };
      if (filter_type) body.filter = { value: filter_type, property: "object" };
      const data = await notionRequest("/search", { method: "POST", body });
      if (!data.results?.length) return "No results found.";
      return data.results.map((r) => {
        const title = r.object === "page" ? notionPageTitle(r) : (notionDatabaseTitle(r) || "(untitled)");
        return `[${r.object}] ${title} — id: ${r.id}`;
      }).join("\n");
    },
  },
  {
    name: "notion_query_database",
    description: "Query rows from a Notion database (read-only), with an optional filter.",
    parameters: {
      type: "object",
      properties: {
        database_id: { type: "string", description: "Notion database ID" },
        page_size:   { type: "number", description: "Number of rows (default 20, max 100)" },
      },
      required: ["database_id"],
    },
    execute: async ({ database_id, page_size = 20 }) => {
      const data = await notionRequest(`/databases/${database_id}/query`, { method: "POST", body: { page_size } });
      if (!data.results?.length) return "No rows found.";
      return data.results.map((row) => {
        const props = Object.entries(row.properties || {}).map(([name, val]) => {
          if (val.type === "title") return `${name}: ${notionRichTextToString(val.title)}`;
          if (val.type === "rich_text") return `${name}: ${notionRichTextToString(val.rich_text)}`;
          return `${name}: ${JSON.stringify(val[val.type] ?? "")}`;
        }).join(" | ");
        return `- ${props}`;
      }).join("\n");
    },
  },

  // -- GitHub: issues / PRs --------------------------------------------
  {
    name: "github_get_issue",
    description: "Read a single GitHub issue's full body, labels, assignees, and (optionally) comments.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, issue_number: { type: "number" },
      include_comments: { type: "boolean" },
    }, required: ["repo", "issue_number"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, issue_number, include_comments = false }) => {
      const issue = await githubRequest(`/repos/${owner}/${repo}/issues/${issue_number}`);
      let text = `#${issue.number} [${issue.state}] ${issue.title}\nLabels: ${(issue.labels || []).map(l => l.name).join(", ") || "none"}\nAssignees: ${(issue.assignees || []).map(a => a.login).join(", ") || "none"}\n\n${issue.body || "(no body)"}`;
      if (include_comments && issue.comments > 0) {
        const comments = await githubRequest(`/repos/${owner}/${repo}/issues/${issue_number}/comments?per_page=50`);
        text += "\n\n--- comments ---\n" + comments.map(c => `${c.user?.login}: ${c.body}`).join("\n---\n");
      }
      return text.length > 20000 ? text.slice(0, 20000) + "\n...[truncated]" : text;
    },
  },
  {
    name: "github_list_pull_requests",
    description: "List pull requests in a repo, optionally filtered by state.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, state: { type: "string", description: "open, closed, or all (default open)" }, per_page: { type: "number" },
    }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, state = "open", per_page = 20 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/pulls?state=${state}&per_page=${Math.min(per_page, 100)}`);
      return data.map(pr => `#${pr.number} [${pr.state}${pr.draft ? " draft" : ""}] ${pr.title} (${pr.head?.ref} -> ${pr.base?.ref}) by ${pr.user?.login}`).join("\n") || "No pull requests found.";
    },
  },
  {
    name: "github_get_pull_request",
    description: "Get a single pull request's details, optionally including comments, reviews, and commits.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, pull_number: { type: "number" },
      include_comments: { type: "boolean" }, include_reviews: { type: "boolean" }, include_commits: { type: "boolean" },
    }, required: ["repo", "pull_number"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, pull_number, include_comments, include_reviews, include_commits }) => {
      const pr = await githubRequest(`/repos/${owner}/${repo}/pulls/${pull_number}`);
      let text = `#${pr.number} [${pr.state}] ${pr.title}\n${pr.head?.ref} -> ${pr.base?.ref} by ${pr.user?.login}\nMergeable: ${pr.mergeable} (${pr.mergeable_state})\n\n${pr.body || "(no body)"}`;
      if (include_comments) {
        const c = await githubRequest(`/repos/${owner}/${repo}/issues/${pull_number}/comments?per_page=50`);
        text += "\n\n--- comments ---\n" + c.map(x => `${x.user?.login}: ${x.body}`).join("\n---\n");
      }
      if (include_reviews) {
        const r = await githubRequest(`/repos/${owner}/${repo}/pulls/${pull_number}/reviews?per_page=50`);
        text += "\n\n--- reviews ---\n" + r.map(x => `${x.user?.login}: ${x.state} -- ${x.body || "(no comment)"}`).join("\n");
      }
      if (include_commits) {
        const cm = await githubRequest(`/repos/${owner}/${repo}/pulls/${pull_number}/commits?per_page=50`);
        text += "\n\n--- commits ---\n" + cm.map(x => `${x.sha.slice(0, 7)} ${x.commit.message.split("\n")[0]}`).join("\n");
      }
      return text.length > 25000 ? text.slice(0, 25000) + "\n...[truncated]" : text;
    },
  },
  {
    name: "github_get_pr_comments",
    description: "Get the conversation comments on a pull request.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, pull_number: { type: "number" }, per_page: { type: "number" } }, required: ["repo", "pull_number"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, pull_number, per_page = 50 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/issues/${pull_number}/comments?per_page=${Math.min(per_page, 100)}`);
      return data.map(c => `${c.user?.login} (${c.created_at?.slice(0, 10)}): ${c.body}`).join("\n---\n") || "No comments.";
    },
  },
  {
    name: "github_get_pr_reviews",
    description: "Get the formal reviews (approve/request-changes/comment) on a pull request.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, pull_number: { type: "number" }, per_page: { type: "number" } }, required: ["repo", "pull_number"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, pull_number, per_page = 50 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/pulls/${pull_number}/reviews?per_page=${Math.min(per_page, 100)}`);
      return data.map(r => `${r.user?.login}: ${r.state} -- ${r.body || "(no comment)"}`).join("\n") || "No reviews.";
    },
  },
  {
    name: "github_get_pr_mergeability",
    description: "Check whether a pull request can be merged (mergeable state, conflicts). GitHub computes this async, so this retries briefly if the result isn't ready yet.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, pull_number: { type: "number" } }, required: ["repo", "pull_number"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, pull_number }) => {
      let pr;
      for (let i = 0; i < 3; i++) {
        pr = await githubRequest(`/repos/${owner}/${repo}/pulls/${pull_number}`);
        if (pr.mergeable !== null) break;
        await new Promise(r => setTimeout(r, 1000));
      }
      return `mergeable: ${pr.mergeable}\nmergeable_state: ${pr.mergeable_state}\nrebaseable: ${pr.rebaseable}`;
    },
  },

  // -- GitHub: CI / checks -----------------------------------------------
  {
    name: "github_get_check_runs",
    description: "Get CI check-run results (pass/fail dots) for a commit or ref.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, ref: { type: "string" }, per_page: { type: "number" } }, required: ["repo", "ref"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, ref, per_page = 50 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/commits/${ref}/check-runs?per_page=${Math.min(per_page, 100)}`);
      return `${data.total_count} check run(s):\n` + data.check_runs.map(c => `${c.name}: ${c.status}/${c.conclusion}`).join("\n");
    },
  },
  {
    name: "github_get_combined_status",
    description: "Get the combined commit status (overall pass/fail/pending rollup) for a ref.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, ref: { type: "string" } }, required: ["repo", "ref"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, ref }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/commits/${ref}/status`);
      return `Overall state: ${data.state} (${data.total_count} statuses)\n` + (data.statuses || []).map(s => `${s.context}: ${s.state} -- ${s.description || ""}`).join("\n");
    },
  },
  {
    name: "github_list_workflow_runs",
    description: "List recent GitHub Actions workflow runs for a repo, optionally scoped to one workflow.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, workflow_id: { type: "string" }, branch: { type: "string" }, status: { type: "string" }, per_page: { type: "number" },
    }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, workflow_id, branch, status, per_page = 20 }) => {
      const qs = new URLSearchParams({ per_page: String(Math.min(per_page, 100)) });
      if (branch) qs.set("branch", branch);
      if (status) qs.set("status", status);
      const path = workflow_id ? `/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflow_id)}/runs?${qs}` : `/repos/${owner}/${repo}/actions/runs?${qs}`;
      const data = await githubRequest(path);
      return data.workflow_runs.map(r => `#${r.run_number} [${r.status}/${r.conclusion}] ${r.name} on ${r.head_branch} (${r.created_at?.slice(0, 10)}) -- run_id ${r.id}`).join("\n") || "No runs found.";
    },
  },
  {
    name: "github_get_workflow_run_logs",
    description: "Get a summary of a workflow run's jobs and steps (status/conclusion per step). For raw log text, use github_get_job_logs with a job_id from this result.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, run_id: { type: "number" } }, required: ["repo", "run_id"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, run_id }) => {
      const [run, jobsData] = await Promise.all([
        githubRequest(`/repos/${owner}/${repo}/actions/runs/${run_id}`),
        githubRequest(`/repos/${owner}/${repo}/actions/runs/${run_id}/jobs`),
      ]);
      let text = `Run #${run.run_number} [${run.status}/${run.conclusion}] ${run.name} on ${run.head_branch}\n\n`;
      text += jobsData.jobs.map(j => `Job ${j.id} "${j.name}": ${j.status}/${j.conclusion}\n` + (j.steps || []).map(s => `  - ${s.name}: ${s.status}/${s.conclusion}`).join("\n")).join("\n\n");
      return text.length > 20000 ? text.slice(0, 20000) + "\n...[truncated]" : text;
    },
  },
  {
    name: "github_get_job_logs",
    description: "Get raw log text for a specific workflow job (find the job_id via github_get_workflow_run_logs first, or pass job_name to look it up).",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, run_id: { type: "number" }, job_id: { type: "number" }, job_name: { type: "string" },
    }, required: ["repo", "run_id"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, run_id, job_id, job_name }) => {
      let id = job_id;
      if (!id) {
        const jobsData = await githubRequest(`/repos/${owner}/${repo}/actions/runs/${run_id}/jobs`);
        const match = job_name ? jobsData.jobs.find(j => j.name === job_name) : jobsData.jobs[0];
        if (!match) return `No job found${job_name ? ` matching "${job_name}"` : ""}.`;
        id = match.id;
      }
      const logs = await githubRequest(`/repos/${owner}/${repo}/actions/jobs/${id}/logs`, { accept: "application/vnd.github+json" });
      const text = typeof logs === "string" ? logs : JSON.stringify(logs);
      return text.length > 25000 ? "...[truncated, showing tail]...\n" + text.slice(-25000) : text;
    },
  },

  // -- GitHub: repo metadata / discovery ----------------------------------
  {
    name: "github_list_issues",
    description: "List issues in a repo (excludes pull requests), optionally filtered by state/labels/assignee.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, state: { type: "string" }, labels: { type: "string" }, assignee: { type: "string" }, per_page: { type: "number" },
    }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, state = "open", labels, assignee, per_page = 20 }) => {
      const qs = new URLSearchParams({ state, per_page: String(Math.min(per_page, 100)) });
      if (labels) qs.set("labels", labels);
      if (assignee) qs.set("assignee", assignee);
      const data = await githubRequest(`/repos/${owner}/${repo}/issues?${qs}`);
      const issues = data.filter(i => !i.pull_request);
      return issues.map(i => `#${i.number} [${i.state}] ${i.title}`).join("\n") || "No issues found.";
    },
  },
  {
    name: "github_list_releases",
    description: "List releases in a repo.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, per_page: { type: "number" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, per_page = 10 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/releases?per_page=${Math.min(per_page, 100)}`);
      return data.map(r => `${r.tag_name}${r.name ? ` (${r.name})` : ""} -- ${r.prerelease ? "prerelease" : r.draft ? "draft" : "release"}, published ${r.published_at?.slice(0, 10) || "n/a"}`).join("\n") || "No releases found.";
    },
  },
  {
    name: "github_list_tags",
    description: "List tags in a repo.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, per_page: { type: "number" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, per_page = 20 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/tags?per_page=${Math.min(per_page, 100)}`);
      return data.map(t => `${t.name} -- ${t.commit?.sha?.slice(0, 7)}`).join("\n") || "No tags found.";
    },
  },
  {
    name: "github_list_contributors",
    description: "List contributors to a repo with commit counts.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, per_page: { type: "number" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, per_page = 20 }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/contributors?per_page=${Math.min(per_page, 100)}`);
      return data.map(c => `${c.login}: ${c.contributions} commits`).join("\n") || "No contributors found.";
    },
  },
  {
    name: "github_get_repo",
    description: "Get repo metadata: description, default branch, language, stars, topics, etc.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo }) => {
      const r = await githubRequest(`/repos/${owner}/${repo}`);
      return `${r.full_name} (${r.visibility})\n${r.description || "(no description)"}\nDefault branch: ${r.default_branch} | Language: ${r.language} | Stars: ${r.stargazers_count} | Forks: ${r.forks_count} | Open issues: ${r.open_issues_count}\nTopics: ${(r.topics || []).join(", ") || "none"}\nURL: ${r.html_url}`;
    },
  },
  {
    name: "github_get_branch_protection",
    description: "Get branch protection rules for a branch (required checks, required reviews, etc.). Returns a note if the branch is unprotected or the caller lacks access.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, branch: { type: "string" } }, required: ["repo", "branch"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, branch }) => {
      try {
        const data = await githubRequest(`/repos/${owner}/${repo}/branches/${branch}/protection`);
        return JSON.stringify(data, null, 2).slice(0, 8000);
      } catch (err) {
        return `No accessible branch protection for "${branch}": ${err.message}`;
      }
    },
  },
  {
    name: "github_list_branches",
    description: "List branches in a repo.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/branches`);
      return data.map(b => `${b.name}${b.protected ? " (protected)" : ""}`).join("\n") || "No branches found.";
    },
  },
  {
    name: "github_get_repo_topics",
    description: "Get the topics/tags set on a repo.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo }) => {
      const data = await githubRequest(`/repos/${owner}/${repo}/topics`, { accept: "application/vnd.github.mercy-preview+json" });
      return (data.names || []).join(", ") || "No topics set.";
    },
  },
  {
    name: "github_list_directory",
    description: "List files and folders at a specific path in a repo (non-recursive; use github_get_file_tree for the full recursive tree).",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, ref: { type: "string" } }, required: ["repo"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, path = "", ref }) => {
      const qs = ref ? `?ref=${encodeURIComponent(ref)}` : "";
      const data = await githubRequest(`/repos/${owner}/${repo}/contents/${path}${qs}`);
      const entries = Array.isArray(data) ? data : [data];
      return entries.map(e => `${e.type === "dir" ? "dir " : "file"} ${e.path}`).join("\n") || "(empty)";
    },
  },

  // -- GitHub: commits / diffs / code search ------------------------------
  {
    name: "github_get_commit",
    description: "Get a commit's message, author, and changed files.",
    parameters: { type: "object", properties: { owner: { type: "string" }, repo: { type: "string" }, sha: { type: "string" } }, required: ["repo", "sha"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, sha }) => {
      const c = await githubRequest(`/repos/${owner}/${repo}/commits/${sha}`);
      const files = (c.files || []).map(f => `  ${f.status} ${f.filename} (+${f.additions}/-${f.deletions})`).join("\n");
      return `${c.sha.slice(0, 7)} by ${c.commit.author?.name} on ${c.commit.author?.date?.slice(0, 10)}\n${c.commit.message}\n\nFiles changed:\n${files || "(none)"}`;
    },
  },
  {
    name: "github_get_file_at_commit",
    description: "Read a file's contents as it existed at a specific commit SHA. ALWAYS call with no char_offset/char_limit first -- returns the whole file up to 30,000 chars in one call, or the first 30,000 plus total length and the offset to continue if longer. Only pass char_offset/char_limit once you already know you need a specific window (this function's own prior truncation notice on this same file/commit, or a search hit pointing at a known-large file) -- do not guess an offset on a file whose real size you haven't confirmed.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, path: { type: "string" }, commit: { type: "string" },
      char_offset: { type: "number", description: "Character offset to start reading from. Omit for default behavior." },
      char_limit: { type: "number", description: "Maximum characters to return (default 30000, max 100000). Ignored if char_offset is also omitted." },
    }, required: ["repo", "path", "commit"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, path, commit, char_offset, char_limit }) => {
      const content = await readFileViaBlob(owner, repo, path, commit);
      return sliceFileContentForModel(content, path, { char_offset, char_limit });
    },
  },
  {
    name: "github_diff_files",
    description: "Compare the same file (or two different files) between two refs/branches/commits and return a line-based diff. If files exceed 2000 lines, pass start_line and end_line to diff a specific slice.",
    parameters: { type: "object", properties: {
      owner: { type: "string" }, repo: { type: "string" }, path: { type: "string", description: "File path (used for both sides unless base_path/head_path given)" },
      base_ref: { type: "string" }, head_ref: { type: "string" }, base_path: { type: "string" }, head_path: { type: "string" },
      start_line: { type: "number", description: "Optional 1-indexed start line for ranged diffs when files are large" },
      end_line: { type: "number", description: "Optional 1-indexed end line for ranged diffs when files are large" },
    }, required: ["repo", "path", "base_ref", "head_ref"] },
    execute: async ({ owner = DEFAULT_OWNER, repo, path, base_ref, head_ref, base_path, head_path, start_line, end_line }) => {
      const [a, b] = await Promise.all([
        readFileViaBlob(owner, repo, base_path || path, base_ref),
        readFileViaBlob(owner, repo, head_path || path, head_ref),
      ]);
      const diff = simpleLineDiff(a, b, { start_line, end_line });
      return diff.length > 20000 ? diff.slice(0, 20000) + "\n...[truncated]" : diff;
    },
  },
  {
    name: "github_search_code",
    description: "Search code across GitHub using GitHub's code-search syntax (e.g. 'foo repo:owner/name', 'extension:js useState'). If the query is scoped to a single repo via repo:owner/name and GitHub's index returns nothing (a known gap for private repos), or if `ref` is given (GitHub's index only ever covers the default branch), this automatically falls back to fetching that repo as a tarball and grepping it locally instead of just reporting no results.",
    parameters: { type: "object", properties: {
      query: { type: "string", description: "Search query, e.g. 'foo repo:owner/name' or 'extension:js useState'" },
      per_page: { type: "number", description: "Number of results to return, max 100 (default 20)" },
      ref: { type: "string", description: "Branch, tag, or commit SHA to search instead of the default branch. Requires a repo:owner/name qualifier in the query -- GitHub's search index only covers the default branch, so this always uses the local content-search fallback rather than the real API." },
    }, required: ["query"] },
    execute: async ({ query, per_page = 20, ref }) => {
      const scoped = extractRepoQualifier(query);

      if (ref) {
        if (!scoped) {
          return "Error: `ref` requires a repo:owner/name qualifier in the query -- GitHub's search index only covers the default branch, so a specific repo must be named for the branch-aware fallback to know what to fetch.";
        }
        let fb;
        try {
          fb = await fallbackCodeSearch({ ...scoped, query, per_page, ref });
        } catch (err) {
          return `Branch search failed: ${err?.message ?? String(err)}`;
        }
        if (fb?.matches.length) {
          const lines = fb.matches.map((m) => `${scoped.owner}/${scoped.repo}/${m.path}:${m.line} -- ${m.snippet}`);
          return `Searched ${scoped.owner}/${scoped.repo}@${ref} directly (GitHub's code-search index only covers the default branch) -- scanned ${fb.scanned} file(s)${fb.truncated ? ", capped -- repo has more" : ""}:\n${lines.join("\n")}`;
        }
        return `No results found on ${scoped.owner}/${scoped.repo}@${ref} (scanned ${fb?.scanned ?? 0} file(s)${fb?.truncated ? ", capped -- repo has more" : ""}).`;
      }

      const data = await githubRequest(`/search/code?q=${encodeURIComponent(query)}&per_page=${Math.min(per_page, 100)}`);
      if (data.items?.length) {
        const text = `Found ${data.total_count} total, showing ${data.items.length}:\n` + data.items.map(i => `${i.repository.full_name}: ${i.path}`).join("\n");
        return text.length > 15000 ? text.slice(0, 15000) + "\n...[truncated]" : text;
      }

      if (scoped) {
        const fb = await fallbackCodeSearch({ ...scoped, query, per_page }).catch(() => null);
        if (fb?.matches.length) {
          const lines = fb.matches.map((m) => `${scoped.owner}/${scoped.repo}/${m.path}:${m.line} -- ${m.snippet}`);
          return `GitHub's code-search index returned nothing for this repo (a known gap for private repos), so this used a direct content search instead (scanned ${fb.scanned} file(s)${fb.truncated ? ", capped -- repo has more" : ""}):\n${lines.join("\n")}`;
        }
        if (fb) {
          return `No results found. Also tried a direct content search of ${scoped.owner}/${scoped.repo} (GitHub's search index can return empty for private repos regardless of permissions) -- scanned ${fb.scanned} file(s)${fb.truncated ? " (capped, repo has more)" : ""}, no match.`;
        }
      }

      return "No results found.";
    },
  },

  // -- Cloudflare: Workers / D1 / KV / R2 / Hyperdrive ---------------------
  {
    name: "cf_workers_list",
    description: "List all Cloudflare Workers scripts in the account.",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      const data = await cfAccountRequest("/workers/scripts");
      return (data || []).map(w => `${w.id} (modified ${w.modified_on?.slice(0, 10)})`).join("\n") || "No workers found.";
    },
  },
  {
    name: "cf_workers_get_worker",
    description: "Get settings/metadata for a single Cloudflare Worker.",
    parameters: { type: "object", properties: { scriptName: { type: "string" } }, required: ["scriptName"] },
    execute: async ({ scriptName }) => JSON.stringify(await cfAccountRequest(`/workers/scripts/${scriptName}/settings`), null, 2).slice(0, 8000),
  },
  {
    name: "cf_workers_get_worker_code",
    description: "Get the source code of a Cloudflare Worker.",
    parameters: { type: "object", properties: { scriptName: { type: "string" } }, required: ["scriptName"] },
    execute: async ({ scriptName }) => {
      const data = await cfAccountRequest(`/workers/scripts/${scriptName}`);
      const text = typeof data === "string" ? data : JSON.stringify(data);
      return text.length > 30000 ? text.slice(0, 30000) + "\n...[truncated]" : text;
    },
  },
  {
    name: "cf_d1_databases_list",
    description: "List D1 databases in the account.",
    parameters: { type: "object", properties: { name: { type: "string" } } },
    execute: async ({ name }) => {
      const qs = name ? `?name=${encodeURIComponent(name)}` : "";
      const data = await cfAccountRequest(`/d1/database${qs}`);
      return (data || []).map(d => `${d.name} -- ${d.uuid}`).join("\n") || "No databases found.";
    },
  },
  {
    name: "cf_d1_database_get",
    description: "Get details for a single D1 database.",
    parameters: { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
    execute: async ({ database_id }) => JSON.stringify(await cfAccountRequest(`/d1/database/${database_id}`), null, 2).slice(0, 5000),
  },
  {
    name: "cf_kv_namespaces_list",
    description: "List KV namespaces in the account.",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      const data = await cfAccountRequest("/storage/kv/namespaces");
      return (data || []).map(n => `${n.title} -- ${n.id}`).join("\n") || "No namespaces found.";
    },
  },
  {
    name: "cf_kv_namespace_get",
    description: "Get details for a single KV namespace.",
    parameters: { type: "object", properties: { namespace_id: { type: "string" } }, required: ["namespace_id"] },
    execute: async ({ namespace_id }) => JSON.stringify(await cfAccountRequest(`/storage/kv/namespaces/${namespace_id}`), null, 2).slice(0, 5000),
  },
  {
    name: "cf_r2_buckets_list",
    description: "List R2 buckets in the account.",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      const data = await cfAccountRequest("/r2/buckets");
      return (data?.buckets || data || []).map(b => `${b.name} (created ${b.creation_date?.slice(0, 10) || "n/a"})`).join("\n") || "No buckets found.";
    },
  },
  {
    name: "cf_r2_bucket_get",
    description: "Get details for a single R2 bucket.",
    parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
    execute: async ({ name }) => JSON.stringify(await cfAccountRequest(`/r2/buckets/${name}`), null, 2).slice(0, 5000),
  },
  {
    name: "cf_hyperdrive_configs_list",
    description: "List Hyperdrive configurations in the account.",
    parameters: { type: "object", properties: {} },
    execute: async () => {
      const data = await cfAccountRequest("/hyperdrive/configs");
      return (data || []).map(h => `${h.name} -- ${h.id}`).join("\n") || "No Hyperdrive configs found.";
    },
  },
  {
    name: "cf_hyperdrive_config_get",
    description: "Get details for a single Hyperdrive configuration.",
    parameters: { type: "object", properties: { hyperdrive_id: { type: "string" } }, required: ["hyperdrive_id"] },
    execute: async ({ hyperdrive_id }) => JSON.stringify(await cfAccountRequest(`/hyperdrive/configs/${hyperdrive_id}`), null, 2).slice(0, 5000),
  },
  {
    name: "cf_workers_observability_keys",
    description: "List available telemetry keys (log/trace/event fields) for a time range.",
    parameters: { type: "object", properties: { timeframe_from: { type: "string" }, timeframe_to: { type: "string" }, dataset: { type: "string" } }, required: ["timeframe_from", "timeframe_to"] },
    execute: async ({ timeframe_from, timeframe_to, dataset = "cloudflare-workers" }) => {
      const data = await cfAccountRequest("/workers/observability/telemetry/keys", { method: "POST", body: { dataset, timeframe: { from: toEpochMillis(timeframe_from), to: toEpochMillis(timeframe_to) } } });
      return JSON.stringify(data).slice(0, 8000);
    },
  },
  {
    name: "cf_workers_observability_values",
    description: "List the distinct values seen for a given telemetry key over a time range.",
    parameters: { type: "object", properties: {
      key: { type: "string" }, timeframe_from: { type: "string" }, timeframe_to: { type: "string" }, dataset: { type: "string" }, valueType: { type: "string", description: "string, boolean, or number (default string)" },
    }, required: ["key", "timeframe_from", "timeframe_to"] },
    execute: async ({ key, timeframe_from, timeframe_to, dataset = "cloudflare-workers", valueType = "string" }) => {
      const data = await cfAccountRequest("/workers/observability/telemetry/values", { method: "POST", body: { datasets: [dataset], key, type: valueType, timeframe: { from: toEpochMillis(timeframe_from), to: toEpochMillis(timeframe_to) } } });
      return JSON.stringify(data).slice(0, 8000);
    },
  },

  // -- Context7 -----------------------------------------------------------
  {
    name: "context7_search_library",
    description: "Search Context7's index for a library/framework by name to get its library ID.",
    parameters: { type: "object", properties: { libraryName: { type: "string" }, query: { type: "string" } }, required: ["libraryName", "query"] },
    execute: async ({ libraryName, query }) => {
      const data = await context7Request("/libs/search", { libraryName, query });
      return (data.results || []).map(r => `${r.id} -- ${r.title} (trust ${r.trustScore})`).join("\n") || "No libraries found.";
    },
  },
  {
    name: "context7_get_library_docs",
    description: "Fetch version-specific documentation and code examples for a library by its Context7 library ID (from context7_search_library).",
    parameters: { type: "object", properties: { libraryId: { type: "string" }, query: { type: "string" }, tokens: { type: "number" } }, required: ["libraryId", "query"] },
    execute: async ({ libraryId, query, tokens }) => {
      const data = await context7Request("/context", { libraryId, query, tokens });
      const text = typeof data === "string" ? data : (data.context || data.text || JSON.stringify(data));
      return text.length > 25000 ? text.slice(0, 25000) + "\n...[truncated]" : text;
    },
  },

  // -- Mem0 -----------------------------------------------------------------
  {
    name: "mem0_search",
    description: "Search memories in the Mem0 workspace using hybrid semantic + keyword retrieval.",
    parameters: { type: "object", properties: { query: { type: "string" }, limit: { type: "number" } }, required: ["query"] },
    execute: async ({ query, limit = 10 }) => {
      const data = await mem0Request("/v3/memories/search/", { method: "POST", body: { query, limit } });
      const results = data.results || data || [];
      return results.map(m => `[${m.score?.toFixed?.(2) ?? "?"}] ${m.memory || m.content}`).join("\n---\n") || "No memories found.";
    },
  },
  {
    name: "mem0_list",
    description: "List recent memories from the Mem0 workspace.",
    parameters: { type: "object", properties: { page_size: { type: "number" } } },
    execute: async ({ page_size = 20 }) => {
      const data = await mem0Request("/v3/memories/", { method: "POST", body: { page_size } });
      const results = data.results || data.memories || data || [];
      return results.map(m => `${m.id}: ${m.memory || m.content}`).join("\n") || "No memories found.";
    },
  },
  {
    name: "mem0_get",
    description: "Get the full content of a specific Mem0 memory by ID.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    execute: async ({ id }) => {
      const m = await mem0Request(`/v1/memories/${id}/`);
      return `${m.memory}\ncreated: ${m.created_at} | updated: ${m.updated_at}\nmetadata: ${JSON.stringify(m.metadata || {})}`;
    },
  },
  {
    name: "mem0_get_history",
    description: "Get the version/audit history of a Mem0 memory by ID.",
    parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    execute: async ({ id }) => {
      const data = await mem0Request(`/v1/memories/${id}/history/`);
      return (data || []).map(h => `${h.event} @ ${h.timestamp}: ${h.old_memory || ""} -> ${h.new_memory || ""}`).join("\n") || "No history found.";
    },
  },

  // -- Notion ---------------------------------------------------------------
  {
    name: "notion_get_database",
    description: "Get a Notion database's schema (title and property definitions) and basic info. Use this before notion_query_database to see what properties are available and their types.",
    parameters: { type: "object", properties: { database_id: { type: "string" } }, required: ["database_id"] },
    execute: async ({ database_id }) => {
      const data = await notionRequest(`/databases/${database_id}`);
      const title = notionDatabaseTitle(data);
      const propLines = Object.entries(data.properties || {}).map(([name, def]) => `  ${name}: ${def.type}`);
      return `# ${title}\nID: ${data.id}\nURL: ${data.url}\nCreated: ${data.created_time?.slice(0, 10)} | Last edited: ${data.last_edited_time?.slice(0, 10)}\n\nProperties:\n${propLines.join("\n") || "(none)"}`;
    },
  },
  {
    name: "notion_list",
    description: "List recent pages and/or databases in the Notion workspace, sorted by most recently edited first -- no search query needed. Use this (not notion_search) when the task is 'find the latest X' or 'what's changed recently in Notion' -- notion_search requires a keyword and doesn't guarantee recency ordering.",
    parameters: { type: "object", properties: {
      filter_type: { type: "string", description: "Restrict to 'page' or 'database' (optional, default both)" },
      page_size:   { type: "number", description: "Number of results (default 10, max 100)" },
    } },
    execute: async ({ filter_type, page_size = 10 }) => {
      const body = { query: "", sort: { direction: "descending", timestamp: "last_edited_time" }, page_size };
      if (filter_type) body.filter = { value: filter_type, property: "object" };
      const data = await notionRequest("/search", { method: "POST", body });
      if (!data.results?.length) return "No pages or databases found.";
      return data.results.map(r => {
        const title = r.object === "page" ? notionPageTitle(r) : (notionRichTextToString(r.title) || "(untitled)");
        return `[${r.object}] ${title} — id: ${r.id} — last edited ${r.last_edited_time?.slice(0, 16)}`;
      }).join("\n");
    },
  },
  {
    name: "notion_get_page_history",
    description: "Get the changelog/version history entries recorded on a Notion page (read-only; looks for logged changelog blocks, not Notion's native edit history).",
    parameters: { type: "object", properties: { page_id: { type: "string" } }, required: ["page_id"] },
    execute: async ({ page_id }) => {
      const data = await notionRequest(`/blocks/${page_id}/children?page_size=100`);
      const text = notionBlocksToText(data.results || []) || "(no content)";
      return text.length > 10000 ? text.slice(0, 10000) + "\n...[truncated]" : text;
    },
  },
];

export const FUNCTION_DECLARATIONS = [{
  functionDeclarations: FUNCTIONS.map(({ name, description, parameters }) => ({ name, description, parameters })),
}];
