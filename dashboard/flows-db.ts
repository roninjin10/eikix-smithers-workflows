/**
 * The dashboard's read model, over the Smithers Flows schema.
 *
 * The legacy dashboard queried `_smithers_runs`, `_smithers_nodes`,
 * `_smithers_attempts`, `_smithers_events`, and the per-run `input` table, and
 * shelled out to the `smithers` CLI for `graph`, `inspect`, and `why`. Flows
 * persists a run in `flows_runs` and `flows_attempts` (`@smthrs/run-store`) and
 * its history in `flows_journal_events` (`@smthrs/journal`), and there is no
 * CLI in this repository — a flow is a value, so `inspect` is a query and
 * `graph` is `Graph.build`.
 *
 * Three legacy fields have no counterpart and are reported honestly as absent
 * rather than guessed:
 *
 * - `workflow_path` and `vcs_root`: a run is keyed by a caller-chosen execution
 *   id and records the flow it runs in `state_json.flowName`. Nothing records
 *   where the file lived or which checkout it ran against.
 * - the per-run `input` table: flows journals the payload whole, so the run's
 *   input is `state_json.payload`.
 * - `TokenUsageReported` events and `meta_json.agentModel`: the engine records
 *   attempt lifecycle, not provider accounting. The dashboard shows no token
 *   totals rather than inventing them.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

export type RunStatus =
  | "pending"
  | "running"
  | "suspended"
  | "completed"
  | "failed"
  | "cancelled";

export interface RunRow {
  run_id: string;
  flow_name: string | null;
  status: RunStatus;
  created_at_ms: number;
  started_at_ms: number | null;
  finished_at_ms: number | null;
  heartbeat_at_ms: number | null;
  input: Record<string, unknown> | null;
}

export interface StepRow {
  step_key_digest: string;
  attempt: number;
  state: string;
  started_at_ms: number;
  finished_at_ms: number | null;
  error: string | null;
  outcome: unknown;
}

const open = (databasePath: string): Database | null =>
  existsSync(databasePath) ? new Database(databasePath, { readonly: true }) : null;

const withDb = <T>(databasePath: string, fallback: T, fn: (db: Database) => T): T => {
  const db = open(databasePath);
  if (db === null) return fallback;
  try {
    return fn(db);
  } catch {
    // A database mid-migration has no tables yet; an empty dashboard is the
    // honest answer, not a 500.
    return fallback;
  } finally {
    db.close();
  }
};

const parse = (json: string | null): Record<string, unknown> | null => {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as unknown;
    return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

const STALE_HEARTBEAT_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * Every run worth showing.
 *
 * The legacy query also excluded `waiting-timer` runs with no node updates in
 * four hours and empty ghost runs. Flows parks a waiting run as `suspended`
 * with a recorded wake time rather than leaving it "running", and a run with no
 * attempts is a run that has not started, so only the stale-heartbeat exclusion
 * still describes something real.
 */
export function listRuns(databasePath: string, nowMs: number): RunRow[] {
  return withDb(databasePath, [] as RunRow[], (db) => {
    const rows = db
      .query(
        `SELECT run_id, status, created_at_ms, started_at_ms, finished_at_ms, heartbeat_at_ms, state_json
         FROM flows_runs
         WHERE NOT (
           status = 'running'
           AND heartbeat_at_ms IS NOT NULL
           AND heartbeat_at_ms < ?1
         )
         ORDER BY created_at_ms DESC`,
      )
      .all(nowMs - STALE_HEARTBEAT_THRESHOLD_MS) as Array<{
        run_id: string;
        status: RunStatus;
        created_at_ms: number;
        started_at_ms: number | null;
        finished_at_ms: number | null;
        heartbeat_at_ms: number | null;
        state_json: string | null;
      }>;
    return rows.map((row) => {
      const state = parse(row.state_json);
      const flowName = typeof state?.flowName === "string" ? state.flowName : null;
      const payload = state?.payload;
      return {
        run_id: row.run_id,
        flow_name: flowName,
        status: row.status,
        created_at_ms: row.created_at_ms,
        started_at_ms: row.started_at_ms,
        finished_at_ms: row.finished_at_ms,
        heartbeat_at_ms: row.heartbeat_at_ms,
        input:
          payload !== null && typeof payload === "object"
            ? (payload as Record<string, unknown>)
            : null,
      };
    });
  });
}

/** Every attempt of a run, newest step first. */
export function listSteps(databasePath: string, runId: string): StepRow[] {
  return withDb(databasePath, [] as StepRow[], (db) =>
    (
      db
        .query(
          `SELECT step_key_digest, attempt, state, started_at_ms, finished_at_ms, error_json, outcome_json
           FROM flows_attempts WHERE run_id = ?
           ORDER BY started_at_ms DESC, attempt DESC`,
        )
        .all(runId) as Array<{
          step_key_digest: string;
          attempt: number;
          state: string;
          started_at_ms: number;
          finished_at_ms: number | null;
          error_json: string | null;
          outcome_json: string | null;
        }>
    ).map((row) => ({
      step_key_digest: row.step_key_digest,
      attempt: row.attempt,
      state: row.state,
      started_at_ms: row.started_at_ms,
      finished_at_ms: row.finished_at_ms,
      error: row.error_json,
      outcome: parse(row.outcome_json),
    })),
  );
}

export interface RunInspection {
  run: RunRow | null;
  steps: StepRow[];
  events: Array<{ seq: number; event_type: string; emitted_at_ms: number }>;
}

/** The `smithers inspect` replacement: the run's own rows. */
export function inspectRun(databasePath: string, runId: string, nowMs: number): RunInspection {
  const run = listRuns(databasePath, nowMs).find((row) => row.run_id === runId) ?? null;
  const events = withDb(databasePath, [] as RunInspection["events"], (db) =>
    db
      .query(
        `SELECT seq, event_type, emitted_at_ms FROM flows_journal_events
         WHERE run_id = ? ORDER BY seq DESC LIMIT 200`,
      )
      .all(runId) as RunInspection["events"],
  );
  return { run, steps: listSteps(databasePath, runId), events };
}

/**
 * The `smithers why` replacement: why a run is not progressing.
 *
 * Flows records the reason a run is parked on the run row itself
 * (`waiting_reason`, `waiting_wake_at_ms`, `waiting_token`), so the answer is a
 * lookup rather than an agent's narration.
 */
export function whyRun(databasePath: string, runId: string): {
  status: string | null;
  waiting_reason: string | null;
  waiting_wake_at_ms: number | null;
  waiting_token: string | null;
} {
  return withDb(
    databasePath,
    { status: null, waiting_reason: null, waiting_wake_at_ms: null, waiting_token: null },
    (db) =>
      (db
        .query(
          `SELECT status, waiting_reason, waiting_wake_at_ms, waiting_token
           FROM flows_runs WHERE run_id = ?`,
        )
        .get(runId) as {
          status: string;
          waiting_reason: string | null;
          waiting_wake_at_ms: number | null;
          waiting_token: string | null;
        } | null) ?? {
        status: null,
        waiting_reason: null,
        waiting_wake_at_ms: null,
        waiting_token: null,
      },
  );
}
