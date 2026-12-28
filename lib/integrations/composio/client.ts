import { z } from "zod";
import { withKeyedLock } from "@/lib/db/keyed-lock";
import { APP_ACTION, APP_ACTION_VERSION, isAppSlug, type ComposioAction, type ComposioApp } from "./contract";

const BASE = "https://backend.composio.dev/api/";
const toolkit = z.object({
  slug: z.string(),
  name: z.string(),
  no_auth: z.boolean().optional(),
  composio_managed_auth_schemes: z.array(z.string()).nullish(),
  meta: z.object({
    description: z.string().nullish(),
    tools_count: z.number().int().nonnegative().optional(),
    logo: z.unknown().optional(),
  }).nullish(),
});
const catalogPage = z.object({
  items: z.array(toolkit),
  next_cursor: z.string().nullish(),
});
const accountId = z.string().regex(/^ca_[A-Za-z0-9_-]+$/);
const account = z.object({
  id: accountId,
  user_id: z.string(),
  toolkit: z.object({ slug: z.string() }),
  status: z.string(),
  is_disabled: z.boolean().optional(),
  auth_config: z.object({ is_disabled: z.boolean().optional() }).optional(),
});
const authConfig = z.object({
  id: z.string().regex(/^ac_[A-Za-z0-9_-]+$/),
  name: z.string().optional(),
  is_composio_managed: z.boolean(),
  is_disabled: z.boolean().optional(),
  toolkit: z.object({ slug: z.string() }).optional(),
});

export function appsEnabled(): boolean {
  return Boolean(process.env.COMPOSIO_API_KEY?.trim());
}

class ComposioError extends Error {
  constructor(readonly status: number) {
    super("The apps service is temporarily unavailable.");
  }
}

async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T> {
  const response = await fetch(new URL(path, BASE), {
    ...init,
    headers: { "x-api-key": process.env.COMPOSIO_API_KEY?.trim() ?? "", "Content-Type": "application/json" },
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new ComposioError(response.status);
  return schema.parse(await response.json().catch(() => null));
}

let catalog: { expires: number; apps: Promise<ComposioApp[]> } | undefined;

function appLogoUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) return;

  const logoEndpoint = url.origin === "https://logos.composio.dev" && /^\/api\/[\w-]+$/.test(url.pathname);
  const logoAsset = url.origin === "https://assets.composio.dev" &&
    /^\/logos\/[\w-]+\.(?:png|svg|jpe?g|webp|ico)$/i.test(url.pathname);
  if (logoEndpoint || logoAsset) return url.href;
}

async function loadCatalog(): Promise<ComposioApp[]> {
  const apps = new Map<string, ComposioApp>();
  let cursor: string | null | undefined;
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ type: "native", limit: "1000", sort_by: "usage" });
    if (cursor) params.set("cursor", cursor);
    const result = await request(`v3/toolkits?${params}`, catalogPage);
    for (const item of result.items) {
      if (!isAppSlug(item.slug) || item.no_auth || !item.name.trim() ||
          !item.composio_managed_auth_schemes?.some((scheme) => /^oauth[12]$/i.test(scheme))) continue;
      apps.set(item.slug, {
        slug: item.slug,
        name: item.name.slice(0, 180),
        description: item.meta?.description?.slice(0, 400) ?? "",
        actions: item.meta?.tools_count ?? 0,
        logoUrl: appLogoUrl(item.meta?.logo),
      });
    }
    cursor = result.next_cursor;
    if (!cursor) return [...apps.values()];
  }
  throw new ComposioError(502);
}

export function listApps(): Promise<ComposioApp[]> {
  if (!appsEnabled()) return Promise.resolve([]);
  if (catalog && catalog.expires > Date.now()) return catalog.apps;
  const apps = loadCatalog().catch((error: unknown) => {
    if (catalog?.apps === apps) catalog = undefined;
    throw error;
  });
  catalog = { expires: Date.now() + 5 * 60_000, apps };
  return apps;
}

const actionPage = z.object({
  items: z.array(z.object({
    slug: z.string(),
    version: z.string().nullish(),
    name: z.string().nullish(),
    description: z.string().nullish(),
    is_deprecated: z.boolean().optional(),
    input_parameters: z.unknown().optional(),
    toolkit: z.object({ slug: z.string() }),
  })),
  next_cursor: z.string().nullish(),
});
const actionInputSchema = z.object({ type: z.literal("object") });
const actionCatalog = new Map<string, { expires: number; actions: Promise<ComposioAction[]> }>();

