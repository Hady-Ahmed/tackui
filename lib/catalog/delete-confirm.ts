/**
 * The agent-row delete-confirm message, single-sourced for the two
 * delete surfaces (the builder form's Delete and the /agents table's
 * row delete — both paths auto-unpublish a live builder listing, see
 * #416).
 *
 * The appended blast-radius line (#432) fires ONLY when the caller
 * knows a catalog listing is live: the #414 publish-state read on the
 * /agents surface (`GET /api/agents/builder/[id]/publish`) is the
 * signal — it answers for the author and, since #502, for the org's
 * managers (the same set the delete route admits), so an admin deleting
 * a member's published agent is warned too. When the state is unknown —
 * still loading, a failed read, or a viewer neither branch covers — the
 * plain confirm stands: the warning must never claim a live listing it
 * cannot see.
 *
 * Wording aligns with the publish dialog's unpublish confirm — but the
 * outcomes DIVERGE (#481): unpublish is reversible (its installs pause
 * until a re-publish), while a delete tombstones every installed copy
 * into the Removed state — the source agent is gone, so nobody can ever
 * re-publish and lift the pause. The line says so: the listing leaves
 * the catalog, the copies' agents stop (past conversations stay
 * viewable), and nothing restores them.
 */
export function buildAgentDeleteConfirmMessage(
  name: string,
  opts?: { liveCatalogListing?: boolean },
): string {
  const base = `Delete agent "${name}"? This cannot be undone.`;
  return opts?.liveCatalogListing
    ? `${base} Its catalog listing will also be unpublished; workspaces that installed it keep their copy in a removed state — their agents stop (past conversations stay viewable) and nothing can restore them.`
    : base;
}
