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

describe("hostile cause values", () => {
  it("degrades a null-prototype cause to the marker and still walks past it", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // String() on a null-prototype object raises TypeError — the level
    // must degrade, not throw out of the seam, and the walk must still
    // reach the link below it.
    const nullProto = Object.assign(
      Object.create(null) as Record<string, unknown>,
      { cause: "root reason" },
    );

    logError("[agents] create failed", new Error("wrapped", { cause: nullProto }), {
      orgId: "org_1",
    });
    logWarn(
      "[credentials] knowledge signal failed",
      new Error("wrapped", { cause: nullProto }),
    );

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("[unrenderable cause] <- root reason");
    expect(logged.error).toBe("wrapped");
    expect(Object.keys(logged)).toEqual(["orgId", "causeChain", "error"]);
    const warned = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(warned.causeChain).toBe("[unrenderable cause] <- root reason");
    expect(warned.error).toBe("wrapped");
  });

  it("causeStack keeps riding the deepest level that RENDERED — the healthy Error below a degraded level", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Hostile middle level (degrades) whose own cause is a healthy Error
    // the walk still reaches: causeChain marks the middle, but causeStack
    // must come from `root` — the last level whose text actually rendered.
    const middle = Object.create(null) as Record<string, unknown>;
    middle.cause = new Error("root");

    logError("[agents] create failed", new Error("wrapped", { cause: middle }));

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("[unrenderable cause] <- Error: root");
    expect(logged.error).toBe("wrapped");
    expect(typeof logged.causeStack).toBe("string");
    expect(logged.causeStack).toContain("root");
  });

  it("degrades causes whose toString or Symbol.toPrimitive throws", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const toStringBoom: { toString(): string } = {
      toString(): string {
        throw new Error("toString boom");
      },
    };
    const toPrimitiveBoom = {
      [Symbol.toPrimitive](): string {
        throw new Error("toPrimitive boom");
      },
    };

    logError("[agents] create failed", new Error("wrapped", { cause: toStringBoom }));
    logError(
      "[agents] create failed",
      new Error("wrapped", { cause: toPrimitiveBoom }),
    );

    const [viaToString, viaToPrimitive] = errSpy.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(viaToString.causeChain).toBe("[unrenderable cause]");
    expect(viaToString.error).toBe("wrapped");
    expect(viaToPrimitive.causeChain).toBe("[unrenderable cause]");
    expect(viaToPrimitive.error).toBe("wrapped");
  });

  it("degrades a throwing cause accessor on the thrown value to the unreadable marker", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const hostile: Error = new Error("outer");
    Object.defineProperty(hostile, "cause", {
      get() {
        throw new Error("cause getter boom");
      },
      enumerable: true,
    });

    logError("[agents] create failed", hostile);
    logWarn("[credentials] knowledge signal failed", hostile);

    // A read that throws structurally can't advance, so the chain ends
    // marked instead of crashing the seam.
    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("[cause unreadable]");
    expect(logged.error).toBe("outer");
    const warned = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(warned.causeChain).toBe("[cause unreadable]");
    expect(warned.error).toBe("outer");
  });

  it("ends the chain marked when a mid-chain cause link throws on read", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapper = Object.defineProperty({}, "cause", {
      get() {
        throw new Error("mid-chain getter boom");
      },
      enumerable: true,
    });

    logError("[agents] create failed", new Error("wrapped", { cause: wrapper }));

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    // Levels rendered before the unreadable link survive; the marker
    // terminates the chain where the read threw.
    expect(logged.causeChain).toBe("[object Object] <- [cause unreadable]");
    expect(logged.error).toBe("wrapped");
  });

  it("counts degraded levels toward the depth cap and still terminates", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let link: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (let i = 0; i < 7; i++) {
      const parent: Record<string, unknown> = Object.create(null) as Record<
        string,
        unknown
      >;
      parent.cause = link;
      link = parent;
    }

    logError("[agents] create failed", new Error("outer", { cause: link }));

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    const degraded = Array.from(
      { length: CAUSE_DEPTH },
      () => "[unrenderable cause]",
    ).join(" <- ");
    expect(logged.causeChain).toBe(
      `${degraded} <- [chain truncated at depth ${CAUSE_DEPTH}]`,
    );
  });

  it("drops causeStack instead of throwing when the deepest level's stack read throws", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = new Error("root");
    Object.defineProperty(root, "stack", {
      get() {
        throw new Error("stack getter boom");
      },
    });

    logError("[agents] create failed", new Error("wrapped", { cause: root }));

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.causeChain).toBe("Error: root");
    expect(logged.causeStack).toBeUndefined();
    expect(logged.error).toBe("wrapped");
  });

  it("still detects a cycle through an unrenderable level", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const looping = Object.create(null) as Record<string, unknown>;
    looping.cause = looping;

    logError("[agents] create failed", new Error("wrapped", { cause: looping }));

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    // The degraded level is still visited — the cycle guard catches the
    // loop on the next iteration instead of re-rendering forever.
    expect(logged.causeChain).toBe("[unrenderable cause] <- [cause cycle]");
    expect(logged.error).toBe("wrapped");
  });
});

