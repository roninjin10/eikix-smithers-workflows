/**
 * Which runs a supervisor should resume.
 *
 * Kept apart from `scripts/supervise.ts` so the rule can be tested without
 * starting a polling loop.
 */
import { isFlowName } from "./registry.ts"

export interface SupervisedRun {
  readonly run_id: string
  readonly flow_name: string | null
  readonly status: string
  readonly heartbeat_at_ms: number | null
  readonly input: Record<string, unknown> | null
}

/**
 * A run the engine still calls `running` but whose owner stopped reporting.
 *
 * A parked run is not stale: flows records `suspended` with its own wake time,
 * and the engine wakes it. A run naming a flow this pack does not own is left
 * to whoever does.
 */
export const staleRuns = (
  rows: ReadonlyArray<SupervisedRun>,
  nowMs: number,
  threshold: number,
): ReadonlyArray<SupervisedRun> =>
  rows.filter(
    (row) =>
      row.status === "running" &&
      row.heartbeat_at_ms !== null &&
      nowMs - row.heartbeat_at_ms > threshold &&
      row.flow_name !== null &&
      isFlowName(row.flow_name),
  )
