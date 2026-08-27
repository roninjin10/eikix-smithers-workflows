/**
 * The step schemas, as `effect/Schema` mirrors of the legacy zod ones.
 *
 * The zod schemas leaned on `.default(...)` because a model's JSON could arrive
 * short. Flows decodes a step's answer against its declared `output` schema and
 * issues one correction re-prompt before failing, so the schema states the
 * contract instead of absorbing an incomplete answer.
 */
import { Schema } from "effect"

export const ImplementResult = Schema.Struct({
  summary: Schema.String,
  filesChanged: Schema.Array(Schema.String),
  allTestsPassing: Schema.Boolean,
})

export const ValidateResult = Schema.Struct({
  summary: Schema.String,
  allPassed: Schema.Boolean,
  failingSummary: Schema.NullOr(Schema.String),
})

export const ReviewIssue = Schema.Struct({
  severity: Schema.Literals(["critical", "major", "minor", "nit"]),
  title: Schema.String,
  file: Schema.NullOr(Schema.String),
  description: Schema.String,
})

export const ReviewResult = Schema.Struct({
  reviewer: Schema.String,
  approved: Schema.Boolean,
  feedback: Schema.String,
  issues: Schema.Array(ReviewIssue),
})

export const ImplementSummary = Schema.Struct({
  approved: Schema.Boolean,
  iterations: Schema.Number,
  summary: Schema.String,
})

export const CiInspection = Schema.Struct({
  status: Schema.Literals(["queued", "in_progress", "completed", "unknown"]),
  conclusion: Schema.NullOr(Schema.String),
  classification: Schema.Literals([
    "green",
    "running",
    "infra",
    "deterministic",
    "blocked",
    "unknown",
  ]),
  failedJobs: Schema.Array(Schema.String),
  summary: Schema.String,
})

export const FixResult = Schema.Struct({
  changedFiles: Schema.Array(Schema.String),
  summary: Schema.String,
})

export const RerunResult = Schema.Struct({
  rerunTriggered: Schema.Boolean,
  summary: Schema.String,
})

export const CiReport = Schema.Struct({
  action: Schema.Literals(["none", "rerun", "fix-and-rerun", "blocked"]),
  summary: Schema.String,
})

export const CiWatchReport = Schema.Struct({
  outcome: Schema.Literals(["green", "blocked", "unknown"]),
  iterations: Schema.Number,
  summary: Schema.String,
})

export const PrInspection = Schema.Struct({
  state: Schema.Literals(["open", "merged", "closed", "unknown"]),
  action: Schema.Literals(["clean", "needs-fix", "needs-human", "waiting"]),
  checksSummary: Schema.String,
  reviewSummary: Schema.String,
  summary: Schema.String,
})

export const PrReport = Schema.Struct({
  action: Schema.Literals(["none", "fix", "blocked"]),
  summary: Schema.String,
})