describe("hostile top-level error values", () => {
  it("degrades a null-prototype top-level value to the marker and keeps the rest of the line", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // String() on a null-prototype object raises TypeError — the same
    // crash class the walk guards (#524), one line away at the field
    // itself (#542): the field must degrade, not throw out of the seam.
    const nullProto = Object.create(null) as Record<string, unknown>;

    logError("[agents] create failed", nullProto, { orgId: "org_1" });
    logWarn("[credentials] knowledge signal failed", nullProto);

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.error).toBe("[unrenderable error]");
    expect(logged.orgId).toBe("org_1");
    // No cause to walk: only the field degrades — the line stays the
    // pre-chain shape.
    expect(Object.keys(logged)).toEqual(["orgId", "error"]);
    const warned = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(warned.error).toBe("[unrenderable error]");
    expect(Object.keys(warned)).toEqual(["error"]);
  });

  it("degrades a throwing message getter on the top-level Error and still renders the walk", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Reading `message` is user code too: a throwing getter costs the
    // field its text, not the seam — the cause walk below still renders
    // (#542).
    const hostile: Error = new Error("placeholder", { cause: "root reason" });
    Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("message getter boom");
      },
      enumerable: true,
    });

    logError("[agents] create failed", hostile, { orgId: "org_1" });
    logWarn("[credentials] knowledge signal failed", hostile);

    const logged = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(logged.error).toBe("[unrenderable error]");
    expect(logged.causeChain).toBe("root reason");
    expect(logged.orgId).toBe("org_1");
    expect(Object.keys(logged)).toEqual(["orgId", "causeChain", "error"]);
    const warned = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(warned.error).toBe("[unrenderable error]");
    expect(warned.causeChain).toBe("root reason");
  });

  it("degrades a top-level value whose primitive conversion throws (toString / Symbol.toPrimitive)", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The JSDoc enumerates this shape alongside the null-proto and
    // message-getter cases: user code runs inside String() too — a
    // throwing toString (or Symbol.toPrimitive) must degrade to the
    // marker, not escape the seam (#542).
    const hostileToString = {
      toString() {
        throw new Error("toString boom");
      },
    } as unknown;
    const hostileToPrimitive = {
      [Symbol.toPrimitive]() {
        throw new Error("toPrimitive boom");
      },
    } as unknown;

    logError("[agents] create failed", hostileToString, { orgId: "org_1" });
    logError("[agents] update failed", hostileToPrimitive);
    logWarn("[credentials] knowledge signal failed", hostileToString);

    const first = errSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(first.error).toBe("[unrenderable error]");
    expect(first.orgId).toBe("org_1");
    const second = errSpy.mock.calls[1]?.[1] as Record<string, unknown>;
    expect(second.error).toBe("[unrenderable error]");
    const warned = warnSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(warned.error).toBe("[unrenderable error]");
  });
});
