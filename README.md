# smithers-workflows

Private [Smithers Flows](https://github.com/smithersai/flows) library for repeatable coding and GitHub operations.

## Workflows

- `implement-review-fix`
  - implement a change
  - validate it
  - review for safety, validity, and maximum leanness
  - fix and loop until clean or capped
- `ci-babysit`
  - inspect a GitHub Actions run
  - distinguish green, in-progress, infra, deterministic, and blocked outcomes
  - rerun infra flakes or patch deterministic failures
- `ci-watch-babysit`
  - watch a GitHub Actions run over time
  - wait durably with backoff between inspections (a `Sleep` step, whose deadline survives a restart)
  - rerun infra flakes or patch deterministic failures until the run turns green or blocked
- `pr-babysit`
  - inspect a pull request
  - summarize checks and actionable review pressure
  - patch when the PR needs deterministic fixes

## Structure

- `flows/` the flows, their schemas, seats, and the pure loop arithmetic
- `flows/registry.ts` the flows by name, and their plans
- `flows/runtime.ts` the durable host: registrations, engine, agent host
- `.smithers/prompts/` prompt templates

## Run

```bash
npm install
```

The `@smthrs/*` engine packages are not published to npm yet, so `package.json`
resolves them from a local Smithers Flows checkout. Point those `file:` paths at
your own clone of https://github.com/smithersai/flows if it lives elsewhere.

A flow is a value, so a run starts explicitly rather than through a CLI:

```ts
import { ImplementReviewFix } from "./flows/implement-review-fix.ts"
import { durableLayer } from "./flows/runtime.ts"

await Effect.runPromise(
  ImplementReviewFix.execute({ prompt: "…" }, { executionId: "irf-1" }).pipe(
    Effect.provide(durableLayer("flows.db")),
    Effect.provide(seats),   // your SeatResolver: the credentialed half
    Effect.scoped,
  ),
)
```

## Tests

```bash
npm test        # vitest, no network: every flow with its seats scripted
npm run typecheck
```

## Dashboard

Start the local run dashboard:

```bash
bun run dashboard
```

Then open:

```text
http://127.0.0.1:4311
```

It renders local runs in progress, step state, attempts, and parked reasons by
querying the engine's own tables (`flows_runs`, `flows_attempts`,
`flows_journal_events`) — there is no CLI to shell out to. Token totals are not
shown: the engine records attempt lifecycle, not provider accounting.

## Hooks

This repository uses `prek` with local hooks for:

- formatting via `prettier`
- linting via `oxlint`
- type-checking via `tsc`
