export const COMPOSIO_ACCOUNTS_DEP = "composio_accounts";
const APP_PREFIX = "composio:";

export const APP_ACTION = /^[A-Z][A-Z0-9_]{0,159}$/;
export const APP_ACTION_VERSION = /^\d{8}_\d{1,8}$/;

export function isAppSlug(value: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,99}$/.test(value);
}

export function appToolName(slug: string): string {
  return APP_PREFIX + slug;
}

export function appSlugForTool(name: string): string | undefined {
  const slug = name.slice(APP_PREFIX.length);
  return name.startsWith(APP_PREFIX) && isAppSlug(slug) ? slug : undefined;
}

export function appAuthorizePath(slug: string): string {
  return `/api/apps/${encodeURIComponent(slug)}/authorize`;
}

export interface ComposioApp {
  slug: string;
  name: string;
  description: string;
  actions: number;
  logoUrl?: string;
}

export type AppConnectionStatus = "available" | "connected" | "reconnect";

export interface ComposioAction {
  slug: string;
  version: string;
  name: string;
  description: string;
}

export function safeAppReturn(value: string | null, origin: string): string {
  if (value) {
    try {
      const url = new URL(value, origin);
      if (url.origin === new URL(origin).origin && (url.pathname === "/app" || url.pathname === "/app/apps")) {
        return url.pathname + url.search + url.hash;
      }
    } catch {
      // Invalid destinations return to the catalog.
    }
  }
  return "/app/apps";
}

export function matchesApp(app: Pick<ComposioApp, "slug" | "name" | "description">, query: string) {
  return `${app.name} ${app.slug} ${app.description}`.toLowerCase().includes(query.trim().toLowerCase());
}
