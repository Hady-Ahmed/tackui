/**
 * The agent-row delete-confirm message, single-sourced for the two
 * delete surfaces (the builder form's Delete and the /agents table's
 * row delete — both paths auto-unpublish a live builder listing, see
 * #416).
 *
 * The appended blast-radius line (#432) fires ONLY when the caller
 * knows a catalog listing is live: the #414 publish-state read on the
 * /agents surface (`GET /api/agents/builder/[id]/publish`, author-gated)
 * is the signal. When the state is unknown — still loading, a failed
 * read, or a viewer the author-gated fetch never covers — the plain
 * confirm stands: the warning must never claim a live listing it
 * cannot see.
 *
 * Wording aligns with the publish dialog's unpublish confirm (the
 * installers keep their copy; their runs pause under the 402
 * AGENT_UNPUBLISHED gate until a re-publish — which a deleted source
 * agent can never deliver, the listing row itself surviving for
 * attribution only).
 */
export function buildAgentDeleteConfirmMessage(
  name: string,
  opts?: { liveCatalogListing?: boolean },
): string {
  const base = `Delete agent "${name}"? This cannot be undone.`;
  return opts?.liveCatalogListing
    ? `${base} Its catalog listing will also be unpublished; workspaces that installed it keep their copy but their agents pause.`
    : base;
}
