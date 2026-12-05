"use client";

import { useEffect } from "react";
import * as Sentry from "@sentry/nextjs";
import { logError, TEXT_LIMIT } from "@/lib/log/error";

/**
 * A guarded read of a field off the thrown value (#542's degrade idiom
 * at the boundary, #557): the log context is built inside the boundary's
 * effect and the dev-only debug aid reads `message` at render time, so a
 * hostile accessor — a throwing `stack`/`digest`/`message` getter —
 * would otherwise throw out of the effect or the render and break the
 * fallback UI itself. A hostile field degrades to its marker; a healthy
 * value passes through untouched.
 */
function safeRead<T>(read: () => T, marker: string): T | string {
  try {
    return read();
  } catch {
    return marker;
  }
}

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
    logError("[app] render error", error, {
      digest: safeRead(() => error.digest, "[unrenderable digest]"),
      // The stack is a field of the same thrown value, not the helper's
      // message field — bound it inline to the shared cap (#360).
      stack: safeRead(
        () => error.stack?.slice(0, TEXT_LIMIT),
        "[unrenderable stack]",
      ),
    });
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-50 px-4 dark:bg-black">
      <div className="w-full max-w-sm space-y-4 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-red-100 text-red-600 dark:bg-red-950 dark:text-red-400">
          <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 16 16"
            fill="currentColor"
            className="h-6 w-6"
            aria-hidden="true"
          >
            <path
              fillRule="evenodd"
              d="M8 15A7 7 0 1 0 8 1a7 7 0 0 0 0 14Zm0-5a1 1 0 1 1 0-2 1 1 0 0 1 0 2Zm.75-6.25a.75.75 0 0 0-1.5 0v3.5a.75.75 0 0 0 1.5 0v-3.5Z"
              clipRule="evenodd"
            />
          </svg>
        </div>
        <h1 className="text-xl font-semibold text-zinc-900 dark:text-zinc-50">
          Something went wrong
        </h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          An unexpected error occurred while rendering this page. Try reloading —
          your conversations are saved.
        </p>
        {process.env.NODE_ENV === "development" && (
          <pre className="max-h-40 overflow-auto rounded-lg border border-red-200 bg-red-50 p-3 text-left text-xs text-red-700 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
            {safeRead(() => error.message, "[unrenderable message]")}
          </pre>
        )}
        <button
          onClick={reset}
          className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700"
        >
          Reload
        </button>
      </div>
    </div>
  );
}
