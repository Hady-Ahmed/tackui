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
 * Log a caught error at a route seam: `console.error(prefix, context)`
 * with the error field standardized to the thrown value's message
 * (stringified when it isn't an Error), bounded to TEXT_LIMIT.
 *
 * The prefix and any context fields stay the call site's choice — this
 * helper standardizes the error field's bounding and the object shape
 * (`error` last) only, never the log copy.
 */
export function logError(
  prefix: string,
  err: unknown,
  context: Record<string, unknown> = {},
): void {
  const raw = err instanceof Error ? err.message : String(err);
  console.error(prefix, { ...context, error: raw.slice(0, TEXT_LIMIT) });
}
