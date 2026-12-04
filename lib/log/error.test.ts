import { afterEach, describe, expect, it, vi } from "vitest";
import { CAUSE_DEPTH, logError, logWarn, TEXT_LIMIT } from "./error";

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

describe("cause chains", () => {
  it("walks a 3-level chain: every level's name/message, the deepest level's stack, error last", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = new Error('relation "agents" does not exist');
    const mid = new Error("query failed", { cause: root });
    const outer = new Error("install failed", { cause: mid });

    logError("[agents] create failed", outer, { orgId: "org_1" });

    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    // The outer message stays the `error` field, unchanged.
    expect(logged.error).toBe("install failed");
    expect(logged.causeChain).toBe(
      'Error: query failed <- Error: relation "agents" does not exist',
    );
    expect(logged.causeStack).toBe(root.stack?.slice(0, TEXT_LIMIT));
    // Additive fields land between the context fields and `error`.
    expect(Object.keys(logged)).toEqual([
      "orgId",
      "causeChain",
      "causeStack",
      "error",
    ]);
  });

  it("caps the walk at CAUSE_DEPTH cause levels and marks the truncation", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let chain: Error = new Error("cause-8");
    for (let i = 7; i >= 1; i--) {
      chain = new Error(`cause-${i}`, { cause: chain });
    }

    logError("[agents] create failed", new Error("outer", { cause: chain }));

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe(
      `Error: cause-1 <- Error: cause-2 <- Error: cause-3 <- Error: cause-4 <- Error: cause-5 <- [chain truncated at depth ${CAUSE_DEPTH}]`,
    );
    expect(logged.causeChain).not.toContain("cause-6");
    expect(logged.causeChain).not.toContain("cause-8");
    // The stack reported is the deepest level rendered (cause-5), not the
    // root the walk never reached.
    const stack = logged.causeStack as string;
    expect(stack.startsWith("Error: cause-5")).toBe(true);
    expect(stack.length).toBeLessThanOrEqual(TEXT_LIMIT);
  });

  it("stops on a cause cycle without hanging or throwing, marking it", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = new Error("root");
    const mid = new Error("mid", { cause: root });
    root.cause = mid;
    const outer = new Error("outer", { cause: mid });

    logError("[agents] create failed", outer);

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("Error: mid <- Error: root <- [cause cycle]");
    expect(logged.error).toBe("outer");
  });

  it("marks a self-referencing cause and still logs the outer error", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err = new Error("ouroboros");
    err.cause = err;

    logError("[agents] create failed", err);

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("[cause cycle]");
    expect(logged.error).toBe("ouroboros");
    expect(logged.causeStack).toBeUndefined();
  });

  it("renders non-Error cause levels via String() without throwing", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError(
      "[agents] create failed",
      new Error("wrapped", { cause: "pg 08006 connection_failure" }),
    );
    logError(
      "[agents] create failed",
      new Error("upsert failed", {
        cause: { code: "23505", cause: "constraint users_email_unique" },
      }),
    );

    const [stringCause, objectCause] = errSpy.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(stringCause.causeChain).toBe("pg 08006 connection_failure");
    expect(stringCause.causeStack).toBeUndefined();
    // A plain-object level stringifies (same honesty as the error field);
    // the walk continues into its own `cause`.
    expect(objectCause.causeChain).toBe(
      "[object Object] <- constraint users_email_unique",
    );
  });

  it("bounds every chain piece and the deepest stack to TEXT_LIMIT, head kept", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = new Error(`${"r".repeat(600)} TAIL-SENTINEL`);
    root.stack = `${"s".repeat(600)} STACK-TAIL`;
    const outer = new Error("wrapped", { cause: root });

    logError("[agents] create failed", outer);

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    // "Error: " prefix plus the message, sliced to the shared cap.
    expect(logged.causeChain).toBe(`Error: ${"r".repeat(TEXT_LIMIT - 7)}`);
    expect(logged.causeChain).not.toContain("TAIL-SENTINEL");
    expect(logged.causeStack).toBe("s".repeat(TEXT_LIMIT));
    expect(logged.causeStack).not.toContain("STACK-TAIL");
  });

  it("logs a cause-less thrown value with exactly the pre-chain shape", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logError("[agents] create failed", new Error("plain"), { orgId: "org_1" });
    logError(
      "[agents] create failed",
      new Error("explicit undefined cause", { cause: undefined }),
    );
    logError("[agents] create failed", new Error("null cause", { cause: null }));
    logError("[agents] create failed", "bare string");

    expect(
      errSpy.mock.calls.map((call) => Object.keys(call[1] as object)),
    ).toEqual([["orgId", "error"], ["error"], ["error"], ["error"]]);
    expect(
      errSpy.mock.calls.map((call) => (call[1] as Record<string, unknown>).error),
    ).toEqual(["plain", "explicit undefined cause", "null cause", "bare string"]);
  });

  it("logWarn emits the same additive chain fields", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    logWarn(
      "[credentials] knowledge signal failed",
      new Error("embed failed", { cause: "provider 429" }),
      { provider: "openai" },
    );

    // Severity is still the point: the chain rides the warn seam.
    expect(errSpy).not.toHaveBeenCalled();
    const logged = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("provider 429");
    expect(logged.error).toBe("embed failed");
    expect(Object.keys(logged)).toEqual(["provider", "causeChain", "error"]);
  });
});
