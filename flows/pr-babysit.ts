/**
 * pr-babysit, ported from a legacy `smithers-orchestrator` TSX workflow to
 * Smithers Flows.
 *
 * The legacy body mounted `{needsFix ? <Task id="fix"/> : null}` after
 * re-reading the inspection each render. Here it is a `Node.branch`, so both
 * paths are in the plan before the PR is inspected.
 */
import * as AgentAction from "@smthrs/agent/AgentAction"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"

import { fillPrompt, promptFiles } from "./prompts.ts"
import { FixResult, PrInspection, PrReport } from "./schemas.ts"
import { smartTool } from "./seats.ts"

export const PrPayload = Schema.Struct({
  pr: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String),
})

/** The legacy fallback when the inspection produced no summary. */
export const NO_SUMMARY = "PR inspection did not produce a summary."

export const Inspect = AgentAction.make("eikix/pr-babysit/inspect", {
  payload: { pr: Schema.String, repo: Schema.String },
  output: PrInspection,
  seat: smartTool,
  system: ["Inspect the pull request with `gh` and name the next action honestly."],
  prompt: ({ pr, repo }) => fillPrompt(promptFiles.prObserve, { PR: pr, REPO: repo }),
})

export const Fix = AgentAction.make("eikix/pr-babysit/fix", {
  payload: { pr: Schema.String, repo: Schema.String, summary: Schema.String },
  output: FixResult,
  seat: smartTool,
  system: ["Address only the actionable deterministic issues. Keep the change lean."],
  prompt: ({ pr, repo, summary }) =>
    fillPrompt(promptFiles.prFix, { PR: pr, REPO: repo, SUMMARY: summary }),
})

/** The legacy `<Task id="report">`, composed where the values exist. */
export const Report = Action.make("eikix/pr-babysit/report", {
  payload: { action: PrInspection.fields.action, summary: Schema.String },
  success: PrReport,
})

export const reportLayer = Report.toLayer(({ action, summary }) =>
  Effect.succeed({
    action:
      action === "needs-human"
        ? ("blocked" as const)
        : action === "needs-fix"
        ? ("fix" as const)
        : ("none" as const),
    summary: summary === "" ? NO_SUMMARY : summary,
  })
)

export const PrBabysit = Flow.make("eikix/pr-babysit", {
  payload: PrPayload,
  success: PrReport,
  error: AgentAction.AgentFailure,
  body: (payload) => {
    const pr = payload.pr ?? ""
    const repo = payload.repo ?? ""
    const report = (inspection: Action.PlannedPayload<typeof PrInspection.Type>) =>
      Report.call({ action: inspection.action, summary: inspection.summary })
    return Inspect.call({ pr, repo }).pipe(
      Node.branch({
        if: (inspection) => inspection.action === "needs-fix",
        then: (inspection) =>
          Fix.call({ pr, repo, summary: inspection.summary }).pipe(
            Node.andThen(() => report(inspection)),
          ),
        else: (inspection) => report(inspection),
      }),
    )
  },
})

export const prBabysitRegistration = Layer.merge(Interpreter.layer(PrBabysit), reportLayer)

export default PrBabysit
