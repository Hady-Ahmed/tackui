// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as Sentry from "@sentry/nextjs";
import ErrorBoundary from "./error";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ErrorBoundary", () => {
  it("reports a client crash and offers recovery without rendering its details", () => {
    const error = new Error("synthetic credential and private content");
    const reset = vi.fn();
    render(<ErrorBoundary error={error} reset={reset} />);
    expect(screen.queryByText(error.message)).toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledExactlyOnceWith(error);
    fireEvent.click(screen.getByRole("button"));
    expect(reset).toHaveBeenCalledOnce();
  });

  it("does not report the server's serialized error a second time", () => {
    const error = Object.assign(new Error("synthetic server failure"), { digest: "1234" });
    render(<ErrorBoundary error={error} reset={vi.fn()} />);
    expect(screen.getByRole("heading")).toBeTruthy();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });
});
