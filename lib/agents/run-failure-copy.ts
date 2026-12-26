/**
 * User-facing copy for chat run failures, shared by the server (which
 * mints the messages) and the client (which classifies them).
 *
 * Why a shared module: the AG-UI wire has two failure paths, and the
 * only client-side signal for server-minted copy is the exact string.
 *
 * - A `RUN_ERROR` event minted by our runner crosses the wire as
 *   written: one of the actionable constants below becomes
 *   its `message` verbatim, and the event can carry a `code` (the
 *   mid-run abrupt-end finalizer sets `INCOMPLETE_STREAM`).
 * - A thrown/observable error is flattened by the CopilotKit runtime's
 *   `writeRunError` to `"Agent run failed"` with no code — only the
 *   thread-busy and thread-access-denied special cases keep a
 *   message/code — so a pre-run throw cannot carry server-minted copy.
 *
 * Both sides import the same constants: the server mints them, the
 * client exact-matches them — no arbitrary-text sniffing, and non-HTTP
 * errors still never leak internal details (URLs, stack fragments) to
 * the UI.
 *
 * Client-safe by construction: plain string constants and a pure
 * classifier, no server imports, no secrets.
 */

/**
 * A manual/template agent whose endpoint fails the SSRF guard at run
 * time (invalid URL, missing hostname, private-address block, or an
 * unresolvable hostname). Every one of those causes is an
 * endpoint-configuration problem no retry can fix, so the chat banner
 * points at the agent's author instead of telling the user to wait —
 * the issue's requested copy, verbatim (#490). Transient DNS blips are
 * accepted into this bucket.
 */
export const AGENT_ENDPOINT_UNREACHABLE_MESSAGE =
  "This agent's backend isn't responding. The author may need to fix it.";

/**
 * A manual/template agent whose stored JWT secret can't be decrypted.
 * Minted by the registry's fail-fast guard middleware; byte-identical
 * to the copy that always threw there — it just never reached the chat
 * banner before (the generic branch swallowed it).
 */
export const AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE =
  `This agent's stored credential can't be decrypted (the encryption key may have changed) — an admin needs to re-save the agent's JWT secret in the agents settings before it can run.`;

export const AGENT_ATTACHMENT_TOO_LARGE_MESSAGE =
  "This agent rejected the upload size. Try smaller files or send fewer at a time.";

/** The catch-all for every failure with no better signal. */
export const GENERIC_RUN_FAILURE_MESSAGE =
  "Agent failed to respond — try again shortly.";

/**
 * The author-actionable constant a failure carries, when its message is
 * one of ours — the one exact-match set shared by the client classifier
 * and the runner's mid-run RUN_ERROR forwarding. Anything else yields
 * `undefined`, so arbitrary thrown text never crosses the wire.
 */
export function authorActionableRunFailureMessage(
  error: unknown,
): string | undefined {
  const message =
    typeof error === "string"
      ? error
      : error instanceof Error
        ? error.message
        : undefined;
  return message === AGENT_ENDPOINT_UNREACHABLE_MESSAGE ||
    message === AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE
    ? message
    : undefined;
}

export type RunFailureInput = {
  /** HTTP status when the failure is HTTP-backed (429/402/410 gates). */
  status?: number;
  /** The server's own message from the response payload, when present. */
  serverMsg?: string;
  /** The server's error code from the response payload, when present. */
  code?: string;
  /** The raw error message carried by the failure (RUN_ERROR message). */
  errorMessage?: string;
};

export type RunFailureClassification = {
  message: string;
  /** Only set for 402 paywall gates — drives the Upgrade affordance. */
  code?: string;
};

/**
 * Pure classification of a chat run failure into banner copy. Order
 * matters: a server-minted author-actionable copy (exact-matched
 * against OUR constants) wins over everything; then the HTTP-backed
 * gates keep their server message (or per-status fallback); everything
 * else gets the generic transient copy.
 */
export function classifyRunFailure({
  status,
  serverMsg,
  code,
  errorMessage,
}: RunFailureInput): RunFailureClassification {
  if (errorMessage === AGENT_ATTACHMENT_TOO_LARGE_MESSAGE) {
    return { message: AGENT_ATTACHMENT_TOO_LARGE_MESSAGE };
  }
  const authorActionable = authorActionableRunFailureMessage(errorMessage);
  if (authorActionable) {
    return { message: authorActionable };
  }
  if (status === 429 || status === 402 || status === 410) {
    // Status-specific fallbacks — a bare 402 isn't "too many requests"
    // and a 410 isn't a rate limit. (The server's own message usually
    // wins; these cover a missing payload.)
    return {
      message:
        serverMsg ||
        (status === 410
          ? "This agent is no longer available."
          : status === 402
            ? "This agent can't run right now."
            : "Too many requests. Try again shortly."),
      code: status === 402 ? code : undefined,
    };
  }
  return { message: GENERIC_RUN_FAILURE_MESSAGE };
}
