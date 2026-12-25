import { ConnectionsPage } from "@/components/connections-page";

/**
 * The "Connections" page — per-user third-party OAuth accounts. Each card
 * is driven by provider metadata from `/api/connections`; Etsy is the first
 * registered provider. Reached from Account settings; mission blocker cards
 * deep-link their provider's authorize route from here.
 */
export default function ConnectionsRoute() {
  return <ConnectionsPage />;
}
