/**
 * The takedown confirm message, single-sourced for the two takedown
 * surfaces (the /app/catalog card control and the admin reports queue's
 * "Takedown listing" — docs/catalog.md "The confirm copy (card and
 * queue) states exactly that", the #414 contract of record). Both call
 * the SAME DELETE /api/agents/builder/[id]/publish endpoint the publish
 * dialog's Unpublish uses, and the ask is authority-neutral: the
 * author's own unpublish IS a takedown of their listing, so the copy
 * never names an actor — it states the reversible mechanics verbatim.
 * The caller passes the listing's DISPLAY name already resolved for its
 * surface (the card's entry name; the queue's `listingName ?? "this
 * listing"` fallback).
 */
export function buildTakedownConfirmMessage(listingName: string): string {
  return `Take down "${listingName}"? The listing leaves the catalog and new installs stop. Workspaces that installed it keep their copy — nothing is deleted — though their agents pause until the author republishes. Republishing turns it back on.`;
}
