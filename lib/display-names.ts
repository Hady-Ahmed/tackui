/**
 * Server-side display-name resolution for Better Auth's runtime tables.
 *
 * Catalog attribution (#414) is stored as ids — `agent_templates
 * .author_user_id` / `author_org_id` — and ids never leave the server
 * (the same discipline as the KB owner's `created_by`). Every surface
 * that shows a human-readable "author · org" or names a KB owner derives
 * the DISPLAY NAMES here, in one place, so the queries and their shape
 * can't drift between consumers (the catalog list/detail helper, the
 * public page, and the attachment GET's `kbOwnerName`).
 *
 * `user` and `organization` are Better Auth runtime tables (created
 * outside the migration set — same convention as `member`). Both are
 * quoted/lowercased exactly as the rest of the codebase spells them
 * (`"user"` is a reserved word in Postgres and MUST be double-quoted).
 * Lookups use IN-lists with individual placeholders, not `= ANY($1)` —
 * pg-mem (the test store) doesn't handle the array binding (same pattern
 * as getTemplatesByIds).
 *
 * A missing row (or an empty name) simply doesn't resolve: callers render
 * their null-safe fallback. Attribution survives membership changes —
 * these are direct table lookups on the stamped ids, not membership joins.
 */

import { query } from "@/lib/db/pg";

/** Display names for user ids, across all orgs. Unknown/empty → absent. */
export async function resolveUserDisplayNames(
  ids: string[],
): Promise<Map<string, string>> {
  const clean = ids.filter((id) => typeof id === "string" && id.length > 0);
  if (clean.length === 0) return new Map();
  const placeholders = clean.map((_, i) => `$${i + 1}`).join(", ");
  const result = await query<{ id: string; name: string | null }>(
    `SELECT id, name FROM "user" WHERE id IN (${placeholders})`,
    clean,
  );
  const names = new Map<string, string>();
  for (const row of result.rows) {
    if (row.name && row.name.trim()) names.set(row.id, row.name);
  }
  return names;
}

/** Display names for org ids. Unknown/empty → absent. */
export async function resolveOrgDisplayNames(
  ids: string[],
): Promise<Map<string, string>> {
  const clean = ids.filter((id) => typeof id === "string" && id.length > 0);
  if (clean.length === 0) return new Map();
  const placeholders = clean.map((_, i) => `$${i + 1}`).join(", ");
  const result = await query<{ id: string; name: string | null }>(
    `SELECT id, name FROM organization WHERE id IN (${placeholders})`,
    clean,
  );
  const names = new Map<string, string>();
  for (const row of result.rows) {
    if (row.name && row.name.trim()) names.set(row.id, row.name);
  }
  return names;
}
