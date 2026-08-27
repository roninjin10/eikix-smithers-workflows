/**
 * ci-watch-babysit, ported from a legacy `smithers-orchestrator` TSX workflow
 * to Smithers Flows.
 *
 * The legacy workflow was `<Loop id="watch" until={done} maxIterations={1000}
 * continueAsNewEvery={100}>` around a `<Timer>` backoff, an inspection, and a
 * `<Branch>`. Flows has no loop node and no timer node: repetition is a
 * trampoline — one round is a flow that ends by handing the next round its
 * payload — and a wait is `Sleep.action`, a durable timer whose deadline
 * survives a restart. `continueAsNewEvery` has no counterpart and needs none:
 * each round is already its own plan, so a long watch does not grow one.
 */
import * as AgentAction from "@smthrs/agent/AgentAction"
import { Action, Flow, Interpreter, Sleep } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"

import { backoffMillis } from "./feedback.ts"
import { fillPrompt, promptFiles } from "./prompts.ts"
import { CiInspection, CiWatchReport, FixResult, RerunResult } from "./schemas.ts"
import { smartTool } from "./seats.ts"

/** The legacy `<Loop maxIterations={1000}>` bound. */
export const MAX_ROUNDS = 1000
/** The legacy fallback when the watch ended without a terminal inspection. */
export const NO_SUMMARY = "CI watch ended without a terminal inspection summary."
export const INFRA_REASON = "Infra-classified failure."
export const FIXED_REASON = "Deterministic failure was fixed."

export const WatchPayload = Schema.Struct({
  run: Schema.optional(Schema.String),
  repo: Schema.optional(Schema.String),
})

export const RoundPayload = Schema.Struct({
  run: Schema.String,
  repo: Schema.String,
  round: Schema.Number,
})

export const Inspect = AgentAction.make("eikix/ci-watch-babysit/inspect", {
  payload: { run: Schema.String, repo: Schema.String },
  output: CiInspection,
  seat: smartTool,
  system: ["Inspect the GitHub Actions run with `gh` and classify the failure honestly."],
  prompt: ({ repo, run }) => fillPrompt(promptFiles.ciObserve, { RUN: run, REPO: repo }),
})

export const Fix = AgentAction.make("eikix/ci-watch-babysit/fix", {
  payload: { run: Schema.String, repo: Schema.String, summary: Schema.String },
  output: FixResult,
  seat: smartTool,
  system: ["Patch only the active failure mode. No broad refactors."],
  prompt: ({ repo, run, summary }) =>
    fillPrompt(promptFiles.ciFix, { RUN: run, REPO: repo, SUMMARY: summary }),
})

export const Rerun = AgentAction.make("eikix/ci-watch-babysit/rerun", {
  payload: { run: Schema.String, repo: Schema.String, reason: Schema.String },
  output: RerunResult,
  seat: smartTool,
  system: ["Rerun the relevant run or failed jobs once, with `gh`."],
  prompt: ({ reason, repo, run }) =>
    fillPrompt(promptFiles.ciRerun, { RUN: run, REPO: repo, REASON: reason }),
})

/**
 * Carries an inspection into a further decision.
 *
 * A branch arm receives a planned handle, so the same node cannot be branched
 * on twice. The legacy round made three choices from one classification —
 * terminal, deterministic, infra — so two carries stand between them, each one
 * a keyed step that makes the next choice visible in the plan.
 */
export const CarryInspection = Action.make("eikix/ci-watch-babysit/carry-inspection", {
  payload: CiInspection,
  success: CiInspection,
})

export const CarryAgain = Action.make("eikix/ci-watch-babysit/carry-again", {
  payload: CiInspection,
  success: CiInspection,
})

export const carryLayer = Layer.merge(
  CarryInspection.toLayer((payload) => Effect.succeed(payload)),
  CarryAgain.toLayer((payload) => Effect.succeed(payload)),
)

/** The legacy `<Task id="report">`, composed where the values exist. */
export const Report = Action.make("eikix/ci-watch-babysit/report", {
  payload: {
    classification: CiInspection.fields.classification,
    summary: Schema.String,
    iterations: Schema.Number,
  },
  success: CiWatchReport,
})

