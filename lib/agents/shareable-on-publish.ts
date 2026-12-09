/**
 * The "Shareable on publish" confirmation copy (#627), shared by the two
 * surfaces that can flip the KB column: /knowledge (through the styled
 * ConfirmDialog) and the publish dialog's inline KB ask. Turning the
 * switch ON is a disclosure — future installers receive a copy of the
 * corpus — so it waits for an explicit confirm; turning it OFF stops
 * future copies and stays one click (the privacy-safe direction never
 * grows friction).
 *
 * Client-safe by construction: plain string constants and pure label
 * builders, no server imports.
 */

/** The ask — names the consequence, not just "are you sure". */
export const SHAREABLE_ON_PUBLISH_ASK =
  "Future installers of agents using this knowledge base will get a copy of its documents in their own organization. Copies that already exist are not recalled. You can turn this off again to stop future copies.";

/** The visible ask — names the KB (the dialog's accessible name is not
 *  rendered) so a row-level ask is unambiguous on a list of several. */
export function shareableOnPublishQuestion(name: string): string {
  return `Make "${name}" shareable on publish? ${SHAREABLE_ON_PUBLISH_ASK}`;
}

/** The confirmation's action label. */
export const SHAREABLE_ON_PUBLISH_CONFIRM = "Share on publish";

/** Its in-flight label. */
export const SHAREABLE_ON_PUBLISH_CONFIRMING = "Sharing…";

/** The /knowledge dialog's accessible name — names the KB so the ask is
 *  unambiguous even with several rows on screen. */
export function shareableOnPublishDialogLabel(name: string): string {
  return `Make "${name}" shareable on publish?`;
}