export function listAppActions(slug: string, version?: string): Promise<ComposioAction[]> {
  const cacheKey = `${slug}:${version ?? "latest"}`;
  const entry = actionCatalog.get(cacheKey);
  if (!appsEnabled() || !isAppSlug(slug) || (version !== undefined && !APP_ACTION_VERSION.test(version))) {
    return Promise.resolve([]);
  }
  if (entry && entry.expires > Date.now()) return entry.actions;
  const actions = (async () => {
    const available = new Map<string, ComposioAction>();
    const params = new URLSearchParams({
      toolkit_slug: slug, include_deprecated: "false", limit: "1000",
    });
    if (version) params.set(`toolkit_versions[${slug}]`, version);
    else params.set("toolkit_versions", "latest");
    for (let page = 0; page < 20; page++) {
      const result = await request(`v3.1/tools?${params}`, actionPage);
      for (const item of result.items) {
        if (item.is_deprecated || item.toolkit.slug !== slug || !APP_ACTION.test(item.slug) ||
          !item.version || !APP_ACTION_VERSION.test(item.version) || (version && item.version !== version) ||
          !actionInputSchema.safeParse(item.input_parameters).success) continue;
        available.set(item.slug, {
          slug: item.slug,
          version: item.version,
          name: item.name?.trim().slice(0, 180) || item.slug,
          description: item.description?.trim().slice(0, 400) ?? "",
        });
      }
      if (!result.next_cursor) return [...available.values()];
      params.set("cursor", result.next_cursor);
    }
    throw new ComposioError(502);
  })().catch((error: unknown) => {
    if (actionCatalog.get(cacheKey)?.actions === actions) actionCatalog.delete(cacheKey);
    throw error;
  });
  for (const [key, value] of actionCatalog) {
    if (value.expires <= Date.now()) actionCatalog.delete(key);
  }
  actionCatalog.set(cacheKey, { expires: Date.now() + 5 * 60_000, actions });
  return actions;
}

async function managedConfigId(slug: string): Promise<string> {
  return withKeyedLock(`composio-config:${slug}`, async () => {
    const name = `TackUI ${slug}`;
    const params = new URLSearchParams({ search: name, toolkit_slug: slug });
    const existing = await request(`v3.1/auth_configs?${params}`, z.object({ items: z.array(authConfig) }));
    const saved = existing.items.find((item) =>
      item.name === name && item.toolkit?.slug === slug && item.is_composio_managed && !item.is_disabled);
    if (saved) return saved.id;
    const created = await request("v3.1/auth_configs", z.object({ auth_config: authConfig }), {
      method: "POST",
      body: JSON.stringify({ toolkit: { slug }, auth_config: { name, type: "use_composio_managed_auth" } }),
    });
    if (!created.auth_config.is_composio_managed) throw new ComposioError(502);
    return created.auth_config.id;
  });
}

export async function startAppConnection(userId: string, slug: string): Promise<URL> {
  const configId = await managedConfigId(slug);
  const result = await request("v3.1/connected_accounts/link", z.object({ redirect_url: z.string().url() }), {
    method: "POST",
    body: JSON.stringify({ auth_config_id: configId, user_id: userId, allow_multiple: true }),
  });
  const redirect = new URL(result.redirect_url);
  if (!["https://connect.composio.dev", "https://app.composio.dev"].includes(redirect.origin) ||
      redirect.username || redirect.password || !redirect.pathname.startsWith("/link/")) {
    throw new ComposioError(502);
  }
  return redirect;
}

export async function completeAppConnection(userId: string, sessionUri: string) {
  return request("v3.1/connected_accounts/complete_auth", z.object({
    connected_account_id: accountId,
    toolkit_slug: z.string().refine(isAppSlug),
  }), {
    method: "POST",
    body: JSON.stringify({ user_id: userId, session_uri: sessionUri }),
  });
}

export async function activeAppAccounts(userId: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const active = new Map<string, string>();
  for (let offset = 0; offset < ids.length; offset += 25) {
    const batch = ids.slice(offset, offset + 25);
    const params = new URLSearchParams({ user_ids: userId, statuses: "ACTIVE", limit: "25" });
    for (const id of batch) params.append("connected_account_ids", id);
    const result = await request(`v3.1/connected_accounts?${params}`, z.object({ items: z.array(account) }));
    for (const item of result.items) {
      if (item.user_id === userId && item.status === "ACTIVE" && !item.is_disabled &&
          !item.auth_config?.is_disabled && batch.includes(item.id)) active.set(item.id, item.toolkit.slug);
    }
  }
  return active;
}

export async function deleteAppAccount(id: string): Promise<void> {
  try {
    await request(`v3.1/connected_accounts/${accountId.parse(id)}`, z.unknown(), { method: "DELETE" });
  } catch (error) {
    if (!(error instanceof ComposioError) || error.status !== 404) throw error;
  }
}
