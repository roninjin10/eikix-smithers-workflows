import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import { graphOf, isFlowName } from "../flows/registry.ts";
import { inspectRun, listRuns, whyRun, type RunRow } from "./flows-db.ts";

const root = import.meta.dir;
const indexPath = join(root, "index.html");
const clientEntry = join(root, "client.tsx");
const buildDir = join(root, ".build");
const clientPath = join(buildDir, "client.js");
const stylesPath = join(root, "styles.css");
const workspaceRoot = process.cwd();
const databasePath = process.env.FLOWS_DB ?? join(workspaceRoot, "flows.db");

function queryAllRuns(): RunRow[] {
  return listRuns(databasePath, Date.now());
}

function groupRunsByRepo(rows: RunRow[], nowMs: number) {
  // The legacy schema recorded a `vcs_root` per run; flows does not, so runs
  // group by the repository their own input names, and by the flow otherwise.
  const repoMap = new Map<
    string,
    { name: string; path: string; runs: unknown[] }
  >();

  for (const row of rows) {
    const input = row.input ?? undefined;
    const repoPath =
      typeof input?.repo === "string" ? input.repo : (row.flow_name ?? "unknown");

    if (!repoMap.has(repoPath)) {
      repoMap.set(repoPath, { name: repoPath, path: repoPath, runs: [] });
    }

    repoMap.get(repoPath)!.runs.push({
      id: row.run_id,
      workflow: row.flow_name ?? row.run_id,
      // No `workflow_path` column exists: a flow is a value, not a file the
      // engine records.
      workflowPath: null,
      status: row.status,
      startedAtMs: row.started_at_ms,
      elapsedMs: row.started_at_ms
        ? (row.finished_at_ms ?? nowMs) - row.started_at_ms
        : null,
      finishedAtMs: row.finished_at_ms,
      input: input as Record<string, string> | undefined,
    });
  }

  return Array.from(repoMap.values());
}

// --- Run inspection ---
//
// The legacy dashboard shelled out to `smithers inspect`, `smithers why`, and
// `smithers graph`. There is no CLI here: a run's state is rows, and a flow's
// graph is `Graph.build`.

type Json = Record<string, unknown>;

function shouldRetry(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("database is locked");
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 4) {
  let lastError: unknown;
  for (let index = 0; index < attempts; index += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (!shouldRetry(error) || index === attempts - 1) {
        throw error;
      }
      await Bun.sleep(150 * (index + 1));
    }
  }
  throw lastError;
}

// --- Graph cache ---

const graphCache = new Map<string, { data: Json; cachedAtMs: number }>();
const GRAPH_CACHE_TTL_MS = 60_000;

function getWorkflowGraph(flowName: string) {
  const cached = graphCache.get(flowName);
  const now = Date.now();
  if (cached && now - cached.cachedAtMs < GRAPH_CACHE_TTL_MS) {
    return cached.data;
  }
  if (!isFlowName(flowName)) {
    throw new Error(`unknown flow: ${flowName}`);
  }
  const data = graphOf(flowName) as unknown as Json;
  graphCache.set(flowName, { data, cachedAtMs: now });
  return data;
}

// --- Branch cache (GH run ID → branch, permanent since it never changes) ---

const branchCache = new Map<string, string>();
const branchPending = new Set<string>();

function resolveBranches(
  runs: Array<{ input?: Record<string, string>; branch?: string }>,
) {
  for (const run of runs) {
    const repo = run.input?.repo;
    const ghRunId = run.input?.run;
    if (!repo || !ghRunId) continue;

    const cacheKey = `${repo}:${ghRunId}`;
    const cached = branchCache.get(cacheKey);
    if (cached) {
      run.branch = cached;
      continue;
    }

    // Fetch in background — result shows up on next poll
    if (!branchPending.has(cacheKey)) {
      branchPending.add(cacheKey);
      (async () => {
        try {
          const proc = Bun.spawn(
            [
              "gh",
              "run",
              "view",
              ghRunId,
              "--repo",
              repo,
              "--json",
              "headBranch",
            ],
            { stdout: "pipe", stderr: "ignore" },
          );
          const text = await new Response(proc.stdout).text();
          await proc.exited;
          const data = JSON.parse(text);
          if (data.headBranch) {
            branchCache.set(cacheKey, data.headBranch);
          }
        } catch {
          // Ignore — will retry on next poll
        } finally {
          branchPending.delete(cacheKey);
        }
      })();
    }
  }
}

// --- HTTP helpers ---

function jsonResponse(data: unknown, status = 200) {
  return Response.json(data, { status });
}

function errorResponse(error: unknown, status = 500) {
  const message = error instanceof Error ? error.message : String(error);
  return jsonResponse({ error: message }, status);
}

// --- Build ---

async function buildDashboardBundle() {
  await mkdir(buildDir, { recursive: true });
  const result = await Bun.build({
    entrypoints: [clientEntry],
    outdir: buildDir,
    naming: "client.js",
    minify: false,
    target: "browser",
    format: "esm",
  });

  if (!result.success) {
    throw new Error(
      result.logs.map((log) => log.message).join("\n") ||
        "Failed to build dashboard client",
    );
  }
}

const dashboardBundle = buildDashboardBundle();

// --- Server ---

const server = Bun.serve({
  port: Number(process.env.PORT || 4311),
  idleTimeout: 30,
  async fetch(req) {
    const url = new URL(req.url);

    // Static assets
    if (url.pathname === "/") {
      await dashboardBundle;
      return new Response(await readFile(indexPath), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname === "/assets/client.js") {
      await dashboardBundle;
      return new Response(await readFile(clientPath), {
        headers: { "content-type": "text/javascript; charset=utf-8" },
      });
    }

    if (url.pathname === "/assets/styles.css") {
      return new Response(await readFile(stylesPath), {
        headers: { "content-type": "text/css; charset=utf-8" },
      });
    }

    // API: list all runs grouped by repo
    if (url.pathname === "/api/runs") {
      try {
        const rows = queryAllRuns();
        const repos = groupRunsByRepo(rows, Date.now());
        // Resolve GH branches in background — cached results appear on next poll
        const allRuns = repos.flatMap((r) => r.runs) as Array<{
          input?: Record<string, string>;
          branch?: string;
        }>;
        resolveBranches(allRuns);
        return jsonResponse({ repos, now: new Date().toISOString() });
      } catch (error) {
        return errorResponse(error);
      }
    }

    // API: run detail
    const runMatch = url.pathname.match(/^\/api\/run\/([^/]+)$/);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]);
      try {
        const [inspect, why] = await Promise.all([
          withRetry(async () => inspectRun(databasePath, runId, Date.now())),
          withRetry(async () => whyRun(databasePath, runId)),
        ]);

        return jsonResponse({
          inspect,
          why,
          // The engine records attempt lifecycle, not provider accounting:
          // there are no TokenUsageReported events and no `agentModel` on an
          // attempt's meta, so these stay empty rather than being invented.
          tokensByNode: {},
          agentByNode: {},
          now: new Date().toISOString(),
        });
      } catch (error) {
        return errorResponse(error);
      }
    }

    // API: workflow graph topology
    const graphMatch = url.pathname.match(/^\/api\/graph\/(.+)$/);
    if (graphMatch) {
      const flowName = decodeURIComponent(graphMatch[1]);
      try {
        const graph = getWorkflowGraph(flowName);
        return jsonResponse(graph);
      } catch (error) {
        return errorResponse(error);
      }
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`Smithers Flows dashboard listening on http://127.0.0.1:${server.port}`);
