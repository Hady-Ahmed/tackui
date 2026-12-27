# Apps

Apps is the searchable catalog of services that TackUI can connect through Composio. Open it from the chat account menu or Account settings. The catalog loads apps with Composio-managed OAuth. The provider shows its consent screen, and workspace approval can still be required.

Connect an account once and reuse it in builder agents that include that app. In the builder, open **Apps** and select the apps the agent needs. Authors can add an app before connecting their own account. The agent's recipe stores the app selection, and each run uses the runner’s personal connection.

If a required account is missing or disconnected, Chat shows the same setup checklist used for other agent requirements. **Connect** opens the matching app and returns to the original conversation after sign-in. The draft is available to retry. This applies to agents you create, shared builder agents, and builder agents installed from the catalog. Disconnecting an app from Apps removes the saved connection for that user.

Supported actions come from Composio and run with the permissions the connected account granted. App selection applies to builder chat agents. Missions and manually registered AG-UI endpoints use their existing tool and credential flows.

## Enable Apps

1. Create a dedicated Composio project for the deployment. Set its [OAuth callback identity verifier](https://docs.composio.dev/reference/api-reference/connected-accounts#callback-identity-verification) to `https://<tackui-host>/api/apps/callback`. Use the same public origin as `BETTER_AUTH_URL`.
2. Set `COMPOSIO_API_KEY` in TackUI and AgentOS using keys from that project. TackUI needs toolkit read, auth configuration, and connected account access. AgentOS needs toolkit action discovery and action execution.
3. Deploy both services and apply migration 0047. Test sign-in with a real account in the deployment's Composio project.

Composio holds and refreshes the provider credentials. TackUI keeps one verified account reference per user and app. The callback requires the signed-in TackUI user and completes Composio’s single-use verification before any connection is saved.

## Run boundary

AgentOS exposes app action discovery and execution only when the stored builder configuration declares apps. Discovery queries a selected app and provides exact action schemas to the model. Execution uses the discovered action and version, the account resolved by the run gate, and the user from the signed run token. Tool arguments cannot choose another user, connection, or API destination. The reserved `composio_accounts` context is stripped from browser input and excluded from chat events and history.

- Catalog, setup and disconnect routes live under `app/api/apps/`.
- The catalog client and personal connection references live in `lib/integrations/composio/`.
- The run gate lives in `lib/agents/run-gate.ts`. AgentOS builds the action tools in `agent-builder/composio_apps.py`.
