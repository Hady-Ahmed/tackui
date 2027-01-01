# Apps

Apps is the searchable catalog of services that TackUI can connect through Composio. Open it from the chat account menu or Account settings. The catalog loads apps with Composio-managed OAuth. The provider shows its consent screen, and workspace approval can still be required.

The hosted homepage shows a rounded count and example app logos when Apps is
enabled. The count tile next to **Browse apps** represents the apps beyond the
featured examples. The hosted catalog included 158 managed OAuth apps when the
examples were added. The logos are bundled from the same `logos.composio.dev`
service used by the catalog. **Browse apps** opens
`/apps` on hosted TackUI. Visitors can search the catalog without an account.
Selecting **Connect** opens signup with a sign-in link for existing users.
Both paths return to the selected app under `/app/apps`, where the visitor
can connect their account. Signed-in visitors who open `/apps` go directly
to their workspace’s Apps page.

The public page reads the same cached managed OAuth catalog as the workspace
page. The authenticated Apps API supplies personal connection statuses and
supports connection management.

**Your apps** appears above **Explore apps** when you have saved connections. Choose **Manage** to disconnect an app or **Reconnect** when it needs you to sign in again. Search covers both sections. App logos load from Composio, with a letter tile for missing images.

Connect an account once and reuse it in builder agents that include that app. In the builder, open **Apps** and select the apps the agent needs. The picker shows connected apps first and searches the full catalog. Use **Selected only** to review the apps included in the agent. Authors can add an app before connecting their own account. The agent's recipe stores the app selection, and each run uses the runner’s personal connection.

If a required account is missing or disconnected, Chat shows the same setup checklist used for other agent requirements. **Connect** opens the matching app and returns to the original conversation after sign-in. The draft is available to retry. This applies to agents you create, shared builder agents, and builder agents installed from the catalog. Disconnecting an app from Apps removes the saved connection for that user.

Supported actions come from Composio and run with the permissions the connected account granted. The [agent builder](agent-builder.md#chat-tool-approvals) and [Mission Plan](missions.md#setting-up-a-mission) both let you set an app's permissions in bulk, set permissions for individual actions, and exclude actions. Both use the same personal connections.

## Enable Apps

Apps are optional. With `COMPOSIO_API_KEY` unset, chat, the agent builder, Missions, built-in tools, workspace MCP servers, and standalone OAuth connections such as Etsy still use their existing setup. An agent or Mission that already requires an App needs Apps enabled before it can run.

1. Create a dedicated Composio project for the deployment. Set its [OAuth callback identity verifier](https://docs.composio.dev/reference/api-reference/connected-accounts#callback-identity-verification) to `https://<tackui-host>/api/apps/callback`. Use the same public origin as `BETTER_AUTH_URL`.
2. Set `COMPOSIO_API_KEY` server side. Docker Compose forwards the value from its `.env` file to all three services. For separate deployments, use keys from the same project in the web app, the Mission worker when enabled, and AgentOS. The web app needs toolkit reads, auth configuration, and connected account management. The worker needs toolkit and connected account reads. AgentOS needs **Session management** read and write and **Session tool execution** write for builder chat and whole-app Mission discovery. For pinned Mission actions, it also needs **Tools** read and **Tool execution (Legacy)** write. If the AgentOS key only supports direct tool calls, replace it with a key from the same project that includes Session permissions before upgrading. Existing connected accounts continue to work. [Composio project key permissions](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions)
3. Deploy the updated services and apply migration 0047. Test sign-in and a read action on the deployment's public URL. Each user signs in to their own app account.

Composio holds and refreshes the provider credentials. TackUI keeps one verified account reference per user and app. The callback requires the signed-in TackUI user and completes Composio’s single-use verification before any connection is saved.

## Run boundary

When the builder configuration declares apps, `find_app_actions` passes one or more plain-language requests to [Composio Sessions search](https://docs.composio.dev/docs/sessions) and returns allowed action names and input schemas. For automatic actions, `run_app_action` executes the selected action through the same Session. For **Ask first** actions, search directs the model to the approval tool. Once approved, AgentOS opens a new Session for the same account, verifies the exact action, and executes the saved inputs.

The first lookup opens a Session bound to the user from the signed run token, the selected apps, and the exact accounts verified by the run gate. AgentOS disables in-session connection management, Instant accounts, workbench, and proxy execution. The Session ID stays in AgentOS and the run closes the Session when the stream ends. TackUI retains the chat thread and its history. The reserved `composio_accounts` context is stripped from browser input and excluded from chat events and history.

For a Mission, AgentOS binds explicitly selected actions to separate tools. Whole-app selections open a Composio Session scoped to the Mission owner's verified accounts and selected apps. AgentOS filters the search suggestions using the saved action permissions and loads each matching action's schema at the pinned version. Results specify whether to run the action or request approval. Mission actions execute through the versioned tool API so TackUI can pass the pinned version and the owner's verified account. The Mission worker rechecks the owner's connections on each cycle and before resuming an approval.

- Catalog, setup and disconnect routes live under `app/api/apps/`.
- The catalog client and personal connection references live in `lib/integrations/composio/`.
- The run gate lives in `lib/agents/run-gate.ts`. AgentOS builds the action tools in `agent-builder/composio_apps.py`.
