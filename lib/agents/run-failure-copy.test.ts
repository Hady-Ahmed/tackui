import { describe, it, expect } from "vitest";
import {
  AGENT_ATTACHMENT_TOO_LARGE_MESSAGE,
  AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE,
  AGENT_ENDPOINT_UNREACHABLE_MESSAGE,
  GENERIC_RUN_FAILURE_MESSAGE,
  MODEL_API_KEY_REJECTED,
  authorActionableRunFailureMessage,
  classifyRunFailure,
} from "./run-failure-copy";

describe("authorActionableRunFailureMessage", () => {
  it("returns the endpoint-unreachable constant for an Error carrying it", () => {
    expect(
      authorActionableRunFailureMessage(
        new Error(AGENT_ENDPOINT_UNREACHABLE_MESSAGE),
      ),
    ).toBe(AGENT_ENDPOINT_UNREACHABLE_MESSAGE);
  });

  it("returns the credential-undecryptable constant for an Error carrying it", () => {
    expect(
      authorActionableRunFailureMessage(
        new Error(AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE),
      ),
    ).toBe(AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE);
  });

  it("returns undefined for any other or non-Error input", () => {
    expect(
      authorActionableRunFailureMessage(new Error("fetch failed")),
    ).toBeUndefined();
    expect(authorActionableRunFailureMessage("fetch failed")).toBeUndefined();
    expect(authorActionableRunFailureMessage(undefined)).toBeUndefined();
  });
});

describe("classifyRunFailure", () => {
  it("keeps the agent size rejection message", () => {
    expect(classifyRunFailure({ errorMessage: AGENT_ATTACHMENT_TOO_LARGE_MESSAGE }))
      .toEqual({ message: AGENT_ATTACHMENT_TOO_LARGE_MESSAGE });
  });
  it("returns the endpoint-unreachable copy as-is (exact constant match)", () => {
    expect(
      classifyRunFailure({ errorMessage: AGENT_ENDPOINT_UNREACHABLE_MESSAGE }),
    ).toEqual({ message: AGENT_ENDPOINT_UNREACHABLE_MESSAGE });
  });

  it("returns the credential-undecryptable copy as-is (exact constant match)", () => {
    expect(
      classifyRunFailure({
        errorMessage: AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE,
      }),
    ).toEqual({ message: AGENT_CREDENTIAL_UNDECRYPTABLE_MESSAGE });
  });

  it("the server-minted copy wins even when the failure also carries an HTTP status", () => {
    // The constants branch runs first: our minted copy is authoritative
    // regardless of what status (if any) rode alongside it.
    expect(
      classifyRunFailure({
        status: 500,
        serverMsg: "Internal error",
        errorMessage: AGENT_ENDPOINT_UNREACHABLE_MESSAGE,
      }),
    ).toEqual({ message: AGENT_ENDPOINT_UNREACHABLE_MESSAGE });
  });

  it("arbitrary non-constant error messages never pass through (no text sniffing)", () => {
    // A lookalike string or any other raw message must NOT surface —
    // only exact matches against our own minted constants do.
    expect(
      classifyRunFailure({
        errorMessage: `${AGENT_ENDPOINT_UNREACHABLE_MESSAGE} hostname could not be resolved`,
      }),
    ).toEqual({ message: GENERIC_RUN_FAILURE_MESSAGE });
  });

  it("429 with a server message uses the server message", () => {
    expect(
      classifyRunFailure({ status: 429, serverMsg: "Slow down a little." }),
    ).toEqual({ message: "Slow down a little.", code: undefined });
  });

  it("402 with a server message and code forwards both (the upgrade-affordance path)", () => {
    expect(
      classifyRunFailure({
        status: 402,
        serverMsg: "You've used all your runs.",
        code: "AGENT_QUOTA_EXCEEDED",
      }),
    ).toEqual({
      message: "You've used all your runs.",
      code: "AGENT_QUOTA_EXCEEDED",
    });
  });

  it("402 without a payload falls back to the 402 copy", () => {
    expect(classifyRunFailure({ status: 402 })).toEqual({
      message: "This agent can't run right now.",
      code: undefined,
    });
  });

  it("402 with a code but no server message forwards the code with the fallback copy", () => {
    expect(
      classifyRunFailure({ status: 402, code: "AGENT_QUOTA_EXCEEDED" }),
    ).toEqual({
      message: "This agent can't run right now.",
      code: "AGENT_QUOTA_EXCEEDED",
    });
  });

  it("410 without a payload falls back to the removed-agent copy", () => {
    expect(classifyRunFailure({ status: 410 })).toEqual({
      message: "This agent is no longer available.",
      code: undefined,
    });
  });

  it("429 without a payload falls back to the rate-limit copy", () => {
    expect(classifyRunFailure({ status: 429 })).toEqual({
      message: "Too many requests. Try again shortly.",
      code: undefined,
    });
  });

  it("only 402 forwards a code — 429/410 never do", () => {
    expect(
      classifyRunFailure({ status: 429, serverMsg: "s", code: "ANY" }).code,
    ).toBeUndefined();
    expect(
      classifyRunFailure({ status: 410, serverMsg: "s", code: "ANY" }).code,
    ).toBeUndefined();
  });

  it("unknown failures get the generic transient copy", () => {
    expect(
      classifyRunFailure({ errorMessage: "fetch failed" }),
    ).toEqual({ message: GENERIC_RUN_FAILURE_MESSAGE });
    expect(classifyRunFailure({})).toEqual({
      message: GENERIC_RUN_FAILURE_MESSAGE,
    });
  });

  it("identifies the saved key by vendor and ignores upstream exception text", () => {
    expect(classifyRunFailure({
      code: MODEL_API_KEY_REJECTED,
      modelDepKey: "anthropic_api_key",
      errorMessage: "private provider error",
    })).toEqual({
      code: MODEL_API_KEY_REJECTED,
      message: "Anthropic rejected your saved API key. Check or replace it, then retry your message.",
    });
  });

  it("accepts the older AgentOS OpenAI code during a rolling update", () => {
    expect(classifyRunFailure({ code: "OPENAI_KEY_REJECTED", modelDepKey: "openai_api_key" }))
      .toMatchObject({ code: MODEL_API_KEY_REJECTED, message: expect.stringContaining("OpenAI rejected") });
  });

  it("the generic copy asks the user to check the outcome before another attempt", () => {
    expect(GENERIC_RUN_FAILURE_MESSAGE).toBe(
      "The agent didn’t finish responding. Check the conversation before retrying an action.",
    );
  });
});
