/**
 * implement-review-fix, ported from a legacy `smithers-orchestrator` TSX
 * workflow to Smithers Flows.
 *
 * The legacy workflow was a `<Loop until={approved} maxIterations={4}
 * onMaxReached="return-last">` around implement → validate → a `<Parallel>` of
 * reviewers, with `approved` and the feedback recomputed from `ctx.outputMaybe`
 * every render tick. Flows has no loop node — a plan is always a DAG — so the
 * loop is a trampoline: `ImplementRound` is one round, and a round ends by
 * handing the next round its payload or by finishing.
 */
import * as AgentAction from "@smthrs/agent/AgentAction"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"

import { isApproved, renderFeedback, request } from "./feedback.ts"
import { fillPrompt, promptFiles } from "./prompts.ts"
import { ImplementResult, ImplementSummary, ReviewResult, ValidateResult } from "./schemas.ts"
import { reviewSeats, smartTool } from "./seats.ts"

/** The legacy `<Loop maxIterations={4}>` bound. */
export const MAX_ROUNDS = 4

export const ImplementPayload = Schema.Struct({
  prompt: Schema.optional(Schema.String),
})

/** The legacy `ctx.input.prompt ?? ...` default. */
export const DEFAULT_PROMPT = "Implement the requested change."

export const RoundPayload = Schema.Struct({
  prompt: Schema.String,
  feedback: Schema.NullOr(Schema.String),
  round: Schema.Number,
  reviewPasses: Schema.Number,
})

export const Implement = AgentAction.make("eikix/implement-review-fix/implement", {
  payload: { request: Schema.String },
  output: ImplementResult,
  seat: smartTool,
  system: ["Carry out the request in the current repository."],
  prompt: ({ request: text }) => fillPrompt(promptFiles.implement, { PROMPT: text }),
})

export const Validate = AgentAction.make("eikix/implement-review-fix/validate", {
  payload: { prompt: Schema.String },
  output: ValidateResult,
  seat: smartTool,
  system: ["Validate the repository against its own checks and report honestly."],
  prompt: ({ prompt }) => fillPrompt(promptFiles.validate, { PROMPT: prompt }),
})

/**
 * One reviewer per seat, which is what `ReviewLean` fanning out over
 * `agents.smart` meant. A legacy reviewer carried `continueOnFail`, so its
 * failure did not fail the round; `Node.catch` records a refusal instead, which
 * keeps the round's arithmetic honest — a reviewer that never answered is not
 * an approval.
 */
const reviewAction = (index: number, seat: string) =>
  AgentAction.make(`eikix/implement-review-fix/review-${index}`, {
    payload: { prompt: Schema.String, reviewer: Schema.String },
    output: ReviewResult,
    seat,
    system: ["Review the current repository changes with a strict production bar."],
    prompt: ({ prompt, reviewer }) =>
      fillPrompt(promptFiles.reviewLean, { REVIEWER: reviewer, PROMPT: prompt }),
  })

export const reviewActions = reviewSeats.map((seat, index) => reviewAction(index, seat))

/** The refusal a failed reviewer records, replacing the legacy dropped row. */
export const ReviewRefusal = Action.make("eikix/implement-review-fix/review-refusal", {
  payload: { reviewer: Schema.String },
  success: ReviewResult,
})

export const reviewRefusalLayer = ReviewRefusal.toLayer(({ reviewer }) =>
  Effect.succeed({
    reviewer,
    approved: false,
    feedback: "The reviewer did not return a verdict.",
    issues: [],
  })
)

/**
 * The run's summary.
 *
 * The legacy `<Task id="summary">` composed its sentence in the render body from
 * values it had in hand. A flows body plans over handles, not values, so the
 * sentence is composed where the values exist: inside the action.
 */
export const RecordSummary = Action.make("eikix/implement-review-fix/summary", {
  payload: { approved: Schema.Boolean, reviewPasses: Schema.Number },
  success: ImplementSummary,
})

export const recordSummaryLayer = RecordSummary.toLayer(({ approved, reviewPasses }) =>
  Effect.succeed({
    approved,
    iterations: reviewPasses,
    summary: approved
      ? "Implementation passed validation and lean review."
      : `Stopped with unresolved findings after ${reviewPasses} review passes.`,
  })
)

