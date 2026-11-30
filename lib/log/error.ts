/**
 * The shared bound for any text that reaches a server log line from
 * outside tackui's own copy — one shared cap (300 chars), head kept.
 *
 * Route-level `console.error` seams under `app/api/` log thrown messages
 * verbatim; most carry either `AgentosError` pre-written copy or local pg
 * error text today, but structurally nothing bounded them — the same
 * "one future rich Error logs whole" hole #319 closed for
 * `agentosErrorResponse`'s catch-all (#339 applies the same bound to the
 * route seams). Owns the shared truncation idiom moved out of
 * lib/agents/builder.ts so unrelated routes don't depend on builder.ts.
 */
export const TEXT_LIMIT = 300;

/**
 * The thrown value's bounded log field, shared by both helpers: the
 * Error's message (stringified when it isn't an Error), head kept to
 * TEXT_LIMIT.
 */
function boundedErrorField(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.slice(0, TEXT_LIMIT);
}

/**
 * Log a caught error at an error-severity seam: `console.error(prefix,
 * context)` with the error field standardized to the thrown value's
 * message (stringified when it isn't an Error), bounded to TEXT_LIMIT.
 *
 * The prefix and any context fields stay the call site's choice — the
 * helpers standardize the error field's bounding and the object shape
 * (`error` last) only, never the log copy.
 */
export function logError(
  prefix: string,
  err: unknown,
  context: Record<string, unknown> = {},
): void {
  console.error(prefix, { ...context, error: boundedErrorField(err) });
}

/**
 * The warn-severity companion: the identical contract at `console.warn` —
 * same bounding, same `{...context, error}` shape — for seams that must
 * not escalate severity (fail-soft guards and degradations the operator
 * should see in their logs without an error-rate alert).
 */
export function logWarn(
  prefix: string,
  err: unknown,
  context: Record<string, unknown> = {},
): void {
  console.warn(prefix, { ...context, error: boundedErrorField(err) });
}
