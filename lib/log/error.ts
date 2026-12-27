import { isExpectedFailure } from "@/lib/observability/sentry";

let reportError: ((error: unknown, operation: string) => void) | undefined;
const reported = new WeakSet<object>();

export function setErrorReporter(reporter: typeof reportError): void {
  reportError = reporter;
}

/**
 * The shared bound for any text that reaches a server log line from
 * outside tackui's own copy — one shared cap (300 chars), head kept.
 * Per text piece, not per line: a composite field assembled from bounded
 * pieces (the #520 `causeChain` — CAUSE_DEPTH joined levels) scales with
 * its piece count; every piece is sliced and the piece count is capped,
 * so the line stays bounded by construction.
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
 * How many cause levels the helpers walk past the thrown value itself —
 * the cap that keeps a wrapped-chain log line bounded (#520). Real chains
 * run a level or two (wrap → driver → pg), so five is generous headroom;
 * a deeper walk is marked truncated in the log line rather than dropped
 * silently.
 */
export const CAUSE_DEPTH = 5;

/**
 * The thrown value's bounded log field, shared by both helpers: the
 * Error's message (stringified when it isn't an Error), head kept to
 * TEXT_LIMIT. Both reads are user code the value controls (#542) — a
 * throwing `message` getter on an Error, a `String()` that raises on a
 * null-prototype object or a throwing `toString`/`Symbol.toPrimitive` —
 * so the render is guarded as one step: a value that refuses to render
 * degrades the field to `[unrenderable error]`, the top-level analog of
 * the walk's `[unrenderable cause]`. A hostile value costs its own
 * field, not the rest of the log line.
 */
function boundedErrorField(err: unknown): string {
  try {
    const raw = err instanceof Error ? err.message : String(err);
    return raw.slice(0, TEXT_LIMIT);
  } catch {
    return "[unrenderable error]";
  }
}

/**
 * One cause-chain level's bounded log text (#520): `Name: message` for an
 * Error — the name is the detail at these levels (driver class, upstream
 * client) that the bare message alone wouldn't identify — String() of
 * anything else `cause` accepts, head kept to TEXT_LIMIT.
 */
function boundedCauseLevel(value: unknown): string {
  const raw =
    value instanceof Error ? `${value.name}: ${value.message}` : String(value);
  return raw.slice(0, TEXT_LIMIT);
}

/**
 * The next link down from a thrown value: an Error's `cause`, or a plain
 * object's `cause` property (a thrown `{ cause }` wrapper). A nullish
 * link — or no link — ends the walk: `cause` accepts any value, so
 * non-Error links ride through as-is and render via String().
 */
function nextCause(value: unknown): unknown {
  if (value instanceof Error) return value.cause;
  if (typeof value === "object" && value !== null) {
    return (value as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * The additive cause-chain fields for a thrown value, shared by both
 * helpers (#520): a bounded (CAUSE_DEPTH levels), cycle-safe walk renders
 * each level's bounded text " <- "-joined into `causeChain`, plus the
 * deepest level's head-kept stack in `causeStack` when that level is an
 * Error with one. An empty object when there's no chain — a nullish or
 * missing `cause` carries no information to log — so cause-less seams log
 * exactly the pre-chain shape. The walk stops at a value it has already
 * seen (marked `[cause cycle]` in the line): chains are built by
 * wrapping, but a bug can loop one, and a log seam must never hang or
 * throw for it — for a hostile value (#524) either. A level that refuses
 * to render (a null-prototype object, a throwing `toString` /
 * `Symbol.toPrimitive`) degrades to `[unrenderable cause]` while the walk
 * still advances past it; a `cause` link that throws when read cannot be
 * advanced past, so it ends the chain marked `[cause unreadable]`; a
 * stack the deepest level refuses to yield is dropped. Each
 * user-code-reading step is guarded on its own — render, link read,
 * stack read — so a hostile level costs its own text, not the levels
 * that did render.
 */
function causeChainFields(err: unknown): Record<string, unknown> {
  const visited = new Set<unknown>([err]);
  const parts: string[] = [];
  let deepest: unknown;
  let marker: string | undefined;

  let current: unknown;
  try {
    current = nextCause(err);
  } catch {
    return { causeChain: "[cause unreadable]" };
  }

  while (current !== undefined && current !== null) {
    if (visited.has(current)) {
      marker = "[cause cycle]";
      break;
    }
    if (parts.length === CAUSE_DEPTH) {
      marker = `[chain truncated at depth ${CAUSE_DEPTH}]`;
      break;
    }
    visited.add(current);
    try {
      parts.push(boundedCauseLevel(current));
      deepest = current;
    } catch {
      // The level still counts toward CAUSE_DEPTH and the walk still
      // advances below; causeStack keeps riding the deepest level that
      // actually rendered.
      parts.push("[unrenderable cause]");
    }
    try {
      current = nextCause(current);
    } catch {
      marker = "[cause unreadable]";
      break;
    }
  }

  if (parts.length === 0 && marker === undefined) return {};

  const fields: Record<string, unknown> = {
    causeChain: (marker ? [...parts, marker] : parts).join(" <- "),
  };
  try {
    if (deepest instanceof Error && deepest.stack) {
      fields.causeStack = deepest.stack.slice(0, TEXT_LIMIT);
    }
  } catch {
    // causeStack is additive: a stack the level refuses to yield is
    // dropped, not fatal — causeChain already records where the walk got.
  }
  return fields;
}

/**
 * Log a caught error at an error-severity seam: `console.error(prefix,
 * context)` with the error field standardized to the thrown value's
 * message (stringified when it isn't an Error), bounded to TEXT_LIMIT.
 *
 * When the thrown value carries a `cause` chain, the walk (#520) adds
 * `causeChain` and `causeStack` (see causeChainFields) between the
 * context fields and `error`; with no chain the object is exactly the
 * pre-chain shape, so consumers see additive fields only.
 *
 * A thrown value that refuses to render — a throwing `message` getter,
 * a `String()` that raises (#542) — degrades the `error` field to
 * `[unrenderable error]`; the prefix, context, and any cause walk
 * still log.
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
  if (reportError && !isExpectedFailure(err)) {
    if (!err || typeof err !== "object") {
      reportError(new Error("A non-error value was thrown"), prefix);
    } else if (!reported.has(err)) {
      reported.add(err);
      reportError(err, prefix);
    }
  }
  console.error(
    prefix,
    { ...context, ...causeChainFields(err), error: boundedErrorField(err) },
  );
}

/**
 * The warn-severity companion: the identical contract at `console.warn` —
 * same bounding, same shape including the cause-chain fields (#520) — for
 * seams that must not escalate severity (fail-soft guards and
 * degradations the operator should see in their logs without an
 * error-rate alert).
 */
export function logWarn(
  prefix: string,
  err: unknown,
  context: Record<string, unknown> = {},
): void {
  console.warn(
    prefix,
    { ...context, ...causeChainFields(err), error: boundedErrorField(err) },
  );
}
