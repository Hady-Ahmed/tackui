import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { resolveBuilderRequirements } from "@/lib/agents/run-gate";
import { agentSetupItems, chatSetupHref } from "@/lib/agents/chat-setup";
import type { AgentRequirements } from "@/lib/agents/agents.config";
import { appToolName } from "@/lib/integrations/composio/contract";
import { disconnectApp, getAppConnections } from "@/lib/integrations/composio/store";
import { GET as list } from "./route";
import { GET as authorize } from "./[slug]/authorize/route";
import { GET as callback } from "./callback/route";
import { DELETE as disconnect } from "./[slug]/route";

const { getCurrentUser } = vi.hoisted(() => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser }));
vi.mock("@/lib/ratelimit/middleware", () => ({ checkUserLimit: vi.fn(() => null) }));

const runner = { id: "runner", role: "user", name: "Runner", email: null, orgId: "org" };
const author = { ...runner, id: "author" };
const origin = "https://tackui.example";
const slug = "github";
const appsRequest = new Request(`${origin}/api/apps`);
const builderAppsRequest = new Request(`${origin}/api/apps?view=builder`);
const params = { params: Promise.resolve({ slug }) };
const chat = "/app?agent=installed&thread=conversation";
const requirements: AgentRequirements = {
  model: { id: "local", name: "Local", provider: "ollama", depKey: null, platformTier: false, requiresKey: false },
  tools: [{ name: appToolName(slug), label: "GitHub", platformFallback: false, connection: appToolName(slug) }],
  connectors: [],
};
const accounts = new Map<string, string>();
const fetchMock = vi.fn(async (input: URL | string | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "https://backend.composio.dev") throw new Error("Unexpected origin");
  if (url.pathname === "/api/v3/toolkits") return Response.json({ items: url.searchParams.has("cursor") ? [
    { slug: "github", name: "GitHub", composio_managed_auth_schemes: ["oauth2"], meta: {
      tools_count: 30, logo: "https://logos.composio.dev/api/github",
    } },
    { slug: "gmail", name: "Gmail", composio_managed_auth_schemes: ["oauth2"], meta: {
      logo: "https://assets.composio.dev/logos/gmail.png",
    } },
    { slug: "slack", name: "Slack", composio_managed_auth_schemes: ["oauth2"], meta: {
      logo: "https://logos.composio.dev.external.test/api/slack",
    } },
    { slug: "notion", name: "Notion", composio_managed_auth_schemes: ["oauth2"], meta: { logo: { invalid: true } } },
  ] : [
    { slug: "api-key-app", name: "API Key App", composio_managed_auth_schemes: ["api_key"] },
  ], next_cursor: url.searchParams.has("cursor") ? null : "next" });
  if (url.pathname.endsWith("/auth_configs") && init?.method === "POST") {
    return Response.json({ auth_config: { id: "ac_github", is_composio_managed: true } }, { status: 201 });
  }
  if (url.pathname.endsWith("/auth_configs")) return Response.json({ items: [] });
  if (url.pathname.endsWith("/connected_accounts/link")) {
    return Response.json({ redirect_url: "https://connect.composio.dev/link/ln_github" });
  }
  if (url.pathname.endsWith("/connected_accounts/complete_auth")) {
    const body = JSON.parse(String(init?.body)) as { user_id: string; session_uri: string };
    if (body.session_uri !== `for-${body.user_id}`) return Response.json({}, { status: 400 });
    const id = `ca_${body.user_id}`;
    accounts.set(id, body.user_id);
    return Response.json({ connected_account_id: id, toolkit_slug: slug });
  }
  if (url.pathname.endsWith("/connected_accounts")) {
    return Response.json({ items: [...accounts].map(([id, user_id]) => ({
      id, user_id, toolkit: { slug }, status: "ACTIVE", state: { oauth_token: "never-leak" },
    })) });
  }
  if (url.pathname.includes("/connected_accounts/") && init?.method === "DELETE") {
    accounts.delete(url.pathname.split("/").at(-1)!);
    return new Response(null, { status: 204 });
  }
  throw new Error("Unexpected request");
});

function handleCallback(session: string, returnTo = chat) {
  return callback(new NextRequest(`${origin}/api/apps/callback?session_uri=${session}`, {
    headers: { cookie: `tackui_app_return=${encodeURIComponent(returnTo)}` },
  }));
}

