# Apps

Apps is the searchable catalog of services that TackUI can connect through Composio. Open it from the chat account menu or Account settings. The catalog loads apps with Composio-managed OAuth. The provider shows its consent screen, and workspace approval can still be required.

**Your apps** appears above **Explore apps** when you have saved connections. Choose **Manage** to disconnect an app or **Reconnect** when it needs you to sign in again. Search covers both sections. App logos load from Composio, with a letter tile for missing images.

Connect an account once and reuse it in builder agents that include that app. In the builder, open **Apps** and select the apps the agent needs. The picker shows connected apps first and searches the full catalog. Use **Selected only** to review the apps included in the agent. Authors can add an app before connecting their own account. The agent's recipe stores the app selection, and each run uses the runner’s personal connection.

If a required account is missing or disconnected, Chat shows the same setup checklist used for other agent requirements. **Connect** opens the matching app and returns to the original conversation after sign-in. The draft is available to retry. This applies to agents you create, shared builder agents, and builder agents installed from the catalog. Disconnecting an app from Apps removes the saved connection for that user.

Supported actions come from Composio and run with the permissions the connected account granted. Builder chat agents select apps. [Missions](missions.md#setting-up-a-mission) can add entire apps or select individual actions and assign each an approval policy. Both use the same personal connections.

## Enable Apps

Apps are optional. With `COMPOSIO_API_KEY` unset, chat, the agent builder, Missions, built-in tools, workspace MCP servers, and standalone OAuth connections such as Etsy still use their existing setup. An agent or Mission that already requires an App needs Apps enabled before it can run.

1. Create a dedicated Composio project for the deployment. Set its [OAuth callback identity verifier](https://docs.composio.dev/reference/api-reference/connected-accounts#callback-identity-verification) to `https://<tackui-host>/api/apps/callback`. Use the same public origin as `BETTER_AUTH_URL`.
2. Set `COMPOSIO_API_KEY` server side. Docker Compose forwards the value from its `.env` file to all three services. For separate deployments, use keys from the same project in the web app, the Mission worker when enabled, and AgentOS. The web app needs toolkit reads, auth configuration, and connected account management. The worker needs toolkit and connected account reads. AgentOS needs action discovery and direct execution. [Composio project key permissions](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions)
3. Deploy the updated services and apply migration 0047. Test sign-in and a read action on the deployment's public URL. Each user signs in to their own app account.

Composio holds and refreshes the provider credentials. TackUI keeps one verified account reference per user and app. The callback requires the signed-in TackUI user and completes Composio’s single-use verification before any connection is saved.

## Run boundary

AgentOS exposes app action discovery and execution only when the stored builder configuration declares apps. Discovery queries a selected app and provides exact action schemas to the model. Execution uses the discovered action and version, the account resolved by the run gate, and the user from the signed run token. Tool arguments cannot choose another user, connection, or API destination. The reserved `composio_accounts` context is stripped from browser input and excluded from chat events and history.

For a Mission, AgentOS binds explicitly selected actions to separate tools and discovers whole-app actions from a pinned toolkit version as needed. The Mission owner supplies the connections. The Mission worker checks them on each cycle and before resuming an approval.

- Catalog, setup and disconnect routes live under `app/api/apps/`.
- The catalog client and personal connection references live in `lib/integrations/composio/`.
- The run gate lives in `lib/agents/run-gate.ts`. AgentOS builds the action tools in `agent-builder/composio_apps.py`.