/** The join that turns a round's steps into the next round's carried state. */
export const RoundOutcome = Schema.Struct({
  prompt: Schema.String,
  approved: Schema.Boolean,
  feedback: Schema.NullOr(Schema.String),
  reviewPasses: Schema.Number,
})

export const JudgeRound = Action.make("eikix/implement-review-fix/judge", {
  payload: {
    prompt: Schema.String,
    validation: ValidateResult,
    reviews: Schema.Array(ReviewResult),
  },
  success: RoundOutcome,
})

export const judgeLayer = JudgeRound.toLayer(({ prompt, reviews, validation }) =>
  Effect.sync(() => ({
    prompt,
    approved: isApproved(validation, reviews, reviewSeats.length),
    feedback: renderFeedback(validation, reviews),
    reviewPasses: reviews.length,
  }))
)

type RoundInput = Action.PlannedPayload<typeof RoundPayload.Type>
type Handoff = { readonly to: (payload: RoundInput) => Node.Node<Flow.To<typeof RoundPayload.Type>> }
let registered: Handoff | undefined
const nextRound = (payload: RoundInput): Node.Node<Flow.To<typeof RoundPayload.Type>> => {
  if (registered === undefined) throw new Error("eikix/implement-review-fix/round is not registered")
  return registered.to(payload)
}

const reviewFanOut = (prompt: string) =>
  Node.all(
    Object.fromEntries(
      reviewActions.map((action, index) => [
        `review-${index}`,
        action.call({ prompt, reviewer: `reviewer-${index + 1}` }).pipe(
          Node.catch({
            onFailure: () => ReviewRefusal.call({ reviewer: `reviewer-${index + 1}` }),
          }),
        ),
      ]),
    ) as Record<string, Node.Node<typeof ReviewResult.Type, never, any>>,
  )

const finish = (outcome: Action.PlannedPayload<typeof RoundOutcome.Type>, approved: boolean) =>
  RecordSummary.call({ approved, reviewPasses: outcome.reviewPasses }).pipe(
    Node.andThen((summary) => Flow.done(summary)),
  )

export const ImplementRound = Flow.make("eikix/implement-review-fix/round", {
  payload: RoundPayload,
  success: ImplementSummary,
  error: AgentAction.AgentFailure,
  body: (round) => {
    // The round budget is payload data, so the last round plans a different
    // tail rather than discovering at run time that it has none.
    const last = round.round + 1 >= MAX_ROUNDS
    const judged = Implement.call({ request: request(round.prompt, round.feedback) }).pipe(
      Node.andThen(() =>
        Validate.call({ prompt: round.prompt }).pipe(
          Node.andThen((validation) =>
            // The legacy `<Parallel>` of reviewers: siblings in the plan.
            reviewFanOut(round.prompt).pipe(
              Node.andThen((reviews) =>
                JudgeRound.call({
                  prompt: round.prompt,
                  validation,
                  reviews: reviewActions.map((_, index) => reviews[`review-${index}`] as never),
                })
              ),
            )
          ),
        )
      ),
    )
    return last
      ? judged.pipe(
        Node.branch({
          if: (outcome) => outcome.approved,
          then: (outcome) => finish(outcome, true),
          // `onMaxReached="return-last"`: report the round in hand.
          else: (outcome) => finish(outcome, false),
        }),
      )
      : judged.pipe(
        Node.branch({
          if: (outcome) => outcome.approved,
          then: (outcome) => finish(outcome, true),
          else: (outcome) =>
            nextRound({
              prompt: round.prompt,
              feedback: outcome.feedback,
              round: round.round + 1,
              reviewPasses: outcome.reviewPasses,
            }),
        }),
      )
  },
})

registered = ImplementRound

export const ImplementReviewFix = Flow.make("eikix/implement-review-fix", {
  payload: ImplementPayload,
  success: ImplementSummary,
  error: AgentAction.AgentFailure,
  body: (payload) =>
    ImplementRound.to({
      prompt: payload.prompt ?? DEFAULT_PROMPT,
      feedback: null,
      round: 0,
      reviewPasses: 0,
    }),
})

export const implementReviewFixRegistration = Layer.mergeAll(
  Interpreter.layer(ImplementReviewFix),
  Interpreter.layer(ImplementRound),
  judgeLayer,
  recordSummaryLayer,
  reviewRefusalLayer,
)

export default ImplementReviewFix
