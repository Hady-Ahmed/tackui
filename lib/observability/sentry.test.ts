import { afterEach, describe, expect, it, vi } from "vitest";
import { logError, setErrorReporter } from "@/lib/log/error";
import { privacyOptions } from "./sentry";

const privateData = "audit-secret-synthetic@example.test";
const policy = privacyOptions("server");

afterEach(() => {
  setErrorReporter(undefined);
  vi.restoreAllMocks();
});

describe("Sentry privacy policy", () => {
  it("keeps the operation and stack location while dropping private fields and attachments", () => {
    const hint = { attachments: [{ filename: "audit.txt", data: privateData }] };
    const event = policy.beforeSend({
      type: undefined,
      message: privateData,
      request: { method: "POST", url: `https://example.test/${privateData}`, data: privateData, headers: { Authorization: privateData } },
      exception: { values: [{
        type: "TypeError", value: privateData,
        stacktrace: { frames: [{ filename: "/svc/app/api/example/route.js", lineno: 12, vars: { key: privateData } }] },
      }] },
      tags: { "tackui.operation": "[agentos] request failed", unsafe: privateData },
      user: { email: privateData },
      extra: { content: privateData },
      breadcrumbs: [{ category: "console", message: privateData }],
      contexts: { nextjs: { router_path: "/api/agents/[id]", request_path: privateData } },
    }, hint);
    expect(JSON.stringify(event)).not.toContain(privateData);
    expect(event?.tags).toMatchObject({
      "tackui.runtime": "server",
      "tackui.operation": "[agentos] request failed",
      "tackui.route": "/api/agents/[id]",
    });
    expect(event?.request).toEqual({ method: "POST" });
    expect(event?.exception?.values?.[0].stacktrace?.frames?.[0]).toMatchObject({
      filename: "/app/api/example/route.js", lineno: 12,
    });
    expect(hint.attachments).toEqual([]);
    expect(policy.beforeBreadcrumb()).toBeNull();
  });

  it("drops cancellations and Next.js control-flow redirects", () => {
    expect(policy.beforeSend({ type: undefined }, { originalException: new DOMException("Cancelled", "AbortError") })).toBeNull();
    expect(policy.beforeSend({ type: undefined }, { originalException: { digest: "NEXT_REDIRECT;replace;/app;303;" } })).toBeNull();
  });

  it("reports the same caught object once and skips expected cancellations", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const report = vi.fn();
    setErrorReporter(report);
    const error = new Error(privateData);
    logError("[test] first handler", error);
    logError("[test] second handler", error);
    logError("[test] cancelled", new DOMException("Cancelled", "AbortError"));
    expect(report).toHaveBeenCalledExactlyOnceWith(error, "[test] first handler");
  });
});
