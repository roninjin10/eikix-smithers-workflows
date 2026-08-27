import { NodeCrypto } from "@effect/platform-node"
import { FlowEngine } from "@smthrs/engine"
import { Action, Graph, Sleep } from "@smthrs/flow"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"

import { CiBabysit, Fix as CiFix, Inspect as CiInspect, Rerun as CiRerun, ciBabysitRegistration } from "../ci-babysit.ts"
import {
  CiWatchBabysit,
  Fix as WatchFix,
  Inspect as WatchInspect,
  Rerun as WatchRerun,
  ciWatchBabysitRegistration,
  isTerminal,
} from "../ci-watch-babysit.ts"
import { backoffMillis, isApproved, renderFeedback, request } from "../feedback.ts"
import {
  Implement,
  ImplementReviewFix,
  MAX_ROUNDS,
  Validate,
  implementReviewFixRegistration,
  reviewActions,
} from "../implement-review-fix.ts"
import { Fix as PrFix, Inspect as PrInspect, PrBabysit, prBabysitRegistration } from "../pr-babysit.ts"
import { fillPrompt, promptFiles } from "../prompts.ts"
import { reviewSeats } from "../seats.ts"
import { staleRuns } from "../supervise.ts"

/**
 * A composition is closed once the engine, the implementation table, and a
 * crypto are under it; the requirement types are erased here rather than in
 * every call site.
 */
const provide = <A, E, R>(effect: Effect.Effect<A, E, R>): Promise<A> =>
  Effect.runPromise(effect as unknown as Effect.Effect<A, E, never>)

const base = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  layer.pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
  ) as unknown as Layer.Layer<never>

describe("prompts", () => {
  it("substitutes every placeholder and drops the legacy schema trailer", () => {
    const filled = fillPrompt(promptFiles.ciFix, { RUN: "42", REPO: "o/r", SUMMARY: "boom" })
    expect(filled).toContain("# Fix CI Failure")
    expect(filled).toContain("42")
    expect(filled).toContain("boom")
    expect(filled).not.toContain("{{")
    expect(filled).not.toContain("REQUIRED OUTPUT")
  })
})

describe("the loop's arithmetic", () => {
  const review = (approved: boolean, issues: number) => ({
    reviewer: "reviewer-1",
    approved,
    feedback: "feedback",
    issues: Array.from({ length: issues }, () => ({
      severity: "major" as const,
      title: "t",
      file: null,
      description: "d",
    })),
  })

  it("approves only when validation is green and every reviewer is clean", () => {
    expect(isApproved({ summary: "", allPassed: true, failingSummary: null }, [review(true, 0), review(true, 0)], 2))
      .toBe(true)
    expect(isApproved({ summary: "", allPassed: true, failingSummary: null }, [review(true, 0)], 2)).toBe(false)
    expect(isApproved({ summary: "", allPassed: false, failingSummary: "x" }, [review(true, 0), review(true, 0)], 2))
      .toBe(false)
    expect(isApproved({ summary: "", allPassed: true, failingSummary: null }, [review(true, 1), review(true, 0)], 2))
      .toBe(false)
  })

  it("renders validation failures ahead of review findings", () => {
    const feedback = renderFeedback({ summary: "", allPassed: false, failingSummary: "tests red" }, [review(false, 1)])
    expect(feedback?.startsWith("VALIDATION FAILED\ntests red")).toBe(true)
    expect(feedback).toContain("- [major] t: d")
  })

  it("returns no feedback when nothing is wrong", () => {
    expect(renderFeedback({ summary: "", allPassed: true, failingSummary: null }, [review(true, 0)])).toBeNull()
  })

  it("appends findings to the request only when there are any", () => {
    expect(request("do it", null)).toBe("do it")
    expect(request("do it", "x")).toContain("ADDRESS THESE FINDINGS BEFORE ANYTHING ELSE:\nx")
  })

  it("keeps the legacy backoff ladder", () => {
    expect([0, 1, 2, 3, 4, 5].map(backoffMillis)).toEqual([
      null,
      30_000,
      120_000,
      600_000,
      600_000,
      1_800_000,
    ])
  })
})

