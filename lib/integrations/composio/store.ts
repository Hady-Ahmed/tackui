import { query } from "@/lib/db/pg";
import { activeAppAccounts, deleteAppAccount } from "./client";

export async function getAppConnections(userId: string): Promise<Map<string, string>> {
  const result = await query<{ slug: string; account_id: string }>(
    "SELECT slug, account_id FROM composio_connections WHERE user_id = $1", [userId],
  );
  return new Map(result.rows.map(({ slug, account_id }) => [slug, account_id]));
}

export async function getActiveAppConnections(userId: string, slugs: Set<string>, saved?: Map<string, string>) {
  const candidates = [...(saved ?? await getAppConnections(userId))].filter(([slug]) => slugs.has(slug));
  const active = await activeAppAccounts(userId, candidates.map(([, id]) => id));
  return new Map(candidates.filter(([slug, id]) => active.get(id) === slug));
}

export async function saveAppConnection(userId: string, slug: string, id: string): Promise<void> {
  await query(
    `INSERT INTO composio_connections (user_id, slug, account_id) VALUES ($1, $2, $3)
     ON CONFLICT (user_id, slug) DO UPDATE SET account_id = excluded.account_id`,
    [userId, slug, id],
  );
}

export async function disconnectApp(userId: string, slug: string): Promise<boolean> {
  const id = (await getAppConnections(userId)).get(slug);
  if (!id) return false;
  await deleteAppAccount(id);
  await query("DELETE FROM composio_connections WHERE user_id = $1 AND slug = $2 AND account_id = $3", [userId, slug, id]);
  return true;
}
