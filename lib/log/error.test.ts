import { afterEach, describe, expect, it, vi } from "vitest";
import { logError, logWarn, TEXT_LIMIT } from "./error";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("logError", () => {
  it("logs the prefix and context fields with the message bounded to the shared cap, head kept", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const boom = new Error(`${"a".repeat(600)} TAIL-SENTINEL`);

    logError("[agents] create failed", boom, { orgId: "org_1" });

    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(errSpy.mock.calls[0]?.[0]).toBe("[agents] create failed");
    const logged = errSpy.mock.calls[0]?.[1] as {
      orgId: string;
      error: string;
    };
    // Context fields pass through untouched.
    expect(logged.orgId).toBe("org_1");
    expect(logged.error.length).toBe(TEXT_LIMIT);
    expect(logged.error).toBe("a".repeat(TEXT_LIMIT));
    expect(logged.error).not.toContain("TAIL-SENTINEL");
  });

  it("keeps a short message untruncated", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("[agents] create failed", new Error("short"));

    const logged = errSpy.mock.calls[0]?.[1] as { error: string };
    expect(logged.error).toBe("short");
  });

  it("stringifies a non-Error value and bounds it the same way", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("[agents] create failed", "x".repeat(TEXT_LIMIT + 100));

    const logged = errSpy.mock.calls[0]?.[1] as { error: string };
    expect(logged.error.length).toBe(TEXT_LIMIT);
    expect(logged.error).toBe("x".repeat(TEXT_LIMIT));
  });

  it("stringifies a non-Error non-string value and bounds it the same way", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("[agents] create failed", { blowup: "x".repeat(600) });

    const logged = errSpy.mock.calls[0]?.[1] as { error: string };
    expect(logged.error).toBe("[object Object]");
  });

  it("standardizes the shape: error last, empty context → error only", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("[builder] local create failed", new Error("boom"), {
      orgId: "org_1",
      remoteAgentId: "ra_1",
    });
    logError("[builder] local create failed", new Error("boom"));

    const [withCtx, noCtx] = errSpy.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(Object.keys(withCtx)).toEqual([
      "orgId",
      "remoteAgentId",
      "error",
    ]);
    expect(Object.keys(noCtx)).toEqual(["error"]);
    expect(withCtx.error).toBe("boom");
    expect(noCtx.error).toBe("boom");
  });
});

describe("logWarn", () => {
  it("logs at warn severity with the message bounded to the shared cap, head kept", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const boom = new Error(`${"a".repeat(600)} TAIL-SENTINEL`);

    logWarn("[credentials] knowledge signal failed", boom, {
      provider: "openai",
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    // Severity is the point: a warn seam must not trip console.error.
    expect(errSpy).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls[0]?.[0]).toBe(
      "[credentials] knowledge signal failed",
    );
    const logged = warnSpy.mock.calls[0]?.[1] as {
      provider: string;
      error: string;
    };
    expect(logged.provider).toBe("openai");
    expect(logged.error.length).toBe(TEXT_LIMIT);
    expect(logged.error).toBe("a".repeat(TEXT_LIMIT));
    expect(logged.error).not.toContain("TAIL-SENTINEL");
  });

  it("stringifies a non-Error value and keeps a short message whole", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    logWarn(
      "[credentials] knowledge signal failed",
      "y".repeat(TEXT_LIMIT + 50),
    );
    logWarn(
      "[test-postgres] Real Postgres unavailable — skipping the real-Postgres tests",
      new Error("docker down"),
    );

    const [bounded, short] = warnSpy.mock.calls.map(
      (call) => call[1] as { error: string },
    );
    expect(bounded.error.length).toBe(TEXT_LIMIT);
    expect(bounded.error).toBe("y".repeat(TEXT_LIMIT));
    expect(short.error).toBe("docker down");
  });

  it("standardizes the shape: error last, empty context → error only", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    logWarn(
      "[agent-store] unparseable requirements blob",
      new Error("bad blob"),
      { orgId: "org_1" },
    );
    logWarn("[agent-store] unparseable requirements blob", new Error("bad blob"));

    const [withCtx, noCtx] = warnSpy.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(Object.keys(withCtx)).toEqual(["orgId", "error"]);
    expect(Object.keys(noCtx)).toEqual(["error"]);
    expect(withCtx.error).toBe("bad blob");
    expect(noCtx.error).toBe("bad blob");
  });
});
