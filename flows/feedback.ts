/**
 * The loop's decision logic, kept pure.
 *
 * The legacy render body recomputed `approved` and `feedback` from
 * `ctx.outputMaybe(...)` on every tick. A trampoline round carries its state
 * forward instead, so the same arithmetic lives here and is testable without an
 * engine or a model.
 */
import type { ReviewResult, ValidateResult } from "./schemas.ts"

export type Validation = typeof ValidateResult.Type
export type Review = typeof ReviewResult.Type

/** The legacy `approved`: validation green and every reviewer clean. */
export const isApproved = (
  validation: Validation | undefined,
  reviews: ReadonlyArray<Review>,
  reviewerCount: number,
): boolean =>
  Boolean(
    validation?.allPassed &&
      reviews.length === reviewerCount &&
      reviews.every((review) => review.approved && review.issues.length === 0),
  )

/** The legacy `renderFeedback`, unchanged. */
export const renderFeedback = (
  validation: Validation | undefined,
  reviews: ReadonlyArray<Review>,
): string | null => {
  const parts: Array<string> = []
  if (validation && !validation.allPassed && validation.failingSummary) {
    parts.push(`VALIDATION FAILED\n${validation.failingSummary}`)
  }
  for (const review of reviews) {
    if (review.approved) continue
    parts.push(`${review.reviewer}: ${review.feedback}`)
    for (const issue of review.issues) {
      parts.push(
        `- [${issue.severity}] ${issue.title}: ${issue.description}${issue.file ? ` (${issue.file})` : ""}`,
      )
    }
  }
  return parts.length > 0 ? parts.join("\n") : null
}

/** The legacy `ImplementReviewFixLoop` request composition. */
export const request = (prompt: string, feedback: string | null): string =>
  feedback === null
    ? prompt
    : `${prompt}\n\n---\nADDRESS THESE FINDINGS BEFORE ANYTHING ELSE:\n${feedback}`

/** The legacy `backoffForIteration`, as milliseconds. */
export const backoffMillis = (iteration: number): number | null => {
  if (iteration <= 0) return null
  if (iteration === 1) return 30_000
  if (iteration === 2) return 120_000
  if (iteration <= 4) return 600_000
  return 1_800_000
}
