import { ConnectionsPage } from "@/components/connections-page";

/**
 * The "Connections" page — per-user third-party OAuth accounts (Etsy first).
 * Reached from the account menu; mission blocker cards deep-link their
 * provider's authorize route from here.
 */
export default function ConnectionsRoute() {
  return <ConnectionsPage />;
}