describe("implement-review-fix", () => {
  const runtime = (state: { implements: number; approvedAt: number }) =>
    base(
      Layer.mergeAll(
        implementReviewFixRegistration,
        Implement.toLayer(() =>
          Effect.sync(() => {
            state.implements += 1
            return { summary: "did it", filesChanged: ["a.ts"], allTestsPassing: true }
          })
        ),
        Validate.toLayer(() =>
          Effect.succeed({ summary: "checked", allPassed: true, failingSummary: null })
        ),
        ...reviewActions.map((action, index) =>
          action.toLayer(({ reviewer }) =>
            Effect.succeed({
              reviewer,
              approved: state.implements >= state.approvedAt,
              feedback: state.implements >= state.approvedAt ? "fine" : "needs work",
              issues: state.implements >= state.approvedAt
                ? []
                : [{ severity: "major" as const, title: `r${index}`, file: null, description: "d" }],
            })
          )
        ),
      ),
    )

  it("fans one reviewer out per configured seat", () => {
    expect(reviewActions).toHaveLength(reviewSeats.length)
  })

  it("stops as soon as validation and every reviewer approve", async () => {
    const state = { implements: 0, approvedAt: 1 }
    const summary = await provide(
      ImplementReviewFix.execute({ prompt: "do it" }, { executionId: "irf-1" }).pipe(
        Effect.orDie,
        Effect.provide(runtime(state)),
      ),
    )
    expect(state.implements).toBe(1)
    expect(summary).toEqual({
      approved: true,
      iterations: reviewSeats.length,
      summary: "Implementation passed validation and lean review.",
    })
  })

  it("re-implements with the findings until approved", async () => {
    const state = { implements: 0, approvedAt: 3 }
    const summary = await provide(
      ImplementReviewFix.execute({ prompt: "do it" }, { executionId: "irf-2" }).pipe(
        Effect.orDie,
        Effect.provide(runtime(state)),
      ),
    )
    expect(state.implements).toBe(3)
    expect(summary.approved).toBe(true)
  })

  it("returns the last round at maxIterations, as onMaxReached=\"return-last\" did", async () => {
    const state = { implements: 0, approvedAt: 99 }
    const summary = await provide(
      ImplementReviewFix.execute({ prompt: "do it" }, { executionId: "irf-3" }).pipe(
        Effect.orDie,
        Effect.provide(runtime(state)),
      ),
    )
    expect(state.implements).toBe(MAX_ROUNDS)
    expect(summary.approved).toBe(false)
    expect(summary.summary).toContain(`after ${reviewSeats.length} review passes`)
  })
})