export const reportLayer = Report.toLayer(({ classification, iterations, summary }) =>
  Effect.succeed({
    outcome:
      classification === "green"
        ? ("green" as const)
        : classification === "blocked"
        ? ("blocked" as const)
        : ("unknown" as const),
    iterations,
    summary: summary === "" ? NO_SUMMARY : summary,
  })
)

/** The legacy `done`: a terminal classification ends the watch. */
export const isTerminal = (classification: string): boolean =>
  classification === "green" || classification === "blocked" || classification === "unknown"

type RoundInput = Action.PlannedPayload<typeof RoundPayload.Type>
type Handoff = { readonly to: (payload: RoundInput) => Node.Node<Flow.To<typeof RoundPayload.Type>> }
let registered: Handoff | undefined
const nextRound = (payload: RoundInput): Node.Node<Flow.To<typeof RoundPayload.Type>> => {
  if (registered === undefined) throw new Error("eikix/ci-watch-babysit/round is not registered")
  return registered.to(payload)
}

export const WatchRound = Flow.make("eikix/ci-watch-babysit/round", {
  payload: RoundPayload,
  success: CiWatchReport,
  error: Schema.Union([AgentAction.AgentFailure, Sleep.SleepRequestInvalid]),
  body: (round) => {
    const { repo, round: iteration, run } = round
    const report = (inspection: Action.PlannedPayload<typeof CiInspection.Type>) =>
      Report.call({
        classification: inspection.classification,
        summary: inspection.summary,
        iterations: iteration + 1,
      }).pipe(Node.andThen((value) => Flow.done(value)))
    const continueWatching = () => nextRound({ run, repo, round: iteration + 1 })
    const inspect = Inspect.call({ run, repo })
    // The legacy `<Timer duration={backoffForIteration(ctx.iteration)}>`, as a
    // durable sleep: its deadline survives a restart.
    const wait = backoffMillis(iteration)
    const observed = wait === null
      ? inspect
      : Sleep.action.call({ millis: wait }).pipe(Node.andThen(() => inspect))
    return observed.pipe(
      Node.branch({
        if: (inspection) => isTerminal(inspection.classification),
        then: (inspection) => report(inspection),
        else: (inspection) =>
          CarryInspection.call(inspection).pipe(
            Node.branch({
              if: (carried) => carried.classification === "deterministic",
              then: (carried) =>
                Fix.call({ run, repo, summary: carried.summary }).pipe(
                  Node.andThen(() =>
                    Rerun.call({ run, repo, reason: FIXED_REASON }).pipe(
                      Node.andThen(() => continueWatching()),
                    )
                  ),
                ),
              else: (carried) =>
                CarryAgain.call(carried).pipe(
                  Node.branch({
                    if: (again) => again.classification === "infra",
                    then: () =>
                      Rerun.call({ run, repo, reason: INFRA_REASON }).pipe(
                        Node.andThen(() => continueWatching()),
                      ),
                    // A still-running check is simply watched again, which is
                    // what the legacy `<Branch else={infra ? … : null}>` did.
                    else: () => continueWatching(),
                  }),
                ),
            }),
          ),
      }),
    )
  },
  // The lineage's own budget, the legacy `maxIterations`.
  maxRounds: MAX_ROUNDS,
})

registered = WatchRound

export const CiWatchBabysit = Flow.make("eikix/ci-watch-babysit", {
  payload: WatchPayload,
  success: CiWatchReport,
  error: Schema.Union([AgentAction.AgentFailure, Sleep.SleepRequestInvalid]),
  body: (payload) => WatchRound.to({ run: payload.run ?? "", repo: payload.repo ?? "", round: 0 }),
})

/**
 * The registrations, without the sleep implementation.
 *
 * `Sleep.action` is an ordinary action, so the wait is a step a host chooses an
 * implementation for. Production merges `sleepLayer`; a test merges one that
 * returns immediately, which is how the backoff ladder is exercised without
 * waiting out a real 30-minute round.
 */
export const ciWatchBabysitRegistration = Layer.mergeAll(
  Interpreter.layer(CiWatchBabysit),
  Interpreter.layer(WatchRound),
  reportLayer,
  carryLayer,
)

/** The real durable timer: its deadline survives a restart. */
export const sleepLayer = Sleep.layer

export default CiWatchBabysit
