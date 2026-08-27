/**
 * ci-babysit, ported from a legacy `smithers-orchestrator` TSX workflow to
 * Smithers Flows.
 *
 * The legacy body mounted `{needsFix ? <Task id="fix"/> : null}` and
 * `{needsRerun ? <Task id="rerun"/> : null}`, recomputing both from
 * `ctx.outputMaybe` on each render. Here the classification drives two nested
 * `Node.branch`es, so all four paths are in the plan before the run inspects
 * anything.
 */
import * as AgentAction from "@smthrs/agent/AgentAction"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"

import { fillPrompt, promptFiles } from "./prompts.ts"
import { CiInspection, CiReport, FixResult, RerunResult } from "./schemas.ts"
import { smartTool } from "./seats.ts"

export const CiPayload = Schema.Struct({
  run: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String),
})

export const Inspect = AgentAction.make("eikix/ci-babysit/inspect", {
  payload: { run: Schema.String, repo: Schema.String },
  output: CiInspection,
  seat: smartTool,
  system: ["Inspect the GitHub Actions run with `gh` and classify the failure honestly."],
  prompt: ({ repo, run }) => fillPrompt(promptFiles.ciObserve, { RUN: run, REPO: repo }),
})

export const Fix = AgentAction.make("eikix/ci-babysit/fix", {
  payload: { run: Schema.String, repo: Schema.String, summary: Schema.String },
  output: FixResult,
  seat: smartTool,
  system: ["Patch only the active failure mode. No broad refactors."],
  prompt: ({ repo, run, summary }) =>
    fillPrompt(promptFiles.ciFix, { RUN: run, REPO: repo, SUMMARY: summary }),
})

export const Rerun = AgentAction.make("eikix/ci-babysit/rerun", {
  payload: { run: Schema.String, repo: Schema.String, reason: Schema.String },
  output: RerunResult,
  seat: smartTool,
  system: ["Rerun the relevant run or failed jobs once, with `gh`."],
  prompt: ({ reason, repo, run }) =>
    fillPrompt(promptFiles.ciRerun, { RUN: run, REPO: repo, REASON: reason }),
})

/** The legacy reasons, kept verbatim. */
export const INFRA_REASON = "Infra-classified failure."
export const FIXED_REASON = "Deterministic failure was fixed."
/** The legacy fallback when the inspection produced no summary. */
export const NO_SUMMARY = "Run inspection did not produce a summary."

/**
 * Carries the inspection into a second decision.
 *
 * A branch arm receives a planned handle, not a value, so the same node cannot
 * be branched on twice. Naming the inspection as an action's payload gives the
 * second decision a node of its own — one keyed step, and the three-way choice
 * the legacy `{needsFix ? … }` / `{needsRerun ? … }` pair made stays visible in
 * the plan.
 */
export const CarryInspection = Action.make("eikix/ci-babysit/carry-inspection", {
  payload: CiInspection,
  success: CiInspection,
})

export const carryLayer = CarryInspection.toLayer((payload) => Effect.succeed(payload))

/** The legacy `<Task id="report">`, composed where the values exist. */
export const Report = Action.make("eikix/ci-babysit/report", {
  payload: { classification: CiInspection.fields.classification, summary: Schema.String },
  success: CiReport,
})

export const reportLayer = Report.toLayer(({ classification, summary }) =>
  Effect.succeed({
    action:
      classification === "green" || classification === "running"
        ? ("none" as const)
        : classification === "blocked"
        ? ("blocked" as const)
        : classification === "deterministic"
        ? ("fix-and-rerun" as const)
        : ("rerun" as const),
    summary: summary === "" ? NO_SUMMARY : summary,
  })
)

export const CiBabysit = Flow.make("eikix/ci-babysit", {
  payload: CiPayload,
  success: CiReport,
  error: AgentAction.AgentFailure,
  body: (payload) => {
    const run = payload.run ?? ""
    const repo = payload.repo ?? ""
    const report = (inspection: Action.PlannedPayload<typeof CiInspection.Type>) =>
      Report.call({ classification: inspection.classification, summary: inspection.summary })
    return Inspect.call({ run, repo }).pipe(
      Node.branch({
        // The legacy `needsFix`: a deterministic failure is fixed, then rerun.
        if: (inspection) => inspection.classification === "deterministic",
        then: (inspection) =>
          Fix.call({ run, repo, summary: inspection.summary }).pipe(
            Node.andThen(() =>
              Rerun.call({ run, repo, reason: FIXED_REASON }).pipe(
                Node.andThen(() => report(inspection)),
              )
            ),
          ),
        else: (inspection) =>
          CarryInspection.call(inspection).pipe(
            Node.branch({
              // The legacy `needsRerun` without a fix: infra failures only.
              if: (carried) => carried.classification === "infra",
              then: (carried) =>
                Rerun.call({ run, repo, reason: INFRA_REASON }).pipe(
                  Node.andThen(() => report(carried)),
                ),
              else: (carried) => report(carried),
            }),
          ),
      }),
    )
  },
})

export const ciBabysitRegistration = Layer.mergeAll(
  Interpreter.layer(CiBabysit),
  reportLayer,
  carryLayer,
)

export default CiBabysit