describe("ci-babysit", () => {
  const runtime = (classification: string, calls: Array<string>) =>
    base(
      Layer.mergeAll(
        ciBabysitRegistration,
        CiInspect.toLayer(() =>
          Effect.sync(() => {
            calls.push("inspect")
            return {
              status: "completed" as const,
              conclusion: "failure",
              classification: classification as never,
              failedJobs: ["build"],
              summary: "the build failed",
            }
          })
        ),
        CiFix.toLayer(() =>
          Effect.sync(() => {
            calls.push("fix")
            return { changedFiles: ["a.ts"], summary: "patched" }
          })
        ),
        CiRerun.toLayer(({ reason }) =>
          Effect.sync(() => {
            calls.push(`rerun:${reason}`)
            return { rerunTriggered: true, summary: "rerun" }
          })
        ),
      ),
    )

  it("fixes then reruns a deterministic failure", async () => {
    const calls: Array<string> = []
    const report = await provide(
      CiBabysit.execute({ run: "1", repo: "o/r" }, { executionId: "ci-1" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("deterministic", calls)),
      ),
    )
    expect(calls).toEqual(["inspect", "fix", "rerun:Deterministic failure was fixed."])
    expect(report.action).toBe("fix-and-rerun")
  })

  it("reruns an infra failure without fixing", async () => {
    const calls: Array<string> = []
    const report = await provide(
      CiBabysit.execute({ run: "1", repo: "o/r" }, { executionId: "ci-2" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("infra", calls)),
      ),
    )
    expect(calls).toEqual(["inspect", "rerun:Infra-classified failure."])
    expect(report.action).toBe("rerun")
  })

  it("does nothing for a green run", async () => {
    const calls: Array<string> = []
    const report = await provide(
      CiBabysit.execute({ run: "1", repo: "o/r" }, { executionId: "ci-3" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("green", calls)),
      ),
    )
    expect(calls).toEqual(["inspect"])
    expect(report).toEqual({ action: "none", summary: "the build failed" })
  })

  it("reports a blocked run as blocked", async () => {
    const report = await provide(
      CiBabysit.execute({ run: "1", repo: "o/r" }, { executionId: "ci-4" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("blocked", [])),
      ),
    )
    expect(report.action).toBe("blocked")
  })
})

describe("pr-babysit", () => {
  const runtime = (action: string, calls: Array<string>) =>
    base(
      Layer.mergeAll(
        prBabysitRegistration,
        PrInspect.toLayer(() =>
          Effect.sync(() => {
            calls.push("inspect")
            return {
              state: "open" as const,
              action: action as never,
              checksSummary: "red",
              reviewSummary: "changes requested",
              summary: "needs a fix",
            }
          })
        ),
        PrFix.toLayer(() =>
          Effect.sync(() => {
            calls.push("fix")
            return { changedFiles: ["a.ts"], summary: "patched" }
          })
        ),
      ),
    )

  it("fixes a PR that needs one", async () => {
    const calls: Array<string> = []
    const report = await provide(
      PrBabysit.execute({ pr: "7", repo: "o/r" }, { executionId: "pr-1" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("needs-fix", calls)),
      ),
    )
    expect(calls).toEqual(["inspect", "fix"])
    expect(report.action).toBe("fix")
  })

  it("blocks on a PR that needs a human, without touching it", async () => {
    const calls: Array<string> = []
    const report = await provide(
      PrBabysit.execute({ pr: "7", repo: "o/r" }, { executionId: "pr-2" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("needs-human", calls)),
      ),
    )
    expect(calls).toEqual(["inspect"])
    expect(report.action).toBe("blocked")
  })

  it("reports a clean PR as no action", async () => {
    const report = await provide(
      PrBabysit.execute({ pr: "7", repo: "o/r" }, { executionId: "pr-3" }).pipe(
        Effect.orDie,
        Effect.provide(runtime("clean", [])),
      ),
    )
    expect(report.action).toBe("none")
  })
})

