// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as Sentry from "@sentry/nextjs";
import { TEXT_LIMIT } from "@/lib/log/error";
import ErrorBoundary from "./error";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

/**
 * The render-error boundary's log seam (#360): the thrown value routes
 * through the shared `logError` helper — the message lands as the
 * bounded `error` field (error last, the helper's standard shape) and
 * the stack, a field of the same thrown value, takes the inline
 * shared-cap slice — while the boundary's UX and its Sentry capture
 * stay untouched. `lib/log/error.ts` imports nothing, so pulling it
 * into the client bundle carries no server-only code.
 */

const longError = (): Error & { digest?: string } => {
  const err: Error & { digest?: string } = new Error(
    `${"a".repeat(600)} TAIL-SENTINEL`,
  );
  err.digest = "digest-1";
  err.stack = `${"s".repeat(600)} STACK-TAIL-SENTINEL`;
  return err;
};

const seamPrefix = "[app] render error";

describe("ErrorBoundary — the bounded log seam (#360)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("logs through logError: message and stack bounded to the shared cap, digest passed through, error last", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    render(<ErrorBoundary error={longError()} reset={() => {}} />);

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[0]).toBe(seamPrefix);
    const logged = errSpy.mock.calls[0]?.[1] as {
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

    render(<ErrorBoundary error={boom} reset={reset} />);

    const logged = errSpy.mock.calls.filter((call) => call[0] === seamPrefix)[0]
      ?.[1] as { stack: string; error: string };
    expect(logged.error).toBe("boom");
    expect(logged.stack).toBe(boom.stack?.slice(0, TEXT_LIMIT));
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledWith(boom);
  });
});

describe("ErrorBoundary — hostile thrown values (#557)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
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

    render(<ErrorBoundary error={hostileError("stack")} reset={() => {}} />);

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[0]).toBe(seamPrefix);
    const logged = errSpy.mock.calls[0]?.[1] as {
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

    render(<ErrorBoundary error={hostile} reset={() => {}} />);

    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = errSpy.mock.calls[0]?.[1] as {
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

  it("a throwing message getter degrades the dev-only render to the marker instead of breaking the fallback", () => {
    vi.stubEnv("NODE_ENV", "development");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const hostile: Error & { digest?: string } = new Error("placeholder");
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("message getter boom");
      },
      enumerable: true,
    });

    render(<ErrorBoundary error={hostile} reset={() => {}} />);

    // The fallback renders, with the dev debug aid showing the degraded
    // marker instead of crashing the render.
    expect(screen.getByText("Something went wrong")).toBeTruthy();
    expect(screen.getByText("[unrenderable message]")).toBeTruthy();
    // The log seam degrades too (the #542 guard inside logError): the
    // line carries the marker, not a throw.
    expect(errSpy.mock.calls[0]?.[0]).toBe(seamPrefix);
    const logged = errSpy.mock.calls[0]?.[1] as { error: string };
    expect(logged.error).toBe("[unrenderable error]");
  });
});
