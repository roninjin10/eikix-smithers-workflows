/**
 * Resume runs whose owner died — what `smithers supervise` did.
 *
 * The legacy supervisor shelled out to `smithers ps` and `smithers supervise`
 * inside a tmux session. There is no CLI here: a stale run is a `flows_runs`
 * row whose heartbeat stopped, and resuming it is executing the same flow with
 * the same execution id. The engine's journal decides where that continues, so
 * a resume repeats nothing.
 */
import { join } from "node:path";
import { Effect } from "effect";

import { flows } from "../flows/registry.ts";
import { staleRuns } from "../flows/supervise.ts";
import { durableLayer } from "../flows/runtime.ts";
import { listRuns } from "../dashboard/flows-db.ts";

const databasePath = process.env.FLOWS_DB ?? join(process.cwd(), "flows.db");
const intervalMs = Number(process.env.SMITHERS_SUPERVISOR_INTERVAL_MS ?? "10000");
const staleMs = Number(process.env.SMITHERS_SUPERVISOR_STALE_MS ?? "30000");

const resume = async (runId: string, flowName: string, payload: Record<string, unknown>) => {
  const flow = flows[flowName as keyof typeof flows];
  console.log(`resuming ${runId} (${flowName})`);
  await Effect.runPromise(
    (flow as unknown as {
      execute: (p: unknown, o: { executionId: string }) => Effect.Effect<unknown, unknown, unknown>
    })
      .execute(payload, { executionId: runId })
      .pipe(Effect.provide(durableLayer(databasePath)), Effect.scoped) as Effect.Effect<unknown>,
  ).catch((error: unknown) => {
    console.error(`resume failed for ${runId}: ${String(error).slice(0, 400)}`);
  });
};

const tick = async () => {
  const now = Date.now();
  // `listRuns` hides stale-heartbeat runs from the dashboard, so the supervisor
  // reads with no threshold and applies its own.
  const rows = listRuns(databasePath, 0);
  for (const row of staleRuns(rows, now, staleMs)) {
    await resume(row.run_id, row.flow_name as string, row.input ?? {});
  }
};

if (process.argv[2] === "once") {
  await tick();
} else {
  console.log(`supervising ${databasePath} every ${intervalMs}ms (stale after ${staleMs}ms)`);
  for (;;) {
    await tick();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