describe("ci-watch-babysit", () => {
  it("treats green, blocked, and unknown as terminal", () => {
    expect(["green", "blocked", "unknown"].every(isTerminal)).toBe(true)
    expect(["running", "infra", "deterministic"].some(isTerminal)).toBe(false)
  })

  const runtime = (script: Array<string>, calls: Array<string>) =>
    base(
      Layer.mergeAll(
        ciWatchBabysitRegistration,
        // The ladder is real; the waiting is not. A scripted sleep records the
        // delay the round asked for and returns at once.
        Sleep.action.toLayer((payload) =>
          Effect.sync(() => {
            calls.push(`sleep:${payload.millis}`)
          })
        ),
        WatchInspect.toLayer(() =>
          Effect.sync(() => {
            const classification = script.shift() ?? "unknown"
            calls.push(`inspect:${classification}`)
            return {
              status: "completed" as const,
              conclusion: null,
              classification: classification as never,
              failedJobs: [],
              summary: `saw ${classification}`,
            }
          })
        ),
        WatchFix.toLayer(() =>
          Effect.sync(() => {
            calls.push("fix")
            return { changedFiles: [], summary: "patched" }
          })
        ),
        WatchRerun.toLayer(({ reason }) =>
          Effect.sync(() => {
            calls.push(`rerun:${reason}`)
            return { rerunTriggered: true, summary: "rerun" }
          })
        ),
      ),
    )

  it("watches until a terminal classification, acting on each round", async () => {
    const calls: Array<string> = []
    const report = await provide(
      CiWatchBabysit.execute({ run: "1", repo: "o/r" }, { executionId: "watch-1" }).pipe(
        Effect.orDie,
        Effect.provide(runtime(["deterministic", "infra", "running", "green"], calls)),
      ),
    )
    expect(calls).toEqual([
      "inspect:deterministic",
      "fix",
      "rerun:Deterministic failure was fixed.",
      "sleep:30000",
      "inspect:infra",
      "rerun:Infra-classified failure.",
      "sleep:120000",
      "inspect:running",
      "sleep:600000",
      "inspect:green",
    ])
    expect(report).toEqual({ outcome: "green", iterations: 4, summary: "saw green" })
  }, 60_000)

  it("ends on the first round when the run is already green", async () => {
    const calls: Array<string> = []
    const report = await provide(
      CiWatchBabysit.execute({ run: "1", repo: "o/r" }, { executionId: "watch-2" }).pipe(
        Effect.orDie,
        Effect.provide(runtime(["green"], calls)),
      ),
    )
    expect(calls).toEqual(["inspect:green"])
    expect(report.iterations).toBe(1)
  })
})

describe("the plans", () => {
  it("are stable across builds", () => {
    const shape = (build: () => unknown) => JSON.stringify(build())
    const ci = () => Graph.nodes(Graph.build(CiBabysit, { run: "1", repo: "o/r" })).map((n) => n.id)
    const pr = () => Graph.nodes(Graph.build(PrBabysit, { pr: "7", repo: "o/r" })).map((n) => n.id)
    expect(shape(ci)).toEqual(shape(ci))
    expect(shape(pr)).toEqual(shape(pr))
  })

  it("plan every branch of ci-babysit before anything runs", () => {
    const actions = Graph.nodes(Graph.build(CiBabysit, { run: "1", repo: "o/r" }))
      .filter((node) => node.ast._tag === "ActionCall")
      .map((node) => (node.ast as { action: string }).action)
    expect(new Set(actions)).toEqual(
      new Set([
        "eikix/ci-babysit/inspect",
        "eikix/ci-babysit/fix",
        "eikix/ci-babysit/rerun",
        "eikix/ci-babysit/carry-inspection",
        "eikix/ci-babysit/report",
      ]),
    )
  })
})

describe("the supervisor's stale-run rule", () => {
  const row = (overrides: Partial<Parameters<typeof staleRuns>[0][number]> = {}) => ({
    run_id: "r1",
    flow_name: "eikix/ci-babysit",
    status: "running",
    heartbeat_at_ms: 0,
    input: {},
    ...overrides,
  })

  it("picks up a running run whose heartbeat stopped", () => {
    expect(staleRuns([row({ heartbeat_at_ms: 1_000 })], 100_000, 30_000).map((r) => r.run_id)).toEqual(["r1"])
  })

  it("leaves a live run, a parked run, and an unknown flow alone", () => {
    expect(staleRuns([row({ heartbeat_at_ms: 99_000 })], 100_000, 30_000)).toEqual([])
    expect(staleRuns([row({ status: "suspended" })], 100_000, 30_000)).toEqual([])
    expect(staleRuns([row({ flow_name: "someone-elses/flow" })], 100_000, 30_000)).toEqual([])
    expect(staleRuns([row({ flow_name: null })], 100_000, 30_000)).toEqual([])
  })
})
