# Migration: `smithers-orchestrator` JSX → Smithers Flows

The pack was four TSX workflows and two TSX components on
`smithers-orchestrator` (`latest`), run by the `smithers` CLI, with a dashboard
and a supervisor that both shelled out to it. All of that moved.

## The workflows

| Legacy | Now | Why |
| --- | --- | --- |
| `createSmithers({ implement, validate, review, … })` | `Flow.make` per flow | A flow declares its own payload and success schema. |
| `<Workflow>` / `<Sequence>` | the flow `body` with `Node.andThen` | The plan is built once; sequencing is a continuation, not a rendered child list. |
| `<Parallel>` of reviewers | `Node.all` over one action per reviewer seat | Siblings in one plan. A legacy `<Task agent={[a, b]}>` meant "any of these"; the fan-out is the only place the pool genuinely meant "each of these". |
| `<Loop until={…} maxIterations={4} onMaxReached="return-last">` | the `ImplementRound` trampoline | Flows has no loop node — a plan is always a DAG. A round is a flow that ends by handing the next round its payload, so every implement/validate/review is a keyed node and a crash resumes at the frontier. The bound is payload data, so the last round plans a different tail. |
| `<Branch if={…} then={…} else={…}>` and `{cond ? <Task/> : null}` | `Node.branch` | Both arms are in the plan before anything runs. |
| a three-way choice from one value | `Node.branch` plus a `carry-inspection` action | A branch arm receives a planned handle, so the same node cannot be branched twice. Naming the value as an action's payload gives the second decision a node of its own. |
| `<Timer duration="30s">` | `Sleep.action` | A durable timer whose deadline survives a restart. `Sleep` is an ordinary action, so a test scripts the wait and the ladder is exercised in milliseconds. |
| `continueAsNewEvery={100}` | nothing needed | Each round is already its own plan, so a long watch does not grow one. |
| `continueOnFail` on a reviewer | `Node.catch` recording a refusal | The legacy flag dropped the row, which silently made a crashed reviewer look like an absent one. A refusal is recorded instead, so the approval arithmetic cannot be fooled. |
| `<Task agent={agents.smartTool} output={zodSchema}>` | `AgentAction.make(..., { seat, system, prompt, output })` | A model call is an ordinary action; the seat is an id the host resolves. |
| `agents.ts` constructing `ClaudeCodeAgent` / `CodexAgent` | `flows/seats.ts` seat ids | Nothing is constructed at authoring time and no credential is in the pack. |
| `.mdx` prompt components with `{props.schema}` | `.md` templates + `fillPrompt` | A flows prompt is a string built from the step payload. The `REQUIRED OUTPUT: {props.schema}` trailer is gone from every template: flows renders the `output` schema into the run's system teaching itself and decodes the answer against it. |
| `<Task id="report">{{ … }}</Task>` composing a sentence in the render body | a `report` action | A body plans over handles, not values, so a sentence built from step results is composed inside an action. |
| `timeoutMs` / `heartbeatTimeoutMs` | engine retry deadline and ownership fence | Flows owns liveness. |
| `preload.ts` calling `mdxPlugin()` | deleted | There is no MDX to compile. |
| `smithers.config.ts` `repoCommands` | deleted | It configured the legacy CLI's repo commands; the validate step's prompt still says what to run. |

## The dashboard

`dashboard/flows-db.ts` is new and reads `flows_runs`, `flows_attempts`, and
`flows_journal_events`. The `smithers` CLI calls are gone: `inspect` and `why`
are queries (flows records a parked run's reason on the run row), and `graph` is
`Graph.build` over `flows/registry.ts`.

Three legacy fields have no counterpart and are reported as absent rather than
guessed:

- `workflow_path` and `vcs_root` — a run records the flow it runs
  (`state_json.flowName`), not where the file lived or which checkout it used.
  Runs group by the repository their own input names instead.
- the per-run `input` table — flows journals the payload whole, so the input is
  `state_json.payload`.
- `TokenUsageReported` events and `meta_json.agentModel` — the engine records
  attempt lifecycle, not provider accounting, so the dashboard shows no token
  totals.

## The supervisor

`scripts/supervisor.ts` still manages the tmux session, but `smithers ps` and
`smithers supervise` are gone. `scripts/ps.ts` prints the runs from the engine's
tables, and `scripts/supervise.ts` resumes a run whose heartbeat stopped by
executing the same flow with the same execution id — the journal decides where
it continues, so a resume repeats nothing. The rule itself lives in
`flows/supervise.ts` so it is testable without a polling loop. The legacy
script's hard-coded checkout path is now `SMITHERS_SUPERVISOR_WORKSPACE`.

## Dependencies

`smithers-orchestrator` and `zod` are gone. The pack depends on `@smthrs/flow`,
`@smthrs/agent`, `@smthrs/engine`, `@smthrs/engine-store`, `@smthrs/flows`,
`@smthrs/plan`, `@smthrs/kernel`, `@smthrs/model`, `@smthrs/registry`,
`@smthrs/run-store`, `@smthrs/journal`, and `effect`. React stays for the
dashboard client, and `tsconfig.json`'s `jsxImportSource` now points at it
instead of the orchestrator. Those engine packages are unpublished, so the
manifest pins them by `file:` path to a local Smithers Flows checkout.

## Verification

`npm run typecheck` over the whole repo and `npm test` — 24 vitest tests:
prompt substitution and the dropped schema trailer, the loop's approval and
feedback arithmetic and the backoff ladder, implement-review-fix stopping on the
first clean round, looping until approved, and returning the last round at the
cap, every branch of ci-babysit and pr-babysit driven end to end with the seats
scripted, ci-watch-babysit walking deterministic → infra → running → green with
the real ladder and a scripted sleep, plan determinism and completeness, and the
supervisor's stale-run rule.
