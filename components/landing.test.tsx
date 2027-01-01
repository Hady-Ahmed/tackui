// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { getCurrentUser } from "@/lib/auth/context";
import { Landing } from "./landing";
import { MarketingLayout } from "./marketing-layout";

const config = vi.hoisted(() => ({ agentos: true, directChat: true, freeKey: "configured", apps: true, billing: true }));

vi.mock("@/lib/config/agentos", () => ({
  get AGENTOS_ENABLED() { return config.agentos; },
  get DIRECT_CHAT_ENABLED() { return config.directChat; },
  get DIRECT_CHAT_OPENROUTER_API_KEY() { return config.freeKey; },
}));
vi.mock("@/lib/config/saas", () => ({ get BILLING_ENABLED() { return config.billing; } }));
vi.mock("@/lib/auth/context", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/integrations/composio/client", () => ({ appsEnabled: () => config.apps }));

beforeEach(() => {
  config.agentos = true;
  config.directChat = true;
  config.freeKey = "configured";
  config.apps = true;
  config.billing = true;
  vi.mocked(getCurrentUser).mockResolvedValue(null);
});

afterEach(cleanup);

describe("Hosted landing page", () => {
  it("puts pricing in the main navigation and legal pages in the footer", async () => {
    render(await Landing());

    const navigation = within(screen.getByRole("navigation", { name: "Main navigation" }));
    expect(navigation.getByRole("link", { name: "Pricing" }).getAttribute("href")).toBe("/pricing");
    expect(navigation.queryByRole("link", { name: "Terms" })).toBeNull();
    expect(navigation.queryByRole("link", { name: "Privacy" })).toBeNull();

    const footer = within(screen.getByRole("navigation", { name: "Footer navigation" }));
    expect(footer.getByRole("link", { name: "Terms" }).getAttribute("href")).toBe("/terms");
    expect(footer.getByRole("link", { name: "Privacy" }).getAttribute("href")).toBe("/privacy");
  });

  it("omits pricing links when billing is disabled", async () => {
    config.billing = false;
    render(await Landing());

    expect(screen.queryByRole("link", { name: "Pricing" })).toBeNull();
  });

  it("links back to homepage sections from a public subpage", () => {
    render(<MarketingLayout path="/privacy" signedIn><h1>Privacy Policy</h1></MarketingLayout>);

    const navigation = within(screen.getByRole("navigation", { name: "Main navigation" }));
    expect(navigation.getByRole("link", { name: "What agents do" }).getAttribute("href")).toBe("/#agents");
    expect(navigation.getByRole("link", { name: "Missions" }).getAttribute("href")).toBe("/#missions");
    expect(screen.getByRole("link", { name: "Go to app" }).getAttribute("href")).toBe("/app");
    expect(screen.getByRole("link", { name: "Privacy" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("main").id).toBe("public-content");
    expect(screen.getByRole("link", { name: "Skip to content" }).getAttribute("href")).toBe("#public-content");
  });

  it("takes a new visitor to signup and opens sample workflows without signup", async () => {
    render(await Landing());

    for (const link of screen.getAllByRole("link", { name: "Start chatting" })) {
      expect(link.getAttribute("href")).toBe("/signup");
    }
    expect(screen.getByRole("link", { name: "Try the demo" }).getAttribute("href")).toBe("/demo");
    expect(screen.getByText("Bring your own API key or start with the included free OpenRouter option.")).toBeTruthy();
    const providers = within(screen.getByRole("list", { name: "Examples of supported model providers" }));
    expect(providers.getAllByRole("listitem").map((item) => item.textContent))
      .toEqual(["OpenAI", "Anthropic", "Google Gemini", "DeepSeek", "Groq", "OpenRouter", "Azure"]);
    expect(screen.getByRole("link", { name: "Explore a sample sales chart" }).getAttribute("href")).toBe("/demo?example=products");
    const engines = screen.getByRole("list", { name: "Supported database engines" });
    expect(within(engines).getAllByRole("listitem").map((item) => item.textContent))
      .toEqual(["PostgreSQL", "MySQL", "SQL Server", "Snowflake"]);
    expect(engines.querySelectorAll("img")).toHaveLength(4);
    expect(screen.getByRole("link", { name: "Ask the sample knowledge base" }).getAttribute("href")).toBe("/demo?example=returns");
    const fileTypes = screen.getByRole("list", { name: "Supported knowledge base file types" });
    expect(within(fileTypes).getAllByRole("listitem").map((item) => item.textContent))
      .toEqual(["PDF", "CSV", "XLSX", "XLS", "DOCX", "PPTX", "JSON", "MD", "TXT"]);
    expect(screen.getByRole("link", { name: "Try a research and email workflow" }).getAttribute("href")).toBe("/demo?example=research");
    expect(screen.getByText(/150\+ apps through Composio/i)).toBeTruthy();
    const apps = within(screen.getByRole("list", { name: "Examples of connectable apps" }));
    expect(apps.getAllByRole("img").map((logo) => logo.getAttribute("alt")))
      .toEqual(["Gmail", "Google Drive", "Slack", "Notion", "GitHub"]);
    const browseApps = apps.getByRole("link", { name: "Browse apps" });
    expect(within(browseApps).getByText("+150")).toBeTruthy();
    expect(browseApps.getAttribute("href")).toBe("/apps");
    expect(within(screen.getByRole("region", { name: /give ongoing work a mission/i }))
      .getByRole("link", { name: "Try the Mission demo" }).getAttribute("href")).toBe("/demo?view=mission");
  });

  it("takes a signed-in visitor directly to the app", async () => {
    vi.mocked(getCurrentUser).mockResolvedValue({ id: "u1", orgId: "o1", role: "user", name: "Ada", email: null });
    render(await Landing());

    for (const link of screen.getAllByRole("link", { name: "Start chatting" })) {
      expect(link.getAttribute("href")).toBe("/app");
    }
    expect(screen.getByRole("link", { name: "Go to app" }).getAttribute("href")).toBe("/app");
    expect(screen.getByRole("link", { name: "Browse apps" }).getAttribute("href")).toBe("/apps");
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("shows the sample shop question and query result in the same conversation", async () => {
    render(await Landing());

    const example = within(screen.getByRole("figure", { name: "Shop analyst" }));
    expect(example.getByText("Which products drove the most revenue in December?")).toBeTruthy();
    expect(example.getByText("Queried shop sales")).toBeTruthy();
    expect(example.getByText("December revenue by product")).toBeTruthy();
    expect(example.getAllByText("$4,700")).toHaveLength(2);
    expect(example.getByRole("link", { name: "Try this query" }).getAttribute("href")).toBe("/demo?example=products");
  });

  it("shows Direct Chat without advertising keyless model access when the free option is off", async () => {
    config.freeKey = "";
    render(await Landing());

    expect(screen.getAllByRole("link", { name: "Start chatting" })).toHaveLength(2);
    expect(screen.queryByText(/included free OpenRouter option/i)).toBeNull();
    expect(screen.getByText("Connect your own API key from a supported model provider.")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Examples of supported model providers" })).toBeTruthy();
  });

  it("keeps the catalog and demo available on agent-only deployments", async () => {
    config.agentos = false;
    config.directChat = false;
    render(await Landing());

    expect(screen.queryByRole("link", { name: "Start chatting" })).toBeNull();
    expect(screen.queryByRole("list", { name: "Examples of supported model providers" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Try the builder" })).toBeNull();
    expect(screen.getByRole("link", { name: "Browse the catalog" }).getAttribute("href")).toBe("/catalog");
    expect(screen.getByRole("link", { name: "Try the Mission demo" }).getAttribute("href")).toBe("/demo?view=mission");
  });

  it("keeps the workflow demo available without promoting the Apps catalog when disabled", async () => {
    config.apps = false;
    render(await Landing());

    expect(screen.queryByRole("list", { name: "Examples of connectable apps" })).toBeNull();
    expect(screen.queryByText(/150\+ apps through Composio/i)).toBeNull();
    expect(screen.getByRole("link", { name: "Try a research and email workflow" }).getAttribute("href")).toBe("/demo?example=research");
  });
});
