import { describe, expect, it } from "vitest";
import { MAX_JSON_BODY_BYTES, readJson } from "./http";

function jsonRequest(body: string): Request {
  return new Request("http://localhost/api/missions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

describe("readJson", () => {
  it("parses a valid JSON body", async () => {
    const result = await readJson(jsonRequest('{"goal":"five drafts"}'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body).toEqual({ goal: "five drafts" });
  });

  it("allows an empty body only when opted in", async () => {
    const empty = new Request("http://localhost/api/missions", {
      method: "POST",
    });
    const rejected = await readJson(empty);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.response.status).toBe(400);

    const allowed = await readJson(
      new Request("http://localhost/api/missions", { method: "POST" }),
      { allowEmpty: true },
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.body).toEqual({});
  });

  it("rejects invalid JSON with 400", async () => {
    const result = await readJson(jsonRequest("{not json"));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(400);
  });

  it("rejects a body over the byte cap with 413", async () => {
    const result = await readJson(
      jsonRequest(JSON.stringify({ goal: "x".repeat(MAX_JSON_BODY_BYTES) })),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.response.status).toBe(413);
  });
});
