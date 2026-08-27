/**
 * The pack's flows, by name.
 *
 * The legacy dashboard asked the CLI for a workflow's graph by *file path*
 * (`smithers graph .smithers/workflows/ci-babysit.tsx`). A flow is a value, so
 * a graph is `Graph.build(flow, payload)` and the thing to look up is the flow
 * itself.
 */
import { Graph } from "@smthrs/flow"

import { CiBabysit } from "./ci-babysit.ts"
import { CiWatchBabysit } from "./ci-watch-babysit.ts"
import { ImplementReviewFix } from "./implement-review-fix.ts"
import { PrBabysit } from "./pr-babysit.ts"

export const flows = {
  "eikix/implement-review-fix": ImplementReviewFix,
  "eikix/ci-babysit": CiBabysit,
  "eikix/ci-watch-babysit": CiWatchBabysit,
  "eikix/pr-babysit": PrBabysit,
} as const

export type FlowName = keyof typeof flows

export const isFlowName = (value: string): value is FlowName => value in flows

/** The plan a flow would produce for a payload: node ids, kinds, and edges. */
export const graphOf = (name: FlowName, payload: Record<string, unknown> = {}) => {
  const graph = Graph.build(flows[name] as never, payload as never)
  const nodes = Graph.nodes(graph).map((node) => ({
    id: node.id,
    kind: node.ast._tag,
    action: node.ast._tag === "ActionCall" ? node.ast.action : null,
    dependencies: [...node.dependencies],
  }))
  return { flow: name, nodes }
}