beforeEach(async () => {
  vi.stubEnv("COMPOSIO_API_KEY", "project-key");
  vi.stubEnv("BETTER_AUTH_URL", origin);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  getCurrentUser.mockResolvedValue(runner);
  await runMigrations();
  await Promise.all([disconnectApp(runner.id, slug), disconnectApp(author.id, slug)]);
  accounts.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Apps catalog and account flow", () => {
  it("keeps both catalog views and OAuth disabled without a project key", async () => {
    vi.stubEnv("COMPOSIO_API_KEY", undefined);
    for (const request of [appsRequest, builderAppsRequest]) {
      const result = await list(request);
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({ enabled: false, apps: [] });
    }
    const authorizeResult = await authorize(new NextRequest(`${origin}/api/apps/github/authorize`), params);
    expect(authorizeResult.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows managed apps, starts sign-in, and verifies then returns to the same chat", async () => {
    const catalog = await list(appsRequest);
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toEqual({ enabled: true, apps: [
      { slug, name: "GitHub", actions: 30, description: "", status: "available", logoUrl: "https://logos.composio.dev/api/github" },
      { slug: "gmail", name: "Gmail", actions: 0, description: "", status: "available", logoUrl: "https://assets.composio.dev/logos/gmail.png" },
      { slug: "slack", name: "Slack", actions: 0, description: "", status: "available" },
      { slug: "notion", name: "Notion", actions: 0, description: "", status: "available" },
    ] });

    const start = await authorize(new NextRequest(`${origin}/api/apps/github/authorize?return_to=${encodeURIComponent(chat)}`), params);
    expect(start.headers.get("location")).toBe("https://connect.composio.dev/link/ln_github");
    expect(start.headers.get("set-cookie")).toContain("HttpOnly");

    expect((await handleCallback("for-runner")).headers.get("location")).toBe(origin + chat);
    const connected = JSON.stringify(await (await list(appsRequest)).json());
    expect(connected).toContain('"status":"connected"');
    expect(connected).not.toMatch(/never-leak|ca_runner|project-key/);
  });

  it("blocks a catalog agent for the runner even when its author is connected", async () => {
    getCurrentUser.mockResolvedValue(author);
    await handleCallback("for-author");
    getCurrentUser.mockResolvedValue(runner);
    const blocked = await resolveBuilderRequirements(runner, requirements, true);
    expect(blocked.response?.status).toBe(402);
    expect(blocked.contextItems).toEqual([]);
    const payload: unknown = await blocked.response?.json();
    const [item] = agentSetupItems(payload);
    expect(item.action?.label).toBe("Connect GitHub");
    expect(chatSetupHref(item.action!, chat)).toBe(
      "/app/apps?return_to=%2Fapp%3Fagent%3Dinstalled%26thread%3Dconversation&app=github",
    );

    await handleCallback("for-runner");
    const ready = await resolveBuilderRequirements(runner, requirements, true);
    expect(ready.response).toBeNull();
    expect(ready.contextItems).toEqual([{ description: "composio_accounts", value: '{"github":"ca_runner"}' }]);
    expect((await resolveBuilderRequirements(runner, requirements, true, true)).contextItems).toEqual([]);
  });

  it("shares only the current user's connection status in the full builder catalog", async () => {
    await handleCallback("for-runner");
    const runnerCatalog = await (await list(builderAppsRequest)).json();
    expect(runnerCatalog.apps).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug, status: "connected" }),
      expect.objectContaining({ slug: "notion", status: "available" }),
    ]));
    expect(JSON.stringify(runnerCatalog)).not.toMatch(/never-leak|ca_runner|project-key/);
    getCurrentUser.mockResolvedValue(author);
    expect((await (await list(builderAppsRequest)).json()).apps).toEqual(expect.arrayContaining([
      expect.objectContaining({ slug, status: "available" }),
    ]));
  });

  it("keeps the builder catalog usable when connection statuses cannot be verified", async () => {
    await handleCallback("for-runner");
    vi.stubGlobal("fetch", (input: URL | string | Request, init?: RequestInit) =>
      new URL(String(input)).pathname.endsWith("/connected_accounts")
        ? Promise.resolve(new Response(null, { status: 503 }))
        : fetchMock(input, init));
    const result = await list(builderAppsRequest);
    expect(result.status).toBe(200);
    const catalog = await result.json();
    expect(catalog.apps[0]).toMatchObject({ slug, name: "GitHub" });
    expect(catalog.apps[0]).not.toHaveProperty("status");
    expect((await list(appsRequest)).status).toBe(502);
  });

  it("rejects an OAuth completion for another user and an external return destination", async () => {
    expect((await handleCallback("for-author")).headers.get("location")).toBe(`${origin}/app/apps?connection=error`);
    expect(await getAppConnections(runner.id)).toEqual(new Map());
    expect((await handleCallback("for-runner", "/\t/evil.example")).headers.get("location"))
      .toBe(`${origin}/app/apps?connection=connected`);
  });

  it("disconnects only the current user's account and rejects cross-origin changes", async () => {
    await handleCallback("for-runner");
    getCurrentUser.mockResolvedValue(author);
    await handleCallback("for-author");
    getCurrentUser.mockResolvedValue(runner);
    const request = (originHeader: string) => new NextRequest(`${origin}/api/apps/github`, {
      method: "DELETE", headers: { origin: originHeader },
    });
    expect((await disconnect(request("https://evil.example"), params)).status).toBe(403);
    expect((await disconnect(request(origin), params)).status).toBe(204);
    expect((await disconnect(request(origin), params)).status).toBe(404);
    expect(await getAppConnections(author.id)).toEqual(new Map([["github", "ca_author"]]));
    expect((await resolveBuilderRequirements(runner, requirements, true)).response?.status).toBe(402);
  });

  it("requires a session and returns 404 for apps without managed sign-in", async () => {
    getCurrentUser.mockResolvedValueOnce(null);
    expect((await list(appsRequest)).status).toBe(401);
    expect((await authorize(new NextRequest(`${origin}/api/apps/api-key-app/authorize`), {
      params: Promise.resolve({ slug: "api-key-app" }),
    })).status).toBe(404);
  });
});
