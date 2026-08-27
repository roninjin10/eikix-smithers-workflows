/**
 * The host wiring the `smithers` CLI used to supply.
 *
 * The legacy pack was executed with `smithers up <workflow.tsx>`, so the CLI
 * owned the engine, the database, and the credentials. A flow is a value, so
 * this module builds that composition instead: the pack's registrations and
 * action implementations, a durable engine over one SQLite file, and the agent
 * host. The seat resolver stays out — it is the credentialed half, and the
 * program that has provider keys provides it.
 */
import { NodeCrypto, NodeFileSystem } from "@effect/platform-node"
import * as Agent from "@smthrs/agent/Agent"
import * as AgentAction from "@smthrs/agent/AgentAction"
import { StepBoundary, WorkspaceSandbox } from "@smthrs/engine-store"
import { Action } from "@smthrs/flow"
import * as NodeRuntime from "@smthrs/flows/NodeRuntime"
import { Jj } from "@smthrs/kernel"
import * as Registry from "@smthrs/registry/Registry"
import { Effect, Layer, Option } from "effect"

import { ciBabysitRegistration } from "./ci-babysit.ts"
import { ciWatchBabysitRegistration, sleepLayer } from "./ci-watch-babysit.ts"
import { implementReviewFixRegistration } from "./implement-review-fix.ts"
import { prBabysitRegistration } from "./pr-babysit.ts"

/**
 * A Jujutsu service that records nothing. The engine calls it for compensable
 * snapshots; these flows drive a repository through an agent's own tools, so a
 * stub keeps the wiring honest without a jj binary.
 */
export const stubJj = Layer.succeed(
  Jj.Jj,
  Jj.make({
    snapshot: () => Effect.succeed({ changeId: "eikix-snapshot" as never }),
    restore: () => Effect.void,
    diff: () => Effect.succeed(""),
    workspaceAdd: () => Effect.void,
    workspaceForget: () => Effect.void,
    status: () => Effect.succeed(""),
  }),
)

/** One registry and one sandbox budget, shared by every model-backed step. */
export const agentHost = AgentAction.layerHost({
  registry: Registry.makeNoop({
    list: () => Effect.succeed([]),
    visible: () => Effect.succeed([]),
    getOption: () => Effect.succeed(Option.none()),
  }),
  limits: { calls: 64 },
  capabilityEnvelope: [],
  maxFrames: 32,
})

export const registrations = Layer.mergeAll(
  implementReviewFixRegistration,
  ciBabysitRegistration,
  ciWatchBabysitRegistration,
  prBabysitRegistration,
  sleepLayer,
)

/**
 * Everything the pack owns, over a durable engine at `filename`.
 *
 * `isAlive` answering `false` means "the recorded owner is gone, take the run",
 * which is what makes `scripts/supervise.ts` able to resume a run whose process
 * died, and which would be unsafe for a multi-process host.
 */
export const durableLayer = (filename: string) =>
  registrations.pipe(
    Layer.provideMerge(Layer.merge(agentHost, Agent.layer)),
    Layer.provideMerge(Agent.layerDefaults),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(
      NodeRuntime.layer(
        { filename, owner: { hostId: "eikix-workflows" }, isAlive: () => Effect.succeed(false) },
        StepBoundary.layer,
        WorkspaceSandbox.layerFileSystem(),
        Layer.empty,
      ),
    ),
    Layer.provideMerge(stubJj),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeFileSystem.layer),
  )
