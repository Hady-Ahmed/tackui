// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as Sentry from "@sentry/nextjs";
import { TEXT_LIMIT } from "@/lib/log/error";
import GlobalError from "./global-error";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

/**
 * The global-error boundary's log seam (#360): the thrown value routes
 * through the shared `logError` helper — the message lands as the
 * bounded `error` field (error last, the helper's standard shape) and
 * the stack, a field of the same thrown value, takes the inline
 * shared-cap slice — while the boundary's UX and its Sentry capture
 * stay untouched. The log assertions filter on the seam's prefix rather
 * than pinning the spy's total call count: rendering the `<html>`/
 * `<body>` document shell this boundary must render can add React's
 * own dev warnings to the same console channel.
 */

const longError = (): Error & { digest?: string } => {
  const err: Error & { digest?: string } = new Error(
    `${"a".repeat(600)} TAIL-SENTINEL`,
  );
  err.digest = "digest-1";
  err.stack = `${"s".repeat(600)} STACK-TAIL-SENTINEL`;
  return err;
};

const seamPrefix = "[app] global error";

describe("GlobalError — the bounded log seam (#360)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("logs through logError: message and stack bounded to the shared cap, digest passed through, error last", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(<GlobalError error={longError()} reset={() => {}} />);

    const calls = errSpy.mock.calls.filter((call) => call[0] === seamPrefix);
    expect(calls).toHaveLength(1);
    const logged = calls[0]?.[1] as {
      digest: string;
      stack: string;
      error: string;
    };
    // The helper's shape: the call site's context fields, then error last.
    expect(Object.keys(logged)).toEqual(["digest", "stack", "error"]);
    expect(logged.digest).toBe("digest-1");
    expect(logged.error.length).toBe(TEXT_LIMIT);
    expect(logged.error).toBe("a".repeat(TEXT_LIMIT));
    expect(logged.error).not.toContain("TAIL-SENTINEL");
    expect(logged.stack.length).toBe(TEXT_LIMIT);
    expect(logged.stack).toBe("s".repeat(TEXT_LIMIT));
    expect(logged.stack).not.toContain("STACK-TAIL-SENTINEL");
  });

  it("a short error passes through whole, and the UX + Sentry capture stay unchanged", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const reset = vi.fn();
    const boom: Error & { digest?: string } = new Error("boom");

    render(<GlobalError error={boom} reset={reset} />);

    const logged = errSpy.mock.calls.filter((call) => call[0] === seamPrefix)[0]?.[1] as {
      stack: string;
      error: string;
    };
    expect(logged.error).toBe("boom");
    expect(logged.stack).toBe(boom.stack?.slice(0, TEXT_LIMIT));
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(boom);
  });
});

describe("GlobalError — hostile thrown values (#557)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /**
   * A thrown value with one hostile accessor — a throwing getter on a
   * field the boundary reads (`error.stack`, `error.digest`, #557); the
   * other fields stay healthy so the test pins that only the hostile
   * field degrades.
   */
  const hostileError = (
    field: "stack" | "digest",
  ): Error & { digest?: string } => {
    const err: Error & { digest?: string } = new Error("boom");
    err.digest = "digest-1";
    Object.defineProperty(err, field, {
      get() {
        throw new Error(`${field} getter boom`);
      },
      enumerable: true,
    });
    return err;
  };

  it("a throwing stack getter degrades the stack field to the marker and the fallback still renders", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(<GlobalError error={hostileError("stack")} reset={() => {}} />);

    const calls = errSpy.mock.calls.filter((call) => call[0] === seamPrefix);
    expect(calls).toHaveLength(1);
    const logged = calls[0]?.[1] as {
      digest: string;
      stack: string;
      error: string;
    };
    // The healthy path's shape holds; only the hostile field degrades —
    // the digest rides and the error field still renders.
    expect(Object.keys(logged)).toEqual(["digest", "stack", "error"]);
    expect(logged.digest).toBe("digest-1");
    expect(logged.stack).toBe("[unrenderable stack]");
    expect(logged.error).toBe("boom");
    // The fallback renders and stays interactive — reaching these
    // assertions at all pins that the hostile getter didn't throw out of
    // the boundary's effect.
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  });

  it("a throwing digest getter degrades the digest field to the marker and the healthy stack still slices", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hostile = hostileError("digest");

    render(<GlobalError error={hostile} reset={() => {}} />);

    const calls = errSpy.mock.calls.filter((call) => call[0] === seamPrefix);
    expect(calls).toHaveLength(1);
    const logged = calls[0]?.[1] as {
      digest: string;
      stack: string;
      error: string;
    };
    expect(Object.keys(logged)).toEqual(["digest", "stack", "error"]);
    expect(logged.digest).toBe("[unrenderable digest]");
    expect(logged.stack).toBe(hostile.stack?.slice(0, TEXT_LIMIT));
    expect(logged.error).toBe("boom");
    expect(screen.getByText("Something went wrong")).toBeTruthy();
  });
});
