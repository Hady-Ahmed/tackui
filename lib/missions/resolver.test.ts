import { describe, expect, it } from "vitest";
import type { AgentRequirements } from "@/lib/agents/agents.config";
import type {
  PlatformCatalog,
  PlatformCatalogTool,
} from "@/lib/agents/builder";
import { resolveToolGap } from "./resolver";

function requirements(
  overrides: Partial<AgentRequirements> = {},
): AgentRequirements {
  return {
    model: {
      provider: "openai",
      id: "gpt-4o",
      platformTier: false,
      depKey: "openai_api_key",
      name: "OpenAIResponses",
    },
    tools: [],
    connectors: [],
    ...overrides,
  };
}

function toolkit(overrides: Partial<PlatformCatalogTool> = {}): PlatformCatalogTool {
  return {
    slug: "etsy",
    available: true,
    enabled: true,
    class_name: "EtsyTools",
    label: "Etsy",
    functions: ["etsy_create_draft"],
    credentials: [],
    deliverable: true,
    ...overrides,
  };
}

function catalog(tools: PlatformCatalogTool[]): PlatformCatalog {
  return { providers: [], tools };
}

const BASE = {
  service: "etsy",
  capability: "create a draft listing",
  connectors: [],
  saasMode: true,
};

describe("resolveToolGap", () => {
  it("reports an already-attached toolkit as attached and names the author", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "etsy_create_draft",
              label: "Etsy draft",
              provider: "etsy",
              platformFallback: false,
            },
          ],
        }),
      },
      catalog: catalog([toolkit()]),
    });
    expect(gap.attached).toBe(true);
    expect(gap.resolution).toBe("add_to_agent");
    expect(gap.actor.kind).toBe("author");
    expect(gap.reason).toContain("selected in this Mission");
  });

  it("maps an enabled but unattached toolkit to add_to_agent", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: { requirements: requirements() },
      catalog: catalog([toolkit()]),
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("add_to_agent");
    expect(gap.actor.kind).toBe("author");
    expect(gap.candidates).toEqual([
      { label: "Etsy (toolkit)", action: "add_to_agent" },
    ]);
  });

  it("maps a disabled toolkit to enable_toolkit and the platform admin", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: { requirements: requirements() },
      catalog: catalog([toolkit({ enabled: false })]),
      saasMode: true,
    });
    expect(gap.resolution).toBe("enable_toolkit");
    expect(gap.actor).toMatchObject({ kind: "platform_admin", name: null });

    const selfHost = resolveToolGap({
      ...BASE,
      agent: { requirements: requirements() },
      catalog: catalog([toolkit({ enabled: false })]),
      saasMode: false,
    });
    expect(selfHost.actor.name).toBe("the operator");
  });

  it("maps an existing org connector to add_connector and the agent author", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: { requirements: requirements() },
      connectors: [
        { id: "c1", name: "etsy-shop", url: "https://etsy-mcp.example.com" },
      ],
      catalog: catalog([]),
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("add_connector");
    expect(gap.actor.kind).toBe("author");
  });

  it("treats an attached connector as fixed", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: {
        requirements: requirements({
          connectors: [{ id: "c1", name: "etsy-shop" }],
        }),
      },
      connectors: [
        { id: "c1", name: "etsy-shop", url: "https://etsy-mcp.example.com" },
      ],
      catalog: catalog([]),
    });
    expect(gap.attached).toBe(true);
    expect(gap.resolution).toBe("add_connector");
  });

  it("suggests a connector from the code-owned alias table when the catalog is empty", () => {
    const gap = resolveToolGap({
      service: "google sheets",
      capability: "append a row",
      agent: { requirements: requirements() },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.resolution).toBe("add_connector");
    expect(gap.actor.kind).toBe("org_admin");
    expect(gap.reason).toContain("Google Sheets");
  });

  it("falls back to build_integration without escalating to a generic admin", () => {
    const gap = resolveToolGap({
      service: "zapier",
      capability: "trigger a zap",
      agent: { requirements: requirements() },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.resolution).toBe("build_integration");
    expect(gap.actor).toEqual({ kind: "developer", name: null });
    expect(gap.actor.kind).not.toBe("platform_admin");
  });

  it("does not recommend attaching a toolkit the platform can't deliver", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: { requirements: requirements() },
      catalog: catalog([toolkit({ deliverable: false })]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("build_integration");
    expect(gap.actor.kind).toBe("developer");
    expect(gap.reason).toContain("can't run");
  });

  it("does not treat a different Google product's tool as the attached service", () => {
    const gap = resolveToolGap({
      service: "Google Sheets",
      capability: "append a row",
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "google_calendar_list_events",
              label: "Google Calendar",
              provider: "googlecalendar",
              platformFallback: false,
            },
          ],
        }),
      },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("add_connector");
    expect(gap.reason).toContain("Google Sheets");
  });

  it("matches a multi-word alias with a trailing qualifier", () => {
    const gap = resolveToolGap({
      service: "Etsy API",
      capability: "create a draft listing",
      agent: { requirements: requirements() },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.resolution).toBe("build_integration");
    expect(gap.reason).toContain("Etsy toolkit");
  });

  it("treats every function of one toolkit as one attached toolkit", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "etsy_create_draft",
              label: "Create draft",
              provider: "etsy",
              platformFallback: false,
            },
            {
              name: "etsy_create_listing",
              label: "Create listing",
              provider: "etsy",
              platformFallback: false,
            },
          ],
        }),
      },
      catalog: catalog([]),
    });
    expect(gap.attached).toBe(true);
    expect(gap.resolution).toBe("add_to_agent");
    expect(gap.reason).toContain("2 functions");
  });

  it("matches a service name carrying a version qualifier", () => {
    const gap = resolveToolGap({
      ...BASE,
      service: "Etsy API v3",
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "etsy_create_draft",
              label: "Etsy draft",
              provider: "etsy",
              platformFallback: false,
            },
          ],
        }),
      },
      catalog: catalog([]),
    });
    expect(gap.attached).toBe(true);
    expect(gap.resolution).toBe("add_to_agent");
  });

  it("does not match a very short service key inside an unrelated word", () => {
    const gap = resolveToolGap({
      service: "Git",
      capability: "commit a change",
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "digitalocean_create_droplet",
              label: "DigitalOcean droplet",
              provider: "digitalocean",
              platformFallback: false,
            },
          ],
        }),
      },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("build_integration");
  });

  it("matches an org connector by product word when its URL names the vendor", () => {
    const gap = resolveToolGap({
      service: "Google Sheets",
      capability: "append a row",
      agent: { requirements: requirements() },
      connectors: [
        {
          id: "c1",
          name: "Sheet Sync",
          url: "https://sheets.googleapis.com",
        },
      ],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("add_connector");
    expect(gap.reason).toContain("Sheet Sync");
  });

  it("does not treat a different vendor's same-named capability as attached", () => {
    const gap = resolveToolGap({
      service: "Google Sheets",
      capability: "append a row",
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "excel_add_sheet",
              label: "Excel sheet",
              provider: "excel",
              platformFallback: false,
            },
          ],
        }),
      },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("add_connector");
    expect(gap.reason).toContain("Google Sheets");
  });

  it("keeps a provider-less legacy bare-vendor gap ambiguous", () => {
    const gap = resolveToolGap({
      service: "Google",
      capability: "sync a document",
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "google_calendar_list_events",
              label: "Google Calendar",
              provider: null,
              platformFallback: false,
            },
            {
              name: "google_sheets_append",
              label: "Google Sheets",
              provider: null,
              platformFallback: false,
            },
          ],
        }),
      },
      connectors: [],
      catalog: catalog([]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.resolution).toBe("build_integration");
  });

  it("keeps a bare vendor ambiguous when several toolkits match", () => {
    const gap = resolveToolGap({
      service: "Google",
      capability: "sync a document",
      agent: {
        requirements: requirements({
          tools: [
            {
              name: "google_calendar_list_events",
              label: "Google Calendar",
              provider: "googlecalendar",
              platformFallback: false,
            },
            {
              name: "google_sheets_append",
              label: "Google Sheets",
              provider: "googlesheets",
              platformFallback: false,
            },
          ],
        }),
      },
      connectors: [],
      catalog: catalog([
        toolkit({
          slug: "google_calendar",
          label: "Google Calendar",
          functions: ["google_calendar_list_events"],
        }),
        toolkit({
          slug: "google_sheets",
          label: "Google Sheets",
          functions: ["google_sheets_append"],
        }),
      ]),
      saasMode: true,
    });
    expect(gap.attached).toBe(false);
    expect(gap.reason).toContain("Several toolkits");
  });

  it("matches a function named verbatim in the capability across an unrelated toolkit word collision", () => {
    const etsyImageTool = {
      name: "upload_listing_image",
      label: "Upload listing image",
      provider: "etsy",
      platformFallback: false,
    };
    const dalleTool = {
      name: "create_image",
      label: "Create image",
      provider: "dalle",
      platformFallback: false,
    };
    const imageCatalog = catalog([
      toolkit({
        slug: "etsy",
        label: "Etsy",
        functions: ["upload_listing_image"],
      }),
      toolkit({
        slug: "dalle",
        class_name: "DalleTools",
        label: "Dalle",
        functions: ["create_image"],
      }),
    ]);
    const request = {
      service: "image-generation",
      capability: "create_image (square PNG product image)",
      connectors: [],
      saasMode: true,
    };

    // Before the agent attaches the real image generator, the attached Etsy
    // upload tool must not be mistaken for the requested capability and the
    // catalog must not report competing toolkits.
    const missing = resolveToolGap({
      ...request,
      agent: {
        requirements: requirements({ tools: [etsyImageTool] }),
      },
      catalog: imageCatalog,
    });
    expect(missing.attached).toBe(false);
    expect(missing.resolution).toBe("add_to_agent");
    expect(missing.reason).toContain("Dalle");
    expect(missing.reason).not.toContain("Several toolkits");
    expect(missing.reason).not.toContain("selected in this Mission");

    // Once create_image is attached, the exact function match wins over the
    // fuzzy "image" word that also matches upload_listing_image.
    const attached = resolveToolGap({
      ...request,
      agent: {
        requirements: requirements({ tools: [etsyImageTool, dalleTool] }),
      },
      catalog: imageCatalog,
    });
    expect(attached.attached).toBe(true);
    expect(attached.resolution).toBe("add_to_agent");
    expect(attached.reason).toContain("Create image");
    expect(attached.reason).toContain("selected in this Mission");
    expect(attached.reason).not.toContain("Several toolkits");
  });

  it("marks an unavailable catalog as not checked instead of claiming no toolkit exists", () => {
    const gap = resolveToolGap({
      ...BASE,
      agent: { requirements: requirements() },
      catalog: null,
    });
    expect(gap.attached).toBe(false);
    expect(gap.catalogAvailable).toBe(false);
    expect(gap.reason).toContain("Couldn't check");
  });
});
