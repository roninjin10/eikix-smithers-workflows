/**
 * Seats replace the legacy `agents.ts` table of constructed agents.
 *
 * The legacy module built `new ClaudeCodeAgent({ model })` and
 * `new CodexAgent({ model, skipGitRepoCheck })` at import time and grouped the
 * instances into `cheapFast` / `smart` / `smartTool`. A flows step declares a
 * seat *id* and the host's `SeatResolver` turns it into a live model, so the
 * pack constructs nothing and carries no credential.
 *
 * A legacy `<Task agent={[a, b]}>` meant "any of these" — the engine picked one.
 * A flows step names one seat, so the pools survive only where the workflow
 * genuinely fanned out across them: `ReviewLean` ran one reviewer per member of
 * `agents.smart`, and that is still what `reviewSeats` means.
 */
export const seats = {
  claudeOpus: "anthropic:claude-opus-4-6",
  claudeSonnet: "anthropic:claude-sonnet-4-6",
  codex: "openai:gpt-5.4",
} as const

/** The legacy `agents.cheapFast`. */
export const cheapFast = seats.claudeSonnet
/** The legacy `agents.smartTool` — its first member is the one a single step gets. */
export const smartTool = seats.claudeOpus
/** The legacy `agents.smart`, fanned out one reviewer per seat. */
export const reviewSeats = [seats.codex, seats.claudeOpus] as const
