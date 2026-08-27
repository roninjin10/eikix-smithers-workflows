/**
 * Prompt loading, replacing the legacy MDX component imports.
 *
 * `<ObservePrompt run={run} repo={repo} />` was a React component rendered
 * inside a `<Task>`. A flows step has no renderer: its prompt is a string built
 * from the step payload, so the same text lives in plain Markdown with
 * `{{VAR}}` placeholders.
 *
 * The legacy templates ended with `REQUIRED OUTPUT: {props.schema}`. Flows
 * renders a step's `output` schema into the run's system teaching as JSON
 * Schema and decodes the answer against it, so that trailer is gone from every
 * template.
 */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const read = (name: string) => readFileSync(join(here, "..", ".smithers", "prompts", name), "utf8")

export const promptFiles = {
  ciObserve: read("ci-observe.md"),
  ciFix: read("ci-fix.md"),
  ciRerun: read("ci-rerun.md"),
  implement: read("implement.md"),
  validate: read("validate.md"),
  reviewLean: read("review-lean.md"),
  prObserve: read("pr-observe.md"),
  prFix: read("pr-fix.md"),
} as const

export const fillPrompt = (template: string, values: Record<string, string>): string =>
  Object.entries(values).reduce(
    (text, [key, value]) => text.split(`{{${key}}}`).join(value),
    template,
  )
