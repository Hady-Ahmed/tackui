# Changelog

All notable changes to this project will be documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- **Added: Automatic web search and saved citations in Chat.** Direct Chat models can search DuckDuckGo when a reply needs current information. Use the globe in the composer to turn search off or on across chats. Web and workspace knowledge citations open a Sources panel with the retrieved excerpt, and the citations are available when you reopen the reply.

- **Changed: Apply the hosted homepage design across public pages.** Pricing, Apps, Agent Catalog, Terms, and Privacy share the same navigation and light and dark palettes.
- **Changed: Refresh the TackUI logo.** Three stacked blue tiles appear on the homepage, in browser tabs, on Apple home screens, and in link previews.
- **Changed: Start with Chat on the TackUI homepage.** See an animated Shop analyst example, check supported database engines and knowledge base upload formats, explore example model providers and app integrations, and try sample workflows. Search the public Apps catalog and select **Connect** to sign in or create an account, then return to the selected app. The first-visit cookie notice sits at the bottom of the viewport, leaving the navigation visible.
- **Added: Try TackUI in a Sample shop.** Explore charts, SQL, and CSV, search a knowledge base, try a research-to-email workflow and image generation, try a daily store manager Mission, and explore Builder and Catalog without setting up an account or API key. Open the demo from the landing page or the signed-in account menu.
- **Fixed: Keep the sidebar button accessible on a first mobile visit.** Notices appear below the chat header.
- **Changed: Open Knowledge bases and Data sources from Workspace data.** The shortcut is available in both Chat and Missions.
- **Added: View generated images in Chat.** Supported image models and the GPT Image toolkit can return images you can preview and download from a saved conversation. Direct chats can send images to supported vision models.
- **Fixed: Enable Rerun query after the original query is saved.** The table, chart, and CSV remain available while the reply finishes.
- **Fixed: Keep query exports and expiry consistent with the result card.** CSV headers match the table labels, and assistant replies point to the card for the current expiry.
- **Added: Show data-source query details in Chat.** See how many rows were kept and which limit truncated the result. Open **Query details** to copy the SQL or download it when it exceeds 16 KB. The download expires with the saved result.
- **Added: Save larger data-source query results in Chat.** Ask for up to 500 rows and get one paged table, chart, and CSV from the same saved result. Reopen an expired result to see when the latest query ran and expired, or rerun the original query.
- **Added: Interactive bar and line charts for data-source agents.** Ask for a chart in Chat, draw a box to zoom on both axes, pan or toggle series, and download the current view as PNG or the returned table as CSV.
- **Fixed: Restore keyboard focus when closing a data-source guide.** Focus returns to the guide action on the source row after saving, clearing, or canceling.
- **Fixed: Connect PostgreSQL data sources with trusted TLS certificates.** AgentOS passes the CA bundle explicitly to the PostgreSQL driver.
- **Added: Connect workspace databases to builder agents.** Test a database connection, attach it under **Data sources**, and ask questions about the data the connection can read.
- **Added: Optional data source guides.** Document when to use a source, important tables and views, and definitions and caveats. Preview guides in the agent builder. Attached agents receive the latest guide at the start of each run.

- **Changed: Make provider headings easier to spot in the Direct chat model picker.** The current provider stays visible while you scroll its models.
- **Added: Free via OpenRouter in Agent Builder and Missions.** Choose it without a personal model API key. Missions retry automatically after the free limit resets, with a link to model setup so you can switch sooner.
- **Added: Free via OpenRouter for Direct chats.** When enabled by the deployment, users can send a message before adding an API key. The free option is also in the model picker for users with their own keys.
- **Added: Direct chats.** Select **Direct chats** above the agents to start a conversation with a model and see your direct chat history. Search the model picker by model name or provider. **New chat** starts a fresh conversation with the current selection. If a model needs an API key, add it in the composer and send the draft you already wrote. Your direct chat history is private to your account, and an open direct chat stays open when you switch workspaces.

- **Fixed: Show when a chat tool action was denied.** The tool details show the denial in the live chat and when reopening the conversation.
- **Added: Approval settings for builder chat.** Choose **Allow automatically** or **Ask first** for individual app actions, built-in tools, and MCP tools. Change permissions in bulk per app, toolkit, or MCP server in the builder and Mission Plan. Review pending calls in Chat.
- **Changed: Use Composio Sessions to find app actions in builder chat and Missions.** Chat runs actions through the same Session. Missions run actions at the saved app version with the owner's connection and approval rules. AgentOS's Composio key needs Session management and Session tool execution permissions.
- **Added: Use multiple Apps in Missions.** Add all actions in an app at once, manage their permissions together, and connect each app independently. New app actions run automatically by default.
- **Added: Find and connect apps from the Apps catalog.** Browse compact rows with app logos and manage connected apps at the top. The builder shows connected apps first and lets you search and select any supported app. Your connected accounts work across agents, including installed agents that ask you to connect a required app.
- **Fixed: Remove the stray vertical scrollbar from Admin settings tabs.**
  The tabs still scroll horizontally on narrow screens.
- **Fixed: Save separate keys for Azure OpenAI and Claude on Microsoft
  Foundry.** Each adapter uses its own entry in API keys & tokens, including
  agents created when the Azure key was shared.
- **Fixed: Recover from rejected model API keys in Chat and Missions.** Open
  API keys & tokens to replace the saved key, then retry the same Chat
  message or resume the paused Mission. Drafts and queued files stay in
  the composer when sending fails before the run starts.
- **Fixed: Show what failed and how to recover.** Catalog loading, OAuth,
  workspace actions, password reset, and checkout surface failures.
  Admin and knowledge upload errors use safe recovery instructions.
- **Security: Limit error telemetry to operational details.** Sentry receives
  sanitized stack locations and operation labels across the browser, server,
  Mission worker, and AgentOS. AgentOS stream errors identify the model
  adapter. Expected cancellations and rejected saved keys are excluded
  from error reporting, including reports from provider SDK integrations.

- **Fixed: Keep the New Mission Goal field’s focus ring visible.** The
  ring stays inside the field when the form scrolls.

- **Fixed: Wait for plan activation after checkout.** The return banner updates
  when the purchased workspace's plan is active, and the switcher updates without
  a page refresh.

- **Fixed: Return to the selected catalog agent after signup.** The listing is
  preserved through email verification and sign-in.

- **Changed: Rename API keys to API keys & tokens.** This page holds personal
  API keys and approved MCP tokens. Connections stays separate for account sign-ins.

- **Added: Platform-approved MCP servers for catalog publishing.** Platform
  admins curate approved endpoints. New catalog installs use these endpoints
  directly and the publish form explains when installers supply a personal
  token. Catalog cards preview requirements, and chat shows one checklist for
  missing keys, tokens, and account connections.

- **Changed: Manage MCP servers at the workspace level.** Workspace admins can
  add and test servers and see which tools they expose. Custom servers remain
  available to workspace agents. The builder shows saved workspace tokens and
  publishing flags any server that needs to be replaced or removed.

- **Added: Guided first-agent setup.** An empty workspace recommends the
  starter agent when the builder is available, with a catalog shortcut
  when there’s a listing you can install. Create a General Assistant from
  an editable preset and use the model picker to get and add your API key.

- **Changed: Make Admin Catalog easier to manage.** Save unpublished drafts,
  preview listing cards, and check endpoint reachability in Connection.
  Advanced holds plan limits and ordering. Unpublishing asks for confirmation,
  and Reports has its own view for workspace listings.

- **Changed: Make Admin toolkits easier to find and configure.** Search by
  name or capability, filter enabled toolkits, and see what setup each needs.
  Function names live in **Details**. Pending changes and the impact of
  disabling a toolkit are visible before saving.

- **Changed: Make Admin model setup easier to use.** Browse live model lists
  from supported providers, follow provider documentation, or enter a custom
  ID. Model tests explain missing server keys and show Passed or a failure reason.

- **Changed: Give platform user management its own tab.** The Users tab
  labels platform roles and confirms role changes and bans by account.

- **Changed: Put Knowledge bases next to Agents.** The sidebar shortcut opens
  the workspace library from the Agents area.

- **Changed: Return from API keys & tokens and Connections to Account settings.**
  Both pages show **Back to settings** when opened from Account settings.

- **Added: Account settings.** Edit your display name, see your sign-in email,
  and open API keys & tokens and Connections from one page. Workspace creation and
  billing now live in the workspace switcher.

- **Changed: Clarify workspace joins and permission changes.** After accepting
  an invitation, open the workspace from its confirmation. Members explains
  role permissions and asks before changing a role or removing someone.

- **Changed: Browse workspaces from Members.** The page opens on the active
  workspace. Use its workspace tabs to view rosters and send invitations
  while keeping your chat workspace active.

- **Changed: Put workspace switching and members in the sidebar.** The
  active workspace is visible above Chat and Missions. Members can open
  the roster without loading pending invitations. Owners and admins can
  invite directly from Members when the workspace supports it.

- **Changed: Clarify Etsy setup and connection status.** Register the Seller
  App before authorizing the shop. Connected shops show their name and status
  first, with credentials and OAuth details under Manage. HTTP callbacks
  explain the HTTPS requirement.

- **Changed: Keep your chat draft during agent setup.** Chat offers separate
  actions for missing keys and connections. Return to the same conversation
  with the message and attachments ready to send.

- **Changed: Make named webhooks the default mission trigger.** Etsy setup
  lives under Provider integrations. Triggers can be renamed while keeping
  the same webhook URL and credentials.

- **Changed: Clarify mission settings and permissions.** Timeline names work
  sessions and agent progress. Mission settings explains the schedule and
  includes early alerts. The tool picker labels bulk permission changes
  separately from search.

- **Changed: Make mission Timeline outcomes easier to scan.** Each cycle
  reads in order, and tool rows show their approval decision and result
  together. Technical details keeps the original calls and JSON available.

- **Changed: Preview mission images in place.** Click an image in Artifacts
  to open the full-size preview and download it from there.

- **Changed: Simplify mission activity and settings.** Chat shows
  a short activity status with a link to Timeline for tool details. Mission
  settings contains the check-in schedule and event triggers.

- **Changed: Make mission setup and progress easier to scan.** The goal and
  model come first, and Start mission stays visible. Chat shows task progress
  and the next scheduled check-in. The Plan tab opens with the task list, and
  automatic retries show a short notice with a link to Timeline.

- **Added: Lock knowledge on catalog installs.** Publishers can share
  documents and lock knowledge independently. Locked installs preserve
  their read-only documents or stay without a knowledge base.

- **Fixed: Keep catalog knowledge private by default.** Each listing
  needs explicit consent to copy its attached base on install or sync.
  Existing listings start private and previously delivered copies remain
  with installers.
- **Changed: Configure installed knowledge and simplify publishing.**
  Installers can switch to another workspace knowledge base when knowledge is unlocked. The
  publishing form labels the catalog title Listing name. Save changes
  is the only editor action that stays on screen during scrolling.

- **Changed: Publish and launch agents from the catalog flow.** Publish from
  the editor with a live card preview, then open the exact listing. Installed
  cards link to chat or to setup for the keys the agent requires.

- **Fixed: Close the agent editor in place.** A single Close editor control
  returns to the Agents list, and Back to chat still opens the original conversation.

- **Changed: Save knowledge base changes with the agent.** The builder has
  one picker with the selected base's document count and management link.
  Attaching, switching, or detaching saves with the rest of the agent's settings.

- **Changed: Edit your builder agents from chat.** The sidebar pencil opens
  the editor with a return link to the current conversation. Save changes
  in place, open chat separately, and manage documents in Knowledge bases.
  Tools and connectors start collapsed with selection counts.

- **Changed: Set up knowledge bases from one panel.** New bases open to
  the document list with one Add documents button and an upfront prompt
  when the embedding key is missing. Attach a builder agent and try it
  in chat from the same panel.

- **Fixed: Keep rejected attachment sends out of conversation history.**
  The draft stays available if the agent rejects the message before its run starts.

- **Added: Download images from their chat preview.** Open a saved image to
  download it with its filename.

- **Changed: Keep mobile attachments in one scrollable row.** The upload
  status stays beside a larger Cancel control.

- **Fixed: Show file-only messages without a blank text bubble.** Copy is
  available when a message includes text.

- **Added: Attach images, TXT files, and PDFs to chat messages.** The picker
  queues files locally and uploads on Send. Uploads can be cancelled and
  failures keep the draft. Private storage preserves sent attachments for
  chat history and expires files that never make it into a saved message.

- **Changed: Group consecutive tool calls and keep approval decisions in chat.**
  Three or more calls share an expandable summary. Assistant messages split
  the groups, and Approved or Denied stays visible when reopening a conversation.
  Denied decisions use a red circle with a slash.

- **Changed: Make tool activity easier to scan in chat.** Tool calls have a
  visible disclosure row, long results and arguments can expand in full,
  and AG-UI reasoning has its own violet disclosure.

- **Changed: Make it clearer who will reply in a fresh chat.** The welcome
  shows the selected agent and its tagline or description. The composer
  prompt has higher contrast in light mode.

- **Changed: Use a quieter loading state for saved conversations.** Opening
  a conversation shows a text status after 200 ms. The streaming cursor
  appears during live replies. Assistant message actions wait for history
  replay to finish.

- **Fixed: Remove the loading flash on New chat.** A fresh conversation
  opens directly to the composer.

- **Changed: Separate chat and Missions in the sidebar.** Browse or search
  all agents, find labeled links for creating agents and opening knowledge
  bases, and load older conversations in pages of 25. Conversation actions
  live in each row's menu.

- **Changed: Keep all agents accessible in the chat sidebar.** The list
  scrolls after three rows and remembers recently selected agents across
  reloads in the same browser.

- **Fixed: Make the chat sidebar scrollbar less obtrusive.** It uses a thin
  thumb and a transparent track in both themes.

- **Fixed: Deleting a Mission also clears its AgentOS history.** The Mission
  worker deletes the matching session and its runs. It retries if AgentOS is
  unavailable. Migration 0040 adds the cleanup queue.

- **Changed: Set up Missions with a model and selected tools.** Missions run
  their own configuration. Choose which functions can run automatically or
  require approval, review access in Plan, and opt into early alerts.
  Schedule, cycle and runtime controls remain available. Migration 0039
  removes the saved-agent reference and dollar reservation controls.

- **Fixed: Show Continue with SSO on OIDC-only installations.** The button is
  available on both sign-in and sign-up pages when OIDC is configured.

- **Fixed: Read live deployments through Railway’s public API.** The GitHub
  deploy workflow uses Railway’s supported status filter to compare the new
  commit with each running or sleeping service.

- **Fixed: Gate Railway deployments on TackUI’s CI.** The opt-in GitHub
  Actions workflow deploys the tested main commit after CI and Python CI
  pass. Dependabot check results no longer decide whether this workflow deploys.
  Any AgentOS rollout finishes first, then TackUI and the Mission worker can
  deploy in parallel.

- **Security: Check tenant destinations when connecting.** Hosted AG-UI
  requests, reachability checks, artifact URL fetches, and builder MCP
  connections validate public addresses at connection time. Self-hosters
  using private MCP servers set `ALLOW_PRIVATE_ENDPOINTS=true` on AgentOS
  as well as TackUI.

- **Fixed: Show Stripe Checkout prices in TackUI.** The pricing page and
  upgrade dialog show Stripe’s current offers, including the Team per-seat
  price.

- **Fixed: Preserve paid plans after a Stripe price change.** Configure legacy
  Price IDs to keep existing subscribers on their plans and eligible Pro
  subscribers able to upgrade to Team.

- **Fixed: Show the limits that apply after a payment lapse.** The account
  menu still offers access to the existing subscription for payment recovery.

- **Fixed: Save model and toolkit changes together in AgentOS.** Validation
  failure leaves both catalogs as they were.

- **Fixed: Recover confirmed builder and catalog writes after a lost response.**
  TackUI checks the saved component or config before rolling back local changes.

- **Fixed: Include the Mission worker's runtime dependencies in the Docker image.**

- **Fixed: Protect the last Team seat when invitations are accepted at the
  same time.** The other invitation stays pending when the workspace fills.

- **Security: Bind the Compose app port to loopback by default.** For an
  authenticated install that needs network access, set `APP_BIND_HOST` to
  the desired host interface.

- **Fixed: Keep the Compose Mission worker idle when Missions are disabled.**
  A configured worker waits for the app and AgentOS to be healthy before starting.

- **Fixed: Reuse Stripe Checkout when a workspace retries its first payment.**
  Changing plans or seat counts expires the previous payment link before
  creating a replacement.

- **Fixed: Apply SaaS limits when sending invitations or adding agents.**
  Full workspaces cannot send new invitations. With billing disabled,
  agent creation explains how to make room.

- **Fixed: Give the mobile Back to chat control a screen-reader label.**

- **Security: Exclude the AgentOS directory from web image builds**, including
  its local environment files and Python dependencies.

- **Fixed: Upgrade Pro to Team on the existing Stripe subscription.** Stripe
  shows the new seat count and price for confirmation. SaaS operators must
  set `STRIPE_PORTAL_UPGRADE_CONFIGURATION_ID` to enable this upgrade.

- **Fixed: Apply SaaS seat limits when Stripe is unavailable and when a
  Team subscription lapses.** Workspace membership already granted stays
  in place.

- **Security: End workspace access on membership removal.** Returning
  requests check membership and move stale sessions to an accessible
  workspace for the next request.

- **Fixed: Open knowledge bases when AgentOS is configured with a
  `postgres://` connection string.**

- **Fixed: Explain the verified email requirement on Invitations and let
  users retry a temporary load failure.** The account menu checks pending
  invitations for verified accounts.

- **Fixed: Preserve a workspace's replacement subscription when Stripe
  delivers an older subscription's cancellation.**

- **Fixed: Run Missions in source-built Docker Compose deployments.** The
  web app and worker use the same locally built image, with the shared Mission
  settings and AgentOS callback URL.

- **Pause Missions whose builder agent has gone missing.** Chat explains
  what to restore before resuming.

- **Make Mission event and approval setup clearer.** Plan includes an example
  webhook request, and the agent requests guarded tool approval through the
  actual tool call.

- **Keep read-only Etsy work out of Mission recovery reviews.** A spending
  pause after reading the shop or its listings can resume after you raise the
  limit. The Mission header also names recovery reviews and cycle usage.

- **Keep Mission check-in previews and schedules on the same clock.** The
  browser and worker now share timezone rules for check-ins and quiet hours.

- **Stop a Mission run when an approved tool has an uncertain outcome.**
  The agent waits for your recovery review before making another model request.

- **Recover from Mission failures safely.** Retry work on backoff when no
  external tool attempt was recorded. Review uncertain tool outcomes,
  repeated failures, and stalled work in Chat before the agent continues
  with your notes and its original inputs.

- **Take control of a Mission and hand it back.** Interrupt an active run,
  review the last checkpoint and activity, and leave notes for a fresh
  agent cycle when you return control.

- **Get important Mission updates between check-ins.** An agent can post an
  alert while it works. Alerts appear in Chat and flag the mission in the
  sidebar. Enable mission emails to get a link to the update.

- **Wake a Mission when an event arrives.** Add a generic webhook or a signed
  Etsy paid-order trigger in Plan. Events queue work between owner check-ins
  and follow the mission's quiet hours, minimum wake interval, and limits.

- **Set a spending limit per Mission.** Reserve owner-configured amounts
  before model requests and paid tool calls, including MCP. When the next
  reservation exceeds the limit, review and approve a higher limit in Plan.

- **Set tool permissions per Mission.** Choose which built-in and MCP tools
  can run automatically, require approval, or are denied, and set a default
  for unlisted tools. Review and edit permissions in Plan between runs.

- **Missions can recall past decisions, results and lessons.** Each mission
  keeps a searchable history across runs and brings relevant entries into
  the next cycle. Agents can search for other topics as they work.

- **Missions can keep working while a task needs your input or approval.**
  Review the open request in Chat while the agent handles independent tasks.
  A paused tool resumes with the decision for its original call.

- **Added autonomous task planning to Missions.** Agents can create tasks,
  revise priorities, track deadlines and dependencies, and explain why work
  was blocked or cancelled. Plan highlights the next ready task. Timeline
  records changes across work sessions.

- **Changed how recurring Missions work.** Daily and weekly schedules set
  when the agent reports to you in Chat. It can choose earlier work sessions
  and keep later follow-ups across a check-in. Plan shows both times,
  Timeline records background progress, and email updates include scheduled
  reports. Work starts immediately unless you defer the first run.
- **Fixed duplicate Timeline loads.** Opening Timeline while Chat loads
  recent activity now shares the same request and keeps Retry available
  if it fails.

- **Added daily and weekly Missions.** Schedule a builder agent in a local
  timezone, preview the first check-in, and edit its schedule and standing
  instructions from Plan. Recurring missions retain their working notes
  and decisions across check-ins. Etsy-connected agents have a shop review
  template. Existing missions keep their Until done behavior.
- **Fixed mission updates during a run.** A message sent while the agent is
  working now queues a follow-up after a successful report. The worker
  checks the latest cycle budget before pausing and includes the full
  user brief in future prompts.

- **Fixed: the account menu's Admin section is one Admin settings entry
  again (#638).** Models and Tools are tabs on `/admin` (#635), so listing
  them as separate avatar-menu entries duplicated the tab bar. The single
  entry opens `/admin`; the tabs handle the rest.

- **Changed: the admin page's Models & tools tab is now two tabs,
  Models and Tools (#635).** `/admin?tab=models` renders only the model
  providers and `/admin?tab=tools` only the toolkits, so neither list is
  buried under the other. Both tabs are the same mounted component —
  drafts and the unsaved-changes guard survive switching, and the single
  Save still writes both catalogs in one full-state replace. The builder's
  admin-only link opens the Models tab directly, the account menu has one
  Admin settings entry that opens `/admin`, and the empty-catalog copy
  names the tab to visit.

- **Fixed: Models & tools is now a real tab on the admin page (#634).**
  `/admin` is one surface with tabs — "Catalog & users" and the Models &
  tools surface (`/admin?tab=models`) — sharing the same header, gate and
  loading branch. The standalone `/admin/platform` page was folded into
  that tab. The account menu's Admin section and the builder's admin-only
  link open it directly. Models & tools used to be reachable only through an
  inline sentence link in the Admin settings header (or the builder
  form), so admins who didn't already know the page existed had no
  visible path.

- **Fixed: the admin Catalog's template list now renders as cards on
  phones, matching the agents list (#633).** Below `lg` the published
  templates switch from the squeezed six-column table to one card per
  template, with the same name, slug, endpoint, gate, status and row
  actions; desktop keeps the table. Both renderings share one action
  cluster, so the publish toggle's in-flight lock and labels can't drift.
  In the table, long slugs and endpoints no longer wrap the name, gate
  and actions onto extra lines: those columns stay on one line and the
  endpoint truncates (full URL on hover).

- **Fixed: the Models & tools toolkit warning now appears only while a
  saved-on toolkit is being disabled (#632).** The amber "Disabling this
  toolkit stops agents that use it" note was keyed on the draft checkbox,
  so it appeared when you enabled a toolkit and vanished when you
  disabled one. It now appears when a saved-on toolkit is unticked,
  stays through the unsaved change, and clears if you back out or save
  the disable.

- **Fixed: saving the Models & tools catalog now brings its confirmation
  into view (#631).** The Save bar is sticky at the bottom while the
  green "Catalog saved" notice (and the amber notes / red error) render
  at the top, so a save from deep in the catalog looked like it did
  nothing and the notice's 8s clock could expire before the admin
  scrolled up. The feedback block now scrolls in when it appears, and
  stays put when it's already visible.
- **Fixed: mission artifact metadata could expose secret-shaped keys.**
  Agent-supplied `save_artifact` metadata was returned verbatim by the
  Artifacts API and stored unredacted. Metadata now goes through the dossier
  state sanitizer before insert (redacting keys such as `api_key`, `token`,
  and `password`), and the public read path applies the same sanitizer so
  previously stored rows cannot leak them either.

- **Fixed: "Interrupt now" could be swallowed by a report that landed just
  before the interrupt.** If the agent had already stored a `wait` (or other)
  report when a steer was sent with Interrupt now, the interrupted cycle's
  report was reconciled on the next claim, putting the mission back on its
  original wake schedule and leaving the steer unread until then. A user
  stop/interrupt now discards that cycle's report and refuses late writes to
  it, so the mission immediately runs the steer in a new cycle.

- **Fixed: generated mission images could exceed Etsy's 1 MB upload
  budget.** The local `dalle` GPT Image toolkit now defaults to 1024×1024
  JPEG output instead of PNG, so a freshly generated square listing image is
  normally small enough to save and upload without the agent stalling on an
  "image is too large" blocker and asking the user to retry.

- **Fixed: mission Plan tab could stay stale after later cycles.** Every
  `mission_report` now requires the complete current `plan` and `state`
  (the callback route rejects a report missing either), and the cycle prompt
  plus tool schema instruct the agent to send updated step statuses — marking
  completed work done — instead of omitting the plan on later cycles. A done
  mission no longer keeps displaying its first-cycle "Blocked / To do" plan.

- **Added: live mission activity in Chat.** Active missions seed the newest
  timeline page and show a spinner with the worker's current activity
  (updated per thinking/tool/response step) plus recent tool and artifact
  events at the bottom of the Chat thread. Queued/waiting missions show their
  next scheduled cycle (or that they are starting as soon as a worker is
  free), and resolving a blocker immediately flips the Chat into that queued
  state. The header spinner follows the status while running.

- **Fixed: mission input blockers, sidebar attention, Plan tab, and launch
  parameters.** Input blockers accept both the canonical question fields
  (`key`/`label`/`type`/`options`) and the legacy model aliases
  (`id`/`question`/`single_choice`) when reading and resolving; select
  choices render as a radio list; an unreadable question list shows a reload
  notice instead of a misleading "Check again"; and the server refuses to
  resolve an input blocker with unreadable declared questions. Attached-tool
  blockers now read as a tool error with a Retry action, and the mission
  prompt/report schema documents the canonical question shape and says API
  failures on attached tools are not missing-tool blockers. The sidebar keeps
  its "Needs you" count and amber row/tile state for a blocked mission even
  after opening clears `needs_attention`, the composer is replaced by a
  blocker notice while a blocker is open so chat replies cannot silently sit
  queued, the Plan tab shows a goal/plan/decisions overview with plan
  progress, and the New Mission dialog moves cycle budget/timeout under
  Advanced settings and hides the internal minimum-wake guard.

- **Fixed: Etsy draft toolkit update endpoint and array form fields.**
  `update_listing` now calls
  `PATCH /v3/application/shops/{shop_id}/listings/{listing_id}`, and
  `tags`/`materials` are sent as comma-separated form values instead of
  repeated form keys, so all 13 tags persist on the Etsy draft.

- **Added: mission rename and delete from the header.** The mission title can
  be edited in place (the PATCH mirrors it to the mission thread), and Delete
  asks for confirmation before calling `DELETE /api/missions/:id`; deleting
  the active mission clears the sidebar selection and `?mission=` URL.
  Selecting a mission now stays in the URL so a refresh or OAuth return
  reopens it, and agent/new-chat/thread selection clears it.

- **Fixed: mission chat, review, and sidebar UX.** The Chat tab renders
  messages as markdown with `dir="auto"`, loads older history in 50-message
  pages while keeping scroll position, only auto-scrolls when the reader is
  near the bottom, and stays mounted (draft and scroll preserved) when
  switching to Plan/Artifacts/Timeline; those tabs now expose proper
  tablist/tabpanel wiring. Plan steps show human labels (Done, In progress,
  Blocked, To do). The Timeline tab pages older events on demand. The
  sidebar caps finished missions behind a "Show older" toggle (active and
  attention rows stay visible), collapsed tiles derive initials after the
  `Mission: ` prefix and keep the active tile, and only the active row is
  highlighted. Opening a mission clears `needs_attention` immediately, when
  a poll brings in attention-worthy state, and when a hidden tab becomes
  visible, without bumping `updated_at` or reordering the sidebar. The
  header offers top-up on terminal missions at 0 remaining so Reopen/Retry
  can work, hides Retry when the mission's agent was deleted, keeps
  Pause/Stop disabled with a pending label until the worker settles, and
  bases the "worker unavailable" warning on the detail's server-derived
  `leaseStaleAfterMs` rather than a hardcoded 90 s. The New Mission dialog
  gains a Cancel control on the empty picker, clearer cycle labels/helper
  copy, 15 s request timeouts (also on budget top-up), and clearer Etsy
  template wording; connection blockers show readable setup stages and
  permissions instead of raw keys.

- **Fixed: mission worker, API, and control hardening.** An unexpected
  preflight exception now pauses the claimed mission with reason `error` and
  releases its lease instead of stranding it until TTL recovery. Pending
  commands are superseded when a mission leaves the running plane (including
  `running → paused/blocked`), budget top-ups are monotonic, and a blocked
  transition writes the mission, blocker, message, and event atomically so a
  racing pause/stop cannot leave an orphan card. Gate-delivered secret
  values are scrubbed from every persisted report-derived field, while the
  non-secret `etsy_shop_id` carries redaction metadata that is stripped
  before the AG-UI wire; malformed custom approval events no longer erase a
  valid earlier one; resolved approval lookups query by cycle instead of a
  bounded event window; the corrective report retry keeps its lease when its
  timeout is truncated; an already-aborted shutdown signal never starts a
  run; malformed stored plans degrade to an empty plan; and mission JSON
  request bodies are capped at 256 KiB (413 when oversized). Mission
  threads are also filtered out of the runner's thread cache in SQL so they
  no longer leak into Conversations while `/api/missions` is loading or
  disabled.

- **Fixed: live image generation works with current OpenAI image models.**
  agno's stock `DalleTools` pins the retired `dall-e-3`/`dall-e-2` models and
  expects URL responses, so a live mission attaching `create_image` failed
  with HTTP 400. Local `agent-builder/toolkits/dalle.py` is scanned before
  agno's toolkits under the same `dalle` slug and `dalle_api_key` contract,
  calls GPT Image models, and returns a short-lived `agentos-asset://` URL
  that the mission `save_artifact` tool resolves in-process to base64. The
  model never handles the base64 body.

- **Fixed: mission chat updates appear immediately while blocked.** Sending a
  message to a blocked mission refreshed only the header, so the saved steer
  stayed invisible until leaving and reopening the mission; the blocked view
  also stopped polling, hiding external blocker resolutions. Refreshes now
  include new messages after the cursor and blocked missions keep polling.

- **Fixed: tool-gap resolver honors a function named in the capability.**
  A mission blocker asking for `create_image` was matched by the generic
  product word "image", so the resolver treated an attached Etsy toolkit's
  `upload_listing_image` as the requested tool, and after `DalleTools` was
  attached it reported "Several toolkits can provide this" instead of
  resolving. The resolver now matches exact snake_case function names in the
  capability text for both the agent snapshot and the catalog, falling back
  to fuzzy service/product matching only when no function is named. The
  blocked chat composer also says a message is saved until the blocker above
  is resolved.

- **Fixed: Etsy runs now use the stored shop id even after AG-UI JSON
  decoding.** Numeric-only credential strings are decoded to ints by the
  agent-builder's AG-UI context handler, so the delivered `etsy_shop_id` was
  dropped with a warning on every run (the toolkit only worked by falling
  back to an extra `/users/{user_id}/shops` lookup). `credentials.py` gained
  an opt-in integer coercion for identifier-shaped credentials, used by the
  Etsy toolkit's shop-id resolution.

- **Fixed: Etsy OAuth shop lookup with the current API response shape.**
  `GET /users/{user_id}/shops` now returns the shop object directly, and the
  callback's parser (plus the Etsy toolkit's fallback shop lookup) only
  accepted the older `{count, results:[...]}` wrapper, so connecting a live
  shop failed with "Etsy returned an unexpected shop response". Both shapes
  are accepted now, and an empty shop list produces a clear "no Etsy shop"
  error instead of the generic parse failure.

- **Changed: the connection layer is provider-agnostic.** Third-party OAuth
  connections now run through a provider adapter registry instead of Etsy
  branches spread across the store, routes, token broker, mission blockers,
  and UI. Each adapter owns its consent URL, code exchange, refresh call,
  account lookup, app-form mapping, run-time dep keys, and setup copy; the
  platform owns the encrypted store, single-use OAuth state, readiness
  gates, and the row-locked token broker. `GET /api/connections` returns
  every registered provider's public metadata plus the user's live
  connection, and `/app/connections` renders one card per provider from
  that payload. Existing Etsy behavior is unchanged: the same Seller App
  form, scopes, OAuth flow, `etsy_*` toolkit deps, and callback URL. The
  extension point is pinned by tests for registry dispatch, the Etsy form
  mapping, and a second provider rendered entirely from server metadata.
  Migration `0026` renames the store's Etsy-named columns
  (`keystring_encrypted`/`shop_id`/`shop_name` →
  `app_key_encrypted`/`account_id`/`account_name`) with data preserved.
  The callback's return URL now also carries `provider=<slug>` so the page
  can render provider-aware notices.

- **Added: the missions data foundation (internal; the worker, API, and UI
  follow in later changes).** Missions are long-lived background threads.
  This change adds their schema, state machine, wake/quiet-hours arithmetic,
  dossier memory, Postgres store, and crash-safe claim/lease recovery. No
  user-facing behavior changes yet.

- **Added: the missions worker (internal; the missions API and UI follow).**
  `npm run worker` starts a separate process that claims due missions, runs
  one bounded agent cycle on the mission's thread, applies the agent's report
  to the dossier, and schedules the next wake. It renews leases with
  heartbeats, recovers expired leases at boot and periodically, detects
  tool-approval pauses, applies stop/pause/interrupt commands, and drains
  in-flight cycles on shutdown. Requires `MISSION_CALLBACK_SECRET` (≥32
  bytes) and `MISSION_CALLBACK_BASE_URL`; the web app still boots without
  them. No user-facing behavior changes yet.

- **Added: the missions session API (internal; the missions UI follows).**
  Signed-in users can launch a mission on a builder agent, list and read
  their missions, steer/pause/resume/stop/reopen/retry, top up the cycle
  budget, and delete a mission with its thread. Idle-state actions apply
  synchronously; running missions use durable worker commands. Mission
  threads are refused by the chat runtime and the normal thread
  rename/delete routes. Per-user mission rate limits and
  `MISSION_ACTIVE_LIMIT` (default 5) bound creation; the API answers 503
  until `MISSION_CALLBACK_SECRET` is configured. No user-facing behavior
  changes yet.

- **Added: the missions UI shell.** The app sidebar now lists a user's
  missions (needs-attention first) with status, activity, next wake, agent,
  and cycle budget, and hides the section when missions are not configured.
  A new-mission dialog launches builder agents with goal, criteria,
  constraints, approval mode, budget, timeout, quiet hours, and email
  opt-in. The mission view shows the live header, latest report, and the
  curated chat thread; the composer steers (with an interrupt option),
  reopens a completed mission, and retries a failed one. Mission threads no
  longer appear as ordinary conversations. One combined poll keeps the
  header and chat fresh without re-reading history. The Plan, Artifacts,
  and Timeline tabs and the blocker cards follow in later changes.

- **Added: mission supervision tabs and budget top-up.** A mission now has
  Plan, Artifacts, and Timeline views. Plan shows the goal, success
  criteria, constraints, step statuses, and the dossier's decisions/notes;
  Artifacts lists saved names/ids until storage lands; Timeline seeds the
  newest events, groups them by cycle, and expands redacted, truncated
  tool payloads. The header offers a top-up when the cycle budget is close
  or exhausted, and a budget pause resumes atomically with the new cap.
  Paused/failed banners explain the state, and a running mission with a
  stale worker heartbeat shows "worker unavailable — retrying". The
  combined poll now refreshes timeline events with a forward-only event
  cursor alongside messages; blocker cards and artifact previews follow in
  later changes.

- **Added: mission blocker cards and the tool-gap resolver.** A blocked
  mission now renders its open blocker above the chat: an input form for the
  agent's questions, write-only credential fields for a missing key, a
  connection scaffold, or a tool card that names who can fix the gap and
  how. Input answers are queued as a user message in the same transaction,
  so the next cycle actually receives them. Resolving a blocker is
  synchronous and lease-free — the blocker and the `blocked → queued`
  transition commit together, with no worker command. The credential route
  saves the value encrypted first and resolves in a second transaction, so a
  failed resolve never discards a saved key; blank fields keep what is
  already stored. Tool gaps run through a deterministic resolver (attached
  tools, platform catalog health, org connectors, a small alias table)
  instead of asking the user to "contact an admin"; matching normalizes
  service names (version qualifiers included) and treats a whole attached
  toolkit as one, the connector re-check reads the agent's current
  requirements, a still-missing tool returns 409 with the current reason,
  and an unreadable catalog returns 503 rather than claiming the mission is
  fixed. Tool approvals and provider connections arrived in later changes.

- **Added: mission artifacts and private object storage.** Mission agents can
  now save generated images/files with the dispatcher-injected
  `save_artifact` tool. Bytes go to a private S3-compatible bucket (MinIO in
  the bundled compose stack, S3/R2 in production) and the metadata row links
  them to the mission and cycle. The Artifacts tab lists name, MIME, size,
  and cycle with inline previews for raster images and download links for
  everything else; the latest-report card links the artifacts a report
  claimed. Downloads are authenticated by session (owner-only) or the mission
  token and served from the app with `nosniff`/CSP hardening; the bucket key
  never reaches the browser. Uploads are SSRF-guarded, MIME-sniffed (SVG and
  HTML are refused), and capped at 25 MB each / 50 files / 500 MB per
  mission. Deleting a mission removes its artifact objects after the row
  commit.

- **Changed: the mission worker injects `save_artifact` alongside
  `mission_report`.** Both tools read the mission id and callback token from
  the live run dependencies at call time, so a resumed run reports with its
  own deps and the token is never captured in the tool object.

- **Added: per-user Etsy connections (BYO Seller App OAuth).** A user can
  save their own Etsy Seller App keystring/shared secret on
  `/app/connections`, connect their shop through PKCE OAuth, and let builder
  agents use the new Etsy toolkit (shop, taxonomy, draft listings, image
  upload, listing update). App credentials and tokens are encrypted at rest
  and write-only; the OAuth state is stored hashed and consumed atomically;
  a token broker refreshes under a row lock because Etsy rotates refresh
  tokens. Agents declare `requirements.tools[].connection`; the run gate
  resolves each provider once, delivers `etsy_keystring`,
  `etsy_shared_secret`, `etsy_access_token`, and `etsy_shop_id`, and turns a
  missing app, grant, or scope into a connection blocker card instead of a
  failed run. The credentials page no longer offers a dead key form for
  connection-backed toolkits; the builder shows a "Requires Etsy connection"
  badge. Etsy has no sandbox, so tests mock the API.

- **Changed: mission blocker cards now handle provider connections for
  real.** A `needs_connection` blocker shows the provider, setup stage, and
  required scopes, accepts the Seller App pair inline when it is missing,
  offers Connect account / Check again / Manage connections, and is
  auto-resolved by the OAuth callback. The generic resolve route is gated
  on live readiness (app → grant → scopes) and 409s with the stage-specific
  remedy rather than queueing a cycle the gate would block again.

- **Added: tool approvals and the first Etsy mission.** Missions in
  `ask_before_risky` mode now pause before risky writes. The dispatcher arms
  `publish_listing`, `delete_listing`, `update_inventory`, and
  `update_listing` with Agno confirmation; the worker records an unanswered
  call as a `waiting_approval` cycle and an approval card. Accept or deny
  resumes the same run with a trailing tool result (denial lets the model
  propose a safe alternative), re-runs the run gate, and charges budget
  once — never a second cycle. A protocol-level approval request, which has
  no call to resume, queues the decision as a user message for the next
  cycle. The new-mission dialog offers an Etsy drafts template when the
  selected builder agent has an Etsy connection: five drafted, illustrated
  listings, drafts only. A mocked end-to-end toolkit test covers five
  drafts, five image uploads, and one done report.

- **Added: mission email updates and production worker packaging.** Missions
  can email their owner on blocked, completed, failed, and system-paused
  transitions; the per-mission opt-in is available at creation and from the
  mission header. Sends are deduped by a unique `notification_sent` journal
  event (blocker id for a card, cycle id for terminal states), so retries and
  concurrent workers never send twice, and a user pause sends nothing. A
  mission whose agent was deleted now ends in `failed` (the plan's retryable
  terminal state) instead of pausing as a configuration error, which is the
  path that makes the failed email reachable. Emails are link-only and stay
  off when `RESEND_API_KEY` is unset. The worker now ships as an esbuild
  bundle in the production image, and Compose runs it as a `worker` service
  against the same database, secrets, and plan flags as the app. The README
  documents the mission stack and its environment.

- **Fixed: mission cycles now reach the backend on the mission's thread
  with the dossier prompt, and the worker injects its shared runner.**
  The worker calls `runner.run()` directly, bypassing the CopilotKit run
  handler that normally copies the input's messages/threadId/state onto
  the agent, so the executor now seeds the agent explicitly before
  dispatch. The worker also passes the shared `PostgresAgentRunner` to the
  executor; it previously omitted the required runner, so every claimed
  mission failed with "runMission requires a runner". Regression tests pin
  the dispatched thread/prompt and the runner wiring.

- **Fixed: AG-UI runs now emit state deltas.** The agent builder installed
  Agno without its `agui` extra, so every run logged `Failed to compute
  state delta: No module named 'jsonpatch'` and clients only ever saw the
  opening `STATE_SNAPSHOT`. Declaring the extra adds `jsonpatch` /
  `jsonpointer` and restores `STATE_DELTA` events.

- **Fixed: the agent builder's Connect key form scrolls into view when it
  opens (#629).** The card renders below the builder's actions, so on a
  long form clicking Connect could look like it did nothing. The form now
  scrolls in and focuses its first field; re-clicking Connect re-reveals
  it without losing a typed key.

- **Fixed: expanding a toolkit in the agent builder no longer selects all
  its tools (#628).** The chevron and the toolkit name now only show or
  hide the tool list; the toolkit checkbox and the individual tool rows
  are the selection controls, so exploring a toolkit can't change the
  agent's configuration.

- **Changed: turning "Shareable on publish" on now asks for confirmation
  (#627).** Enabling the switch can expose a private knowledge base's
  documents to future catalog installers, so it opens an ask that names
  the consequence; disabling it stops future copies and stays one
  click. Both `/knowledge` and the publish dialog share the copy.

- **Fixed: long knowledge-base document descriptions no longer cut off
  silently (#625).** The description clamps to two lines and offers
  Show more / Show less when it overflows, in both `/knowledge` and the
  builder's live Knowledge view. Short descriptions show no control.

- **Changed: the knowledge-base panel now labels its sections (#624).**
  "Add documents" heads the upload form and "Existing documents (N)" heads
  the document list, so the two halves stop reading as one long form. The
  empty state now points at the form above it (it said "below").

- **Fixed: knowledge-base row actions stay together in one group (#623).**
  Open, Rename and Delete no longer split across lines on desktop, and the
  doc/used-by counts moved onto the row's meta line so the right-hand
  controls fit beside the name. On phones the shareable toggle stacks above
  the intact action group.

- **Fixed: knowledge-base document rows on phones keep filenames readable
  (#622).** The name gets its own full-width line and the status chip, size,
  date and Delete wrap beneath it, instead of the name being squeezed into
  one fragment per line; from `sm` up the row stays on one line. Applies to
  both the `/knowledge` management page and the agent builder's live
  Knowledge view.

- **Changed: on phones, Enter on the on-screen keyboard now inserts a
  newline instead of sending the message (#621).** The send button still
  sends, and desktop keeps Enter-to-send with Shift+Enter for a newline.

- **Changed: the chat composer sits at its natural single-line height on
  phones (#620).** The add and send controls now share the textarea's row
  instead of occupying a second row, so an empty composer is ~56px tall
  instead of ~114px. It still grows with the message and scrolls internally
  at its existing max height; desktop is unchanged.

- **Fixed: the chat composer now stays fully on screen on phones, above the
  browser chrome and the on-screen keyboard (#617, #618).** The chat surface
  uses the dynamic viewport height, the document no longer scrolls (the
  message thread does), and the page declares
  `interactive-widget=resizes-content`, so tapping the composer no longer
  jumps the page to the top. Desktop and the textarea's existing
  grow-then-scroll behaviour are unchanged.

- **Fixed: the agent builder's Tools and Connectors pickers now show readable
  names at phone widths (#619).** A toolkit's key badge and Connect action
  wrap below its name instead of squeezing it out, connector names get their
  own line above the URL, and the section hints state how many tools and
  connectors are available. Desktop layout is unchanged.

- **Fixed: the admin user list and the invitations page no longer blank
  out after a successful role, ban, unban, accept or reject while the list
  reloads (#610).** The old rows stay on screen with a small "Refreshing…"
  indicator, a row-level busy state, and preserved scroll position and
  keyboard focus. The auth-disabled check now runs only on the first load.
  If that reload fails, the list keeps the previous rows and says
  "Couldn't refresh the list — the change was saved." instead of showing
  the action-failure message.

- **Fixed: the account menu and the workspace switcher now close on Escape
  and when keyboard focus leaves them, and their triggers expose the open
  state with `aria-expanded` (#606).** Escape returns focus to the trigger,
  so either popup can be dismissed without a pointer; with nested popups,
  Escape closes the inner one first. No API or config changes.

- **Fixed: the email-verification page and the login page's "Resend
  verification email" action treat a missing response as a failed request
  (#604).** The retry message appears in the message line, the button
  re-enables, and nothing claims the email was sent. Valid responses,
  returned server errors and genuine network failures behave exactly as
  before. No API or config changes.

- **Fixed: a network failure in the invite-member and new-workspace dialogs
  no longer leaves Escape and the backdrop locked until Cancel, and the org
  switcher now keeps its menu open with an inline error (#603).** A failed
  invite or create shows "Couldn't reach the server — please try again." in
  the dialog's error line and re-enables the form, so a retry still works.
  The switcher no longer closes before the switch request settles: it shows
  the transport copy (or the server's message) inside the open menu, closes
  only on success, and ignores a second click while a switch is pending. No
  API or config changes.

- **Fixed: a network failure while managing users no longer leaves the admin
  page's user list stuck on "Loading..." or makes the role, ban and unban
  actions fail silently (#603).** The list and actions now show "Couldn't
  reach the server — please try again." in the section's error banner, and
  the loading state clears on failure. A load that never succeeded no longer
  claims there are no users. A failed action leaves the table unchanged; a successful one
  still reloads it, and a retried action clears the stale banner. No API or
  config changes.

- **Fixed: a network failure on the invitations page no longer leaves it
  stuck on "Loading…", freezes an invitation's Accept/Reject buttons, or
  claims "No pending invitations" for a list that never loaded (#603).**
  Failed list loads, accepts and rejects now show "Couldn't reach the
  server — please try again." in the page's error banner, and the empty-list
  message appears only after a successful load. A retried action clears the
  stale banner, and returned server errors still show their own message.
  No API or config changes.

- **Fixed: the account menu's "Manage subscription" and "Sign out" items
  no longer drop keyboard focus while an action is in flight (#593).**
  Both stay focusable and keep their muted look, so a failed action can be
  retried with Enter instead of tabbing back through the page. The
  double-fire guard and the inline failure messages are unchanged.

- **Fixed: a network failure on the email-verification, forgot-password
  and reset-password pages now says so instead of leaving the form stuck
  (#597).** A failed request shows "Couldn't reach the server — please try
  again." in an inline error/message line, unlocks the button, and does
  not claim anything was sent or reset. Successful requests, the
  forgot-password confirmation and returned server errors behave as
  before. The forgot-password page gains the inline error line the message
  needs. No API or config changes.

- **Fixed: a chat run that fails after it starts because of a dead agent
  backend or an undecryptable stored credential now shows the
  author-actionable message instead of the generic "try again shortly"
  banner (#599).** The SSRF-guard backend failure ("This agent's backend
  isn't responding. The author may need to fix it.") and the credential
  failure (an admin must re-save the agent's JWT secret) reach the chat
  verbatim. Transient failures (connection refused/timeout, backend 5xx)
  keep the generic retry copy. No API or config changes.

- **Fixed: a network failure during sign-in or sign-up now says so instead
  of leaving the form stuck (#592).** The login page's email sign-in,
  resend-verification and social buttons, and the signup page's email and
  social buttons, catch a failed request, show "Couldn't reach the
  server — please try again." in the existing message line, and reset the
  busy state so the form is retryable. Successful sign-in, sign-up,
  verification prompts and returned server errors behave as before. No
  API or config changes.

- **Fixed: the account menu's subscription and sign-out actions no longer
  fail silently (#583).** A failed "Manage subscription" request — a
  network failure, an error response, or a response without a portal URL —
  now shows a retryable inline message under the items and leaves the menu
  open. Sign out handles both a transport failure and a returned client
  error the same way, staying put instead of navigating to a login page
  the user was not signed out of. Both actions ignore a second click while
  one is in flight. No API or config changes.

- **Fixed: the admin catalog's template list no longer lets unrelated
  form or row activity erase its load failure (#582).** A failed template
  load keeps its error and Retry through any open/close of the template
  form, and never renders the false "No templates yet" claim for a list
  that did not load. Refreshing the list after a successful row action no
  longer clears an open form's validation message, and both failures show
  together when both are live. No API or config changes.

- **Fixed: dismissing a dialog no longer navigates after its request
  completes (#578).** Closing the upgrade, new-workspace or invite
  (Manage seats) dialog while its request is in flight used to send the
  user to Stripe Checkout, `/app`, or the billing portal anyway when the
  response arrived. A completion that lands after the dialog closes is
  now ignored: the action still completes server-side, but the browser
  stays where it was. A workspace created this way appears on the next
  load. Cancel stays available in every dialog while the request runs.

- **Fixed: the invite dialog's success pane now has keyboard exits (#576).**
  After an invite went out, the pane kept only its confirmation banner —
  nothing focusable — so keyboard and screen-reader users could not close
  the dialog or invite anyone else without a page reload. It now offers
  **Invite another** (returns to a fresh form with the confirmation kept
  above it) and **Done** (closes), and initial focus lands on Done. The
  pane appears in every mode; a failed second invite keeps the earlier
  confirmation visible alongside the error. No API or config changes.

- **Fixed: the admin catalog's error band now covers transport failures
  (#549).** Creating or updating a template and the per-row publish /
  unpublish toggle no longer fail silently when the browser cannot reach
  the server — the section's error band shows the shared retry copy, the
  save button unlocks, and the form keeps its values. The toggle locks
  while a flip is in flight; a failed delete no longer leaves a stale band
  behind the next successful attempt; and a failed template-list fetch
  clears its loading state, offers a Retry, and never claims "No
  templates yet". No API or config changes.

- **Changed: Escape now dismisses the invite, upgrade and new-workspace
  dialogs, like the publish and builder-update dialogs (#563).** Escape
  and a backdrop click both close them; both lock while an invite,
  checkout, workspace-create or Manage seats round-trip is in flight,
  leaving Cancel as the explicit exit.

- **Fixed: an at-cap invite dialog keeps a way out and a way to add
  seats (#551).** When an org has used its last Team seat, the dialog
  used to replace its whole form — Cancel included — with the amber cap
  banner, leaving keyboard and screen-reader users inside a dialog with
  nothing focusable. The pane now keeps the banner plus Cancel and a
  **Manage seats** button that opens the Stripe Customer Portal (`POST
  /api/billing/portal`), shows a friendly retryable error if it can't
  open, and keeps the button enabled for a retry. Initial focus lands on
  Cancel; self-host workspaces (unlimited seats) still show the normal
  invite form.

- **Fixed: the knowledge-base delete confirm no longer shows two Cancel
  buttons when its usage check fails (#545).** The load-error pane
  rendered a small inline Cancel next to Retry alongside the footer
  Cancel every pane carries; the footer stays the dialog's single close
  affordance and the inline copy is gone. Retry and the error message
  are unchanged.

- **Fixed: a hostile thrown value can no longer break the error screens
  themselves (#557).** The render and global-error boundaries read
  `stack` and `digest` off the thrown error to build their log line, and
  the dev render shows `message` — a throwing getter on any of them used
  to throw out of the boundary's effect or render, taking the fallback
  screen down with the failure. Each read is now guarded: a hostile
  field degrades to an `[unrenderable …]` marker while the rest of the
  log line and the fallback screen render exactly as before.

- **Fixed: the invite dialog's success banner now names the recipient it
  emailed ("Invitation sent to ada@x.dev") instead of the "the invitee"
  placeholder, and closing and reopening the dialog presents a fresh
  form — the stale banner used to replace the form, blocking a second
  invite until a page reload (#539).**

- **Fixed: a network failure during a catalog template delete now says
  so instead of silently doing nothing (#529).** The platform-admin
  delete's confirmed round-trip had no transport-failure handling:
  offline or a dropped connection just re-enabled the confirm dialog —
  the delete hadn't run and nothing said why. The failure now lands on
  the section's error band ("Couldn't reach the server — please try
  again.") behind the dismissed dialog, like every other delete on the
  page, and the delete can be retried.

- **Fixed: an org admin deleting a member's published agent now sees
  the installer blast radius before confirming (#502).** The delete
  confirm's warning that installed copies will be removed ("their
  agents stop … nothing can restore them") rides the publish-state
  read, which answered only for the agent's author — an admin deleting
  someone else's published work got a plain confirm with no word that
  installing workspaces are about to lose the agent. The read now
  answers for org managers — the same set that can already delete the
  row; plain members and outsiders are still denied.

- **Fixed: installing a catalog listing while its author deletes it can
  no longer mint a permanently paused copy (#499).** The install checked
  the listing's state before starting; an author-delete cascade in that
  gap flipped the listing behind an install that had not yet landed,
  leaving the fresh copy paused forever behind a listing no one can ever
  re-publish. The install now re-verifies the listing inside its insert
  transaction and refuses with the existing "no longer available" error.

- **Fixed: deleting a builder agent can no longer hit a foreign
  workspace's catalog listing under a cross-org agent-id collision
  (#498).** Both author-delete cascades resolved the listing globally by
  source agent id while agent ids are only unique per org — the window
  the publish routes already re-proof against, wider since the delete
  tombstone (#497) made a wrongly-hit listing's installs permanently
  removed. Both cascades now re-proof the listing's org like the
  publish routes; a mismatch reads as no-listing — the unpublish and
  tombstone stamp are skipped and only the local delete proceeds.

- **Added: cancelling a Stripe checkout now says so on return (#519).**
  Backing out of the upgrade payment dropped the user back into the
  workspace in silence, leaving "did I get charged?" unanswered — it
  hadn't. `/app?upgrade_cancelled=1` now shows a dismissible banner
  confirming no charge happened and the upgrade remains available (no
  tier is named — nothing was purchased), stacked with the other
  viewport notices like the checkout-success banner.

- **Fixed: the cookie notice and the post-checkout upgrade banner no
  longer overlap (#512).** Both notices pinned the same top-center
  viewport spot, so a first-session SaaS visit landing straight from
  Stripe checkout had the paid-upgrade confirmation hidden behind the
  cookie notice. Viewport notices now render through one shared stack
  that lays live notices out in a column — each keeps its own card,
  dismissal, and the top-center placement above the composer (#480),
  and no notice covers another.

- **Changed: the app's last native `confirm()` dialogs are replaced with
  the styled confirm (#518).** Eight deletes still on the browser's raw
  chrome — sidebar conversation, API key, connector, knowledge-base
  documents (both surfaces), catalog template, and the catalog takedown
  asks (queue and card) — now render the shared styled dialog, copy
  unchanged: real Cancel/Delete buttons, Escape and backdrop dismiss =
  cancel, buttons locking while the delete is in flight. Browser
  confirm-suppression ("prevent this page from creating additional
  dialogs") can no longer silently no-op a delete.

- **Changed: the app's dialogs now manage keyboard focus (#503, #526,
  #527, #539).** Every aria-modal dialog — the delete confirms; the
  publish/unpublish, update, catalog report, knowledge-base delete,
  invite, upgrade, and new-workspace dialogs — opens
  with focus on a sensible control (first field on forms, Cancel on
  confirms), traps Tab inside
  instead of letting it reach the background page, and returns focus
  to the opener on close; the last three also gain the dialog role
  itself. Escape dismisses
  the publish/unpublish and update dialogs like a backdrop click
  (locked mid-round-trip); the catalog report and knowledge-base
  delete dialogs stay backdrop-only.

- **Changed: server error/warn logs now include `Error.cause` chains
  (#520, #524, #542).** `logError`/`logWarn` walk the thrown value's cause
  chain (bounded to five levels, cycle-safe) and log each level's
  `Name: message` in a `causeChain` field plus the deepest level's stack
  in `causeStack`. The fields are additive: a thrown value without a
  cause logs exactly as before — but a wrapped failure's root cause
  (driver message, constraint name, upstream status) now lands in the
  same log line as the symptom, and a hostile value — a cause or the
  thrown value itself — degrades to an `[unrenderable cause]` /
  `[unrenderable error]` / `[cause unreadable]` marker instead of
  throwing.

- **Fixed: the builder form's edit-panel delete now asks through the
  same styled dialog as the /agents row action (#501).** The "Delete
  agent" button no longer pops the browser's native `confirm()` chrome
  on its second surface: real Cancel/Delete buttons, Escape and
  backdrop dismiss = cancel, and the buttons lock while the delete is
  in flight — the row action's dialog, now extracted to a shared
  component both surfaces render. The confirm copy stays
  single-sourced, so the live-listing Removed-tombstone warning appears
  here too.

- **Fixed: the marketing /catalog page and the landing's catalog
  section no longer promise "No endpoints, no config" (#504).** The
  clause sat above cards that show what each agent needs —
  builder-origin listings run on the installer's own model key, gated
  by a 402 banner before the first run succeeds. The header, its SEO
  description, and the landing copy now point at the per-card hints
  with the wording the in-app header already uses.

- **Security: POSTs to the anonymous Sentry tunnel relay are now under
  the same per-IP flood cap as /api/* (#494).** The /sentry-tunnel
  cookie-gate bypass restored browser telemetry but left the endpoint
  with no rate control — any anonymous client could make the server
  forward arbitrary POST bodies to Sentry's ingest. Tunnel POSTs now
  share the `globalIp` flood bucket (300/min, `GLOBAL_IP_RATE_MAX`-
  overridable): an attacker burning tunnel quota also burns its API
  quota, and batched SDK telemetry is nowhere near the cap. The
  auth-free bypass stands; non-POST methods are uncounted.

- **Fixed: paying for an upgrade at Stripe checkout now lands on a
  visible success confirmation (#482).** The checkout redirect carried
  the chosen plan back to /app as a `?upgraded=` param that nothing
  read — the user who had just paid saw a silent workspace while the
  plan badge waited for the webhook (which races the landing page and
  can lag). A small dismissible banner now acknowledges the upgrade on
  landing, naming the tier when known, with a refresh hint in case the
  plan badge hasn't caught up yet.

- **Fixed: the chat run-failure banner no longer tells the user to retry
  a permanently broken agent (#490).** A message to an agent whose
  registered endpoint doesn't resolve (dead URL, DNS failure) failed the
  SSRF guard but surfaced the generic "Agent failed to respond — try
  again shortly." — copy that can't help when the backend is
  misconfigured or gone. Guard rejections at run time now surface
  "This agent's backend isn't responding. The author may need to fix
  it." (the raw guard reason never leaves the server), and the
  undecryptable-credential run failure — which already had honest copy
  that the generic banner silently swallowed — now reaches the chat too.
  Transient failures keep the try-again copy.

- **Fixed: the members page shows a single role indicator per row
  (#491).** Each member row on /app/members used to render a static
  role pill next to the role dropdown, so a manager reading a row saw
  "Member Member Remove". The row now shows the role select for
  viewers who can change the role and the static badge otherwise
  (read-only viewers, self rows, owner rows seen by non-owner
  managers).

- **Fixed: the builder's Tools rows no longer stack tool names
  vertically on phone-width screens (#483).** The toolkit header's
  count + key badge + expand chevron squeezed the name span into a
  one-character-per-line letter stack; the toolkit and tool-name spans
  now ellipsize (truncate) instead — visual only, the full label stays
  in the DOM for screen readers.

- **Fixed: the knowledge-base detail panel no longer shows the raw
  storage key as its subtitle (#486).** Opening a KB on /knowledge
  printed the internal `kb-…` key under the title — meaningless to a
  first-time user and read as a leak of internal identifiers. The
  subtitle now shows the created date (rendered exactly as the list
  rows do) plus a labeled "Storage key" hover tooltip that carries the
  raw value for support copy-paste.

- **Fixed: the knowledge-base upload key-gate banner now links "Manage
  keys →" straight to /app/credentials, matching the chat banner
  (#485).** Uploading a document without the embedding provider's key
  showed the route's red copy as plain text — "connect one in API keys"
  was unclickable while the parallel 402 requirements banner in chat
  already linked the fix. The upload 400 now carries the structured
  `KB_EMBEDDING_KEY_MISSING` code, and both upload surfaces (the
  /knowledge page and the builder form's knowledge panel) pair the copy
  with the same link; every other upload error stays plain.

- **Fixed: the in-app catalog header no longer promises "No
  configuration needed" (#487).** The one-click subtitle now points at
  the per-card requirement hints — "…Cards show what they need to run."
  — which builder-published listings carry (e.g. "Runs with your own
  OpenAI key."), instead of a blanket promise a first-run key gate
  contradicts.

- **Fixed: agent deletion now asks through the app's styled confirm
  dialog instead of a raw browser `confirm()` — and, when the agent is
  published, tells the author what happens to installers' copies
  (#484).** The row's Delete/Remove opens the same styled dialog the
  unpublish flow uses (real Cancel/Delete buttons, Escape and backdrop
  dismiss = cancel), rendering the single-sourced confirm copy. When
  the row's publish-state read answers a live listing, the copy
  discloses the blast radius in #481's terms — the listing is
  unpublished and every installer's copy lands in the Removed state
  (their agents stop; past conversations stay viewable) — instead of
  the stale "their agents pause" line.

- **Fixed: agents installed from a catalog listing whose author deleted
  the agent now show Removed and refuse runs honestly, instead of
  promising the listing may come back (#481).** An author's agent delete
  auto-unpublished the listing but left every installer's copy in the
  recoverable "Paused — it may come back" state forever — yet no author
  exists to ever re-publish. Both delete paths now also stamp the
  installed copies `template_deleted_at` in the same transaction (the
  platform-template-delete machinery), landing them in the existing
  Removed state: gray chip, past chats stay viewable, runs answer 410.
  The plain unpublish (and every reversible takedown authority) is
  unchanged — its installs still pause and resume.

- **Fixed: the cookie notice no longer covers the chat composer (#480).**
  The first-visit notice rendered bottom-center — exactly where the chat
  composer sits — and intercepted the first click a new user attempted on
  the product's core surface. It now renders top-center of the viewport;
  the notice text, OK dismiss, and per-browser dismissal persistence are
  unchanged.
- **Fixed: browser-side Sentry telemetry works again (#479).** Every page
  fired two `405` console errors instead of envelopes reaching Sentry: the
  Sentry tunnel's envelope POSTs are sent without cookies by design, so
  the cookie gate redirected them to `/login`, which rejects POST.
  `POST /sentry-tunnel` now bypasses that gate and reaches Sentry on every
  deployment — no more console errors, and client-side error/perf events
  actually arrive. Self-hosters who don't set `NEXT_PUBLIC_SENTRY_DSN` are
  unaffected (client Sentry stays off).
- **Fixed: `npm run test` no longer prints the Vite `configLoader:
  'native'` CJS warning (#464).** The suite config now loads as ESM
  (`vitest.config.mjs`), ahead of the future Vite major that would have
  made the old load path the default.
- **Fixed: a refused merge confirm now clears the update dialog's stale
  checkbox (#470).** After the confirm-time re-check refuses the flagged
  sync locally — or a state-block 409 refuses it at the route — the row
  behind the dialog refreshes too (no toast: nothing synced), so a
  checkbox that is no longer offered disappears instead of lingering
  unchecked under the refusal copy. Success and retryable-failure paths
  are unchanged.
- **Fixed: the update dialog now re-checks the merge option at confirm
  time (#463).** The checkbox rode the listing snapshot from when the
  dialog opened, while the sync's fail-closed embedder gate (#450)
  verifies contracts at sync time — a snapshot drifting in between could
  turn a confirmed, flagged sync into a refused one. A checked confirm
  now re-reads the listing first; if the merge is no longer offered,
  nothing is sent, the box unchecks, and the retry syncs without it. A
  state-block refusal that still reaches the route unchecks the box
  too, so the retry converges; the route's 409 remains the backstop for
  hand-built requests.
- **Security: publishing an installed copy is now refused (#457).** A
  direct API caller could re-publish their installed copy of a catalog
  agent as their own listing — minting a live listing that carried the
  original author's recipe outside the author's governance (their
  unpublish couldn't reach it, and the copy's sync lineage re-rooted).
  The publish route now refuses installed copies (400
  `AGENT_BUILDER_MANAGED`), completing the #442 seal: an installed
  recipe stays governed by its original author, and the
  installer-initiated sync route remains the copy's only update
  channel. The /agents UI never offered Publish on an installed copy,
  so no interface changes.
- **Fixed: the builder sync's author-documents merge now refuses closed
  when either side's embedding contract can't be verified (#450).** A
  hand-built merge request (or a snapshot drift since the dialog opened)
  could previously merge two knowledge bases whose embedders couldn't be
  compared — the mixed-embedder corruption the gate exists to prevent.
  Either unknown contract now answers its own 409 refusal, same shape as
  a known mismatch; nothing merges unverified, and the sync lands
  untouched when the box is unchecked.
- **Changed: the builder install "Update available" badge now fires on
  real config versions, not on any author edit (#446).** Renaming or
  re-describing a published agent no longer badges its installers — and
  no longer lets a sync publish a content-identical version. The badge
  appears only when a new config version was published: instructions,
  model, tools, connectors, or a knowledge-base switch. Existing
  installs stay badge-free until their author's next publish, then sync
  as usual; nothing to do on upgrade.
- **Security: builder installs are now sealed at the API layer, not just
  the UI (#442).** A direct API caller could read and edit an installed
  copy's recipe — the installer is the copy row's author, so the builder
  routes' author-only gate passed them. Both builder routes now refuse
  installed copies (400 `AGENT_BUILDER_MANAGED`): the listing's sync
  stays the only config writer, and removal via the agents page still
  works. Agent reads also omit installed copies' instructions for every
  viewer; author originals keep their edit-form prefill.
- **Security: builder listing routes are org-scoped against agent-id
  collisions (#439).** Agent ids are server-generated random hex, but
  the composite `(id, org_id)` key permits the same id in two orgs, and
  the publish/sync routes resolved catalog listings globally by source
  agent id. Under a collision the routes now answer their honest "no
  listing" / "no update" posture for the caller's own org, and a
  foreign-org listing's name or slug can no longer surface. A
  platform-admin takedown from an org holding a twin of the addressed
  id is denied 404 until the collision is resolved; from an org
  holding no twin, takedowns are unchanged. Same-org authors and
  installers see no change.
- **Added: an optional author-documents merge on the builder sync
  (#436).** The #435 update dialog gains an opt-in checkbox (unchecked
  by default, shown only when both sides carry knowledge contracts)
  that makes the sync pull the author's current corpus into the
  installer's own — adds-only, deduped by derived `content_hash`,
  `linked_to` never re-pointed, nothing the installer owns removed. A
  mismatched embedder contract refuses before any row copies. The
  merge runs before any sync write: a failure answers 503 with nothing
  landed. Service + web deploy together.
- **Added: an "Update available" badge and sealed-safe sync dialog for
  builder installs (#435).** When the author's agent is newer than an
  installed copy, the installer's /agents row shows a green badge
  opening a dialog with the structural delta only — model old→new,
  tools added/removed by name, an instructions-updated flag (never the
  text), credential needs with a Manage keys link, and the line that
  conversations and the knowledge base stay yours. Confirm syncs via
  the #434 route: 200 closes with "Your copy is up to date."; a
  mid-air conflict offers a retry, while state blocks (paused listing,
  unavailable model) surface their own actionable copy.
- **Added: installer-initiated config sync for builder installs
  (#434).** An installed copy's sealed recipe can now pull the author's
  current config as a new VERSION via `POST
  /api/agents/builder/[id]/sync` — the agent row and component id never
  change, so threads and the copy's own knowledge block survive
  (knowledge never transplants: the copy keeps its own corpus ref and
  embedder contract, byte-identical). Gates: the installer-author only,
  builder installs only, source alive + listing live, model-gone → 409
  asking the author to update the listing, up-to-date → 200 no-op.
  Detection rides the agent read path (`builderUpdateAvailable`), so
  the UI can badge without a round-trip. Never automatic — the route is
  the only sync writer.
- **Changed: the catalog's install promise says "your own copy," not
  "editable copy" (#433).** Builder installs are sealed recipes — the
  installer owns the runtime (their keys, threads, corpus copy when
  the listing carries one); the recipe stays the author's, config
  locked. The marketing catalog card and the publish dialog now say
  so, and the publish dialog adds that unpublishing pauses installed
  copies until republish.
- **Fixed: the catalog pause copy no longer names "the curator"
  (#432).** The same unpublished state is reached by the author's own
  unpublish, the auto-unpublish when the author deletes their agent,
  org-admin governance, and platform takedown — the installer's row
  cannot tell them apart, so the sidebar chip, the run refusal, and
  every paused-row hint are actor-neutral ("this listing is currently
  unpublished — it may come back"). Deleting an agent whose listing is
  live now warns in the confirm that the listing goes down and
  installers pause, when the #414 publish-state read says it is live.
- **Added: published builder listings can be edited without
  unpublishing (#431).** The publish dialog's published pane gains
  "Edit listing": the author updates a live catalog listing's card copy
  (name, tagline, description, icon) in place — the listing stays live,
  its public link is unchanged, and installed workspaces never pause.
  The agent's own name and description are untouched.
- **Added: catalog moderation (#415).** Any member can report a
  builder-origin catalog listing from its card (reason presets +
  optional note). Reports land in a platform-admin open queue with
  dismiss and "Takedown listing" actions; takedowns call the same
  reversible unpublish the author and org admins already have, and a
  takedown resolves its listing's open reports. Reports never reopen
  on re-publish. Installed copies are never touched — they keep their
  copy and pause until re-publication.
- **Added: publish + catalog UI (#414).** Author-owned builder rows on
  /agents gain Publish…/Published/Unpublish opening a publish dialog —
  prefilled card copy, a "by \<you\> · \<org\>" preview, and a KB
  section with the owner's "Shareable on publish" toggle
  (revert-on-failure) or a read-only owner line. The catalog browse
  list now includes active builder listings with server-derived
  attribution (`?all=1` stays platform-only); builder cards add the
  owned-copy framing and the live three-state knowledge preview
  (in-app), and /knowledge rows gain the shareable toggle (owner +
  org admins).
- **Added: builder-origin catalog listings install as owned copies
  (#412).** The install endpoint branches on the listing's origin: it
  snapshots the author's agent into a fresh installer-owned component
  at install moment — never a managed reference, never re-synced. A
  repeat call answers "already installed"; a lost race unwinds to
  exactly one copy; mid-flight failures compensate away. Knowledge
  resolves at install time: copy a shareable source corpus, install an
  empty same-named KB when it isn't, or install without; the ref
  always points at the installer's corpus. `GET /api/catalog/[id]`
  previews the live knowledge state.
- **Added: the AgentOS service can row-copy a knowledge corpus (#413).**
  `POST /platform/knowledge/copy` duplicates an existing corpus's
  documents and embeddings under a new name in one transaction — no
  re-embedding, no re-chunking — the service half of the install-time
  knowledge copies. Missing source 404, existing target 409,
  `source == target` 422, failures leave nothing behind. Concurrent
  writers into one target serialize on an advisory lock (copies and
  uploads alike) instead of silently merging, and a wedged holder fails
  the copy with a retryable 503 after a bounded wait. A pathological
  source's orphan vector rows are skipped and reported (`dropped`).
- **Added: builder agents can be published to the catalog (#416).** The
  author publishes their builder agent as a listing that live-tracks
  their edits; installing it (when the install flow ships) grants a
  sealed copy — the installer owns their corpus copy (when the listing
  carries one), keys, and threads while the recipe stays the author's
  — never a managed reference. Unpublishing is reversible
  (author, platform admin, or authoring-org admins); deleting the
  source agent unpublishes its listing. Knowledge bases gain a
  "shareable on publish" flag (KB owner or org admins) deciding whether
  installers get the documents. Builder listings surface in the
  catalog and install as owned copies; the migration is additive.
- **Fixed: the builder form's knowledge section no longer flashes the previous
  knowledge base's document list under the newly attached one (#390).** When a
  switch or detach landed but its follow-up attachment read failed, a
  document-list fetch in flight from before the mutation could park the old
  corpus's rows behind the section's error banner, and the banner's Retry
  re-revealed them under the new attachment — where a delete click targeted
  the new KB with an old row's content id. Retry now re-syncs the section:
  the re-read's answer wipes the parked list and reloads the documents for
  the (possibly new) attachment.
- **Changed: the knowledge-base delete confirm states the re-check
  guarantee in its copy (#396) — "Every agent is re-checked at deletion
  time, so nothing that still uses this knowledge base is missed." The
  dialog still lists the agents the usage scan finds, with the promise
  rather than the list carrying the assurance that the deletion
  detaches everything using the knowledge base.**
- **Fixed: deleting a knowledge base no longer strands a live config ref
  in the detach crash window (#382).** The delete cascade's used-by scan
  trusted the local snapshot's knowledge contract to narrow its
  candidates — but detach writes that contract-less snapshot BEFORE the
  ref-less config publish, so a crash between the two (or a publish
  failure whose compensating revert also fails) leaves an agent whose
  config still names the corpus with no local contract. That agent never
  entered the scan, and the delete removed the KB row and its documents
  under the still-live ref. The cascade now scans every builder agent in
  the org (one config read each) and lets the config ref alone decide;
  the detail page's used-by count keeps the narrowed scan — the
  crash-window agent already runs degraded with no retrieval, so an
  understated count is the accepted cost.
- **Fixed: a zero-edit "Save changes" on a builder agent no longer
  publishes a content-identical config version (#388).** The edit form
  prefills the agent's instructions from the stored config, and the save
  payload carried them unchanged on every save — the service treats any
  config field in the patch as a change and published a new version even
  though nothing differed (spotted publishing versions 3 and 4 back to
  back in live testing). The payload now elides instructions that match
  the stored ones: an untouched save sends nothing at all, the form just
  navigates to chat as its label already promised, and a real edit still
  publishes exactly one version.
- **Fixed: the agent builder's knowledge live view no longer offers
  changes it can't make (#384).** An agent author who attaches a
  knowledge base owned by someone else sees its document list read-only
  with a note explaining that only the owner and org admins can change
  it — instead of upload and delete controls that always failed. The
  knowledge routes' 403 says the same thing now, naming who can curate
  and pointing to the owner or an org admin, instead of a bare
  "Forbidden".
- **Fixed: stale knowledge-base state around the builder's picker and the
  /knowledge delete dialog (#385).** A document-list fetch left in flight
  by a switch or detach can no longer overwrite the new knowledge base's
  list with the previous one's documents, the picker disables while an
  upload runs so a multi-file batch can't be redirected to another
  knowledge base mid-drain, and a failed delete on /knowledge re-checks
  its attached-agent list in place instead of keeping the pre-attempt
  blast radius until close/reopen.
- **Added: the Knowledge bases management page at `/knowledge` (#377).**
  Create, rename, and delete knowledge bases — deleting lists every
  attached agent and detaches them all in one all-or-nothing step — and
  curate documents (files, pasted text, or web pages) without opening an
  agent. The list shows document and usage counts; a count that fails
  to load renders "—" with a retry chip, its failure reason visible
  rather than hover-only (#567). The owner and org admins manage it,
  everyone can view. Reached from the "Knowledge bases" sidebar link or
  the agent builder's Knowledge section.
- **Changed: the agent builder's Knowledge section is a knowledge-base
  picker with a live view of the attached KB (#376).** The form
  attaches / switches / detaches one of the org's knowledge bases
  instead of uploading against the agent; documents are managed on the
  KB itself, and creating or renaming knowledge
  bases lives on the `/knowledge` page the section links to. Create
  mode stages the pick — the agent is created first, then the KB
  attaches, with a retry on failure (never a duplicate agent). Routes
  that addressed documents via the agent are removed.
- **Changed: knowledge attachment is explicit, and deleting a knowledge
  base detaches every agent in one all-or-nothing cascade (#375).**
  Pointing a builder agent at a knowledge base is now its own author-only
  operation (attach, switch, detach) instead of a side effect of adding
  or removing documents — an empty attached knowledge base stays
  attached, detaching never deletes documents, and uploads no longer
  rewrite the agent's config. Deleting a knowledge base first detaches
  every agent using it, then removes the corpus and the entry; any
  failed step aborts the whole deletion.
- **Added: a REST API for knowledge bases at `/api/kb` — and the old
  agent knowledge routes now resolve corpora through the KB registry
  (#374).** Any org member can create a KB (the creator owns it) and
  read the list, a KB's detail (its documents plus which agents use
  it), and its document list; the owner and org admins can rename,
  delete, and curate documents (upload file/text/URL under the same
  caps and gates as agent knowledge, embed with the uploader's own
  key). The agent-addressed knowledge routes keep
  working unchanged but address the corpus by its resolved registry
  name instead of the bare agent id.
- **Changed: the agent-builder attaches a builder agent's knowledge corpus
  by its config's stored name verbatim (#373).** The service no longer
  derives `kb-<component_id>` from the component id — knowledge base
  storage keys are opaque strings — so the per-run warning for a stored
  name not matching that legacy shape is gone. Legacy names keep resolving
  unchanged; runs and uploads address the same corpus through the stored
  name.
- **Added: knowledge bases are becoming first-class, reusable entities
  (#372, foundation).** A builder agent's document corpus was invisible —
  its vector-store name was derived from the agent's component id, so a
  corpus was 1:1 with its agent and reusing it across agents meant
  re-uploading every document. Migration 0018 adds an org-scoped
  `knowledge_bases` table (unique corpus name, renamable display name,
  owner attribution) and backfills one row per legacy corpus already
  referenced by a builder agent — existing config refs keep resolving
  unchanged and nothing re-embeds. Store CRUD and a used-by scan land now;
  REST routes, the builder form, and the KB page follow in later issues.
- **Added: the Webex toolkit is available in the agent builder's tool
  palette (#357).** The agent-builder service now ships with
  `webexpythonsdk`, so its boot-time discovery scan constructs the Webex
  toolkit instead of skipping it — the recurring "Webex tools require the
  'webexpythonsdk' package" boot ERROR (AGENT-BUILDER-1) is gone, and a
  platform admin can enable Webex (send message, list rooms) on Models &
  tools. Runners bring their own Webex access token: connect it as the
  `webex` provider's Access token field on the API-keys page.
- **Fixed: verifier-rejected owner mismatches can no longer poison a
  reconnect replay (#324, #343).** The AG-UI verifier records the
  `subagentRunId` tag an opener carried — seeded from snapshots, the
  run-start echo, and tool-call results — and rejects any tagged event
  disagreeing with it, so replaying one poisoned the whole reconnect
  (hand-seeded or third-party records only). The replay now seeds those
  owner records and drops every tagged event disagreeing with its id's
  owner; matching and tagless events stay kept. TOOL_CALL_* owner
  checks stay unmirrored per #323.
- **Fixed: a knowledge upload's embedding key and its attach snapshot can no
  longer disagree about the embedder (#333).** The upload route read the
  capability signal to resolve the author's key, then the attach re-read it
  to freeze `{provider, model}` into the snapshot — a second platform
  roundtrip on every first-doc upload, and a mid-request embedder flip
  could freeze provider B into the snapshot while the embedding ran with
  A's key. The attach now consumes the route's read: one signal read per
  upload, one answer end to end.
- **Fixed: thrown-error log lines are bounded to the 300-char slice
  (#319, #339, #349, #351, #359, #360, #364).** A rich Error thrown
  through a proxying route used to log its whole message untruncated.
  Every log seam across `app/api/`, `lib/`, and the client error
  boundaries — route catch-alls, the runner, the stores, and the
  warn-level guards via a shared `logWarn` helper — now bounds thrown
  values, client-influenced fields (billing org ids, the runner's
  threadId/runId, the copilotkit runtime's failure-log url, the
  probe's endpoint), the email failure seam's recipient/subject, and
  the boundaries' error stacks to the shared 300-char slice.
  Member-facing copy unchanged.
- **Fixed: a knowledge re-upload with changed content no longer silently
  dedupes against the old document (#307).** agno's content hash fed on the
  upload's filename but not its bytes, so the same explicit name + same
  filename with different file contents landed on one content id — the agent
  kept answering from the old text while the author believed the doc was
  updated. Upload hashes now fold in a digest of the payload (pasted text
  too, which keyed on its type alone): identical bytes dedupe as before and
  the same bytes under different names stay separate; different bytes land
  as distinct documents. Applies to uploads from this release forward — no
  existing ids are affected, since knowledge shipped with no traffic.
- **Fixed: an invalid knowledge upload answers the same 400 on healthy and
  stripped installs (#306).** The URL branch constructed the hardened page
  reader before the raw-input caps (#287) and the chunk-params-on-URL
  refusal (#289) ran, so on a stripped install an over-long URL (or a
  URL + chunk-params request) got the install-shape 503 instead of the
  request-shape 400 the identical request gets on a healthy install. The
  reader is now constructed only after every request-shape check passes:
  an invalid request gets its 400 first on either install shape; a valid
  one still gets the clean fail-closed 503 (#251).
- **Fixed: knowledge uploads resolve the embedding key from the provider the
  capability signal names, instead of hardcoding OpenAI's slot (#254).** The
  upload route read `secrets["openai"]["api_key"]` no matter what
  `KNOWLEDGE_EMBEDDER` the deployment runs — a second embedder provider
  would have demanded the wrong key and answered with OpenAI copy. Today's
  resolved key is unchanged; the missing-key error now names the actual
  provider, and a signal read failure surfaces as the standard service
  error instead of proceeding.
- **Security: the SSRF guard now blanket-blocks RFC 8215 local-use NAT64
  forms (#303).** Addresses in `64:ff9b:1::/48`-based forms (e.g.
  `64:ff9b:1::10.0.0.1`) were classified as public and passed the guard
  even when their embedded IPv4 was private — the same gap the #297
  well-known-prefix fix closed for `64:ff9b::/96`. The local-use prefix
  is local by RFC 8215 definition (no legitimate public-bound traffic),
  so the guard blocks the whole prefix without decoding the embedded
  tail — a public tail is blocked too. Only the well-known
  `64:ff9b::/96` keeps decode-and-classify.
- **Fixed: the Python test suite now skips cleanly when Docker is unavailable
  locally instead of erroring.** When `agent-builder`'s real-Postgres tests
  can't reach a usable Docker daemon (down, not installed, or no socket
  permission), they skip with a reason visible under `pytest -rs`; every
  other container-start failure still raises, and on CI (`CI` set) nothing
  may skip — a skip never masks a broken probe (#229).
- **Fixed: duplicate or stray tool-call / reasoning events in a persisted run
  record no longer poison the reconnect replay.** The duplicate-active /
  stray-terminator drop policy already covered step and text-message
  lifecycles; it now also drops a duplicate `TOOL_CALL_START` (active or
  after its close), stray `TOOL_CALL_END`/`RESULT`/`ARGS`, duplicate
  `REASONING_START`/`REASONING_MESSAGE_START`, and stray
  `REASONING_END`/`REASONING_MESSAGE_END` — any of which would poison the
  reconnect replay and leave the thread unreadable. Missing closures
  are still synthesized; recorded closures are never reset (#221).
- **Fixed: the builder form's create mode no longer promises knowledge on
  deployments where it's disabled.** When knowledge is off (or the deployment
  predates the capability), the create-mode preview now shows the same
  one-line explanation the edit page shows, instead of presenting knowledge as
  present and reversing only after the first save (#294). A failed or
  malformed capability fetch keeps the preview — a transport failure never
  reads as "knowledge is off". Edit mode keeps its per-agent capability route.
- **Fixed: a degraded knowledge signal no longer makes the API-keys page
  look like it permanently dropped a provider.** While the platform's
  knowledge capability signal is down, the key catalog stays live minus
  the embedding provider's row; saving a key for a provider the
  incomplete catalog can't confirm answers a transient 503 with a
  try-again hint instead of a permanent-looking `Unknown provider` 400,
  the page shows a one-line transient notice until the signal recovers,
  and a saved row the incomplete catalog can't see no longer shows the
  "No longer supported" badge. A provider removed from a healthy catalog
  still shows it.
- **Added: knowledge for builder agents — the tackui half (#235).** Authors
  manage an agent's documents (file, pasted text, one web page) in the builder
  UI (author-only; 10 MB cap; legacy `.doc` refused; 300-char names;
  https-only single-page URLs; chunk size/overlap for file/text uploads only).
  Uploads require the author's own embedding key (the API-keys page gains it).
  The first upload attaches the corpus, the last deletion detaches it,
  unrelated edits keep it. A service 4xx (a permanent refusal) shows tackui's
  own copy, never a doomed "try again"; transient failures keep the try-again
  copy; service response text is never quoted back. An unsupported database
  reports knowledge off.
- **Added: the builder UI's Knowledge section + the run-gate 402 for
  knowledge-attached agents (#236).** The edit-mode form curates the corpus:
  multi-file upload, pasted text, one-page URL ingest, chunk size/overlap
  configurable (blank = platform defaults, file/text only; a URL upload
  setting them gets a 400 naming the reason). The document list shows
  per-document status with the service's failure reason on failed/partial
  rows; a failed-detach delete re-fetches the list as truth and offers a
  retry-safe Retry. Knowledge-off deployments hide the section behind a
  one-line explanation; a failed capability fetch renders an error banner,
  never a false "knowledge is off". Create mode shows an inert preview with a
  save-first feature statement. The run gate 402s a knowledge-attached agent
  whose author has no embedding key ("This agent uses knowledge — add your own
  <Provider> key to run it."), delivering the saved key as the run's
  `<provider>_api_key` context item — BYOK-only, deduped with the model's
  demand, never twice. The key badge demands the provider's key when missing
  and hides itself when the model's badge already demands it.
- **Added: knowledge for builder agents — the service half (#233/#234).**
  Every builder component can own a pgvector document corpus, isolated per
  component. Embeddings are BYOK, no platform fallback: the creator's key
  rides the upload (never persisted/logged), the embedder is platform-fixed
  (`KNOWLEDGE_EMBEDDER`, default `openai:text-embedding-3-small`), and a
  malformed value fails at use time, not boot. A run whose config declares
  knowledge attaches the corpus; without the runner's key it degrades to strip
  + warn + no retrieval. Upload limits (format allowlist, 10 MB, URL shape,
  300-char names) are service-side. The builder's Postgres must be a pgvector
  image (`pgvector/pgvector:pg16`).
- **Security: builder run tokens are bound to their target component
  (#75).** The run tokens tackui mints for agent-builder runs now carry
  an `agent_id` claim naming the component they were minted for, and the
  dispatcher refuses (403) a token addressed at any other component
  before anything runs. Tokens without the claim — legacy tokens minted
  before this change, service tokens — keep working unchanged, so both
  deploy orders are safe (deploy the dispatcher first or the app first;
  the one-hour token TTL closes the no-claim window on its own).
- **Fixed: a thread view could briefly serve history missing a
  just-finished run (#66, #141).** A reconnect's message fetch could
  land its stale read-through cache write after a concurrent run's
  capture — the sync readers then regressed to pre-run history until
  the next write on the thread. The two cache writers are now
  serialized per thread. Related run-lifecycle hardening in the same
  change: a cancelled (disconnected) replay stream no longer keeps
  draining the in-flight run's event subject, a run's bridge from a
  predecessor's subject is disposed when the run ends, and the boot
  cache refresh no longer wipes warm message caches or drops writes
  landing mid-refresh.
- **Changed: a JWT secret that can't be decrypted now reports itself instead
  of masquerading as "no secret" (#82).** After a `DB_ENCRYPTION_KEY`
  rotation, affected agents surface an explicit "undecryptable — re-save the
  secret" state in the admin edit form (and `jwtSecretStatus` on the API)
  instead of a misleading secret-less badge, and self-managed JWT agents in
  that state fail their runs with an actionable message instead of a confusing
  401. Catalog-installed agents are unaffected (their auth comes from the live
  template); secrets are also decrypted only where consumed rather than on
  every read.
- **Fixed: a replay of a persisted history containing a duplicate active
  `STEP_STARTED`/`TEXT_MESSAGE_START` (or a stray terminator for either)
  was rejected outright by the AG-UI verifier, poisoning the whole
  reconnect replay (#151).** Such records can only come from
  non-conforming third-party agent backends or hand-seeded data — the
  app's own runtime stream cannot produce them. The replay builder now
  drops lifecycle events that are invalid for the state built so far
  (the complement of synthesizing missing terminators), so reconnects
  on affected threads render cleanly.
- **Fixed: deleting a thread could leave an orphaned `run_state` row
  behind the deleted id (#140).** When a thread's delete committed
  between a finishing run's lock-release check and its release write,
  the release re-inserted a bare lock row for the now-deleted id. It
  was harmless (boot reset cleared it and the tombstone gate refuses
  starts on deleted ids) but it survived until the next restart.
  `deleteThread`'s retention transaction now also sweeps `run_state`
  rows for tombstoned ids, so the orphan is cleaned on the next delete.

- **Fixed: first sign-up on a fresh database without SMTP failed with a 500
  and left an orphan organization row behind (#208).** Only fresh installs
  without email verification were affected; existing deployments are
  unaffected. The personal-workspace hook now writes inside Better Auth's
  signup transaction, so user, org, membership, and session commit atomically
  instead of rolling the whole signup back. `npm run create-admin` on a fresh
  database (the same code path) is fixed too.

- **Changed: keyed-lock waits are bounded — a wedged lock holder can no
  longer park same-key writers forever (#153).** Writers serialized by
  `withKeyedLock` (the credentials PUT and the catalog template PATCH)
  now time out after 30 seconds waiting for the lock, and the per-key
  queue caps at 32 waiters (both configurable per call). Giving up
  fails with a typed `KeyedLockUnavailableError`, which both routes
  surface as a 503 "please try again" instead of the generic 500.
  Happy paths are unchanged — the bounds only bite when a holder is
  wedged or the pile-up is pathological.

- **Fixed: /agents fired its catalog fetches (/api/models, /api/tools,
  /api/credentials, /api/connectors) for anonymous visitors before the
  login redirect.** The fetch gate waited only for the session check to
  finish, so an anonymous visitor (or an expired session) still
  produced four guaranteed 401s and error states on a page about to
  redirect. The fetches now wait for the same signed-in condition the
  page renders by — signed in, or AUTH_DISABLED solo mode — so
  anonymous visitors get zero catalog requests before the redirect.

- **Fixed: /api/org loaded on every mount of a consumer instead of once
  per page load.** The org hook's cache only seeded the initial state —
  the mount effect ignored it — so mounting the upgrade dialog (e.g.
  opening the /agents add panel or flipping its tabs), the members or
  invitations page, or the invite dialog re-requested /api/org each
  time. The mount effect now skips when the cached result exists, same
  as the billing and can-manage hooks; `refresh()` after org switches,
  invites, and seat changes still reloads.

- **agent-builder: a stale catalog-load error no longer suppresses the
  builder form's notices after a successful retry.** When the models or
  tools catalog fetch failed once and a retry via the banner succeeded,
  the leftover error state kept hiding the empty-catalog notices and the
  removed-model notice for the whole /agents visit, and left Create
  enabled on an empty model catalog. The loaders clear the error on
  success, so the notices re-evaluate against the loaded catalogs.

- **agent-builder: toolkit-grouped tool palette; the 10-tool cap is gone
  (#176).** The palette renders one collapsed row per toolkit — checking it
  selects all its tools, expanding drills in to individual tools — with search
  across both levels and an info icon explaining the cost of many tools. Large
  toolkits like GitHub are addable again (the 10-tool cap is removed
  entirely); the connectors cap stays at 10. The saved format is unchanged
  (`tools: [{name}]` stores expanded names at save), so new tools added later
  don't appear in an already-saved agent without re-saving.

- **agent-builder: the model/tool catalogs load once per page visit, and the
  create-mode model default is key-aware.** The add/edit panel no longer
  re-runs the model, tool, credential, and connector catalog fetches on every
  interaction (no more provider-select flashing or palette popping
  empty→filled), and the model picker renders its preselection on first paint.
  The create-mode default is the first model whose provider credential is
  already connected — with no keys connected there is no default, instead of
  one that 402s at run time. An admin enabling a toolkit sees it on the next
  /agents load.

- **agent-builder: the tool palette shows the tool's description, not the full
  docstring.** Palette rows no longer serve raw docstrings —
  `Args:`/`Returns:` sections and all; the description is cut at the first
  docstring section marker (an explicit description still wins), while runtime
  schemas keep the full docstring. Palette search no longer matches argument
  names.

- **auth: silence better-auth's misleading boot-time schema-mismatch ERROR.**
  better-auth 1.7's runtime schema check logs "Database schema mismatch …
  Run npx auth migrate" on every boot against a DB whose auth tables don't
  exist yet — every fresh deploy, E2E run, and CI container — because
  `betterAuth()` constructs before `ensureAuthTables()` creates/repairs the
  tables (the check can't be satisfied by reordering: the migrator lives on
  the constructed instance). Set `advanced.database.validateSchema: false`;
  the advisory is redundant with `ensureAuthTables()`, and real schema
  failures still fail loudly at query time.

- **chat: the sidebar thread list survives the CopilotKit runtime v2
  caller-identity gate.** CopilotKit ≥1.84 advertises thread-listing as
  unavailable unless the runtime identifies the caller and the runner answers
  an ownership probe — and its thread hook then never fetches, so the sidebar
  showed no conversations at all after a run. The runtime now identifies the
  caller from the request context (the signed-in user, or solo mode's
  synthetic admin — failing closed when unstamped), and the agent runner
  answers the probe: a thread whose stored owner disagrees with the caller is
  denied; a cache miss is treated as creatable. Inert on runtime 1.65, which
  consults neither callback.

- **agent-builder: the catalog pool survives Neon compute suspension (#129).**
  Neon suspends its compute after ~5 idle minutes, killing pooled connections
  server-side; with the builder service now persistent through idle gaps, the
  first request after a quiet stretch failed with "SSL connection has been
  closed unexpectedly". Pooled connections now get a liveness probe at handout
  — a dead connection is discarded and replaced with a fresh one, so the
  request succeeds and the failure never escapes the pool — and burst-leftover
  idle connections above the pool minimum are closed proactively, before
  Neon's suspend timeout can kill them.

- **agent-builder: the agno db engine survives Neon compute suspension
  (#157).** The other half of #129: agno's `PostgresDb` runs on its own
  SQLAlchemy engine, so after a ~5-minute quiet stretch its first request
  could still fail with `SSL connection has been closed unexpectedly` —
  pre-ping was already in effect, but only via agno's PRIVATE
  engine-options default, which a dependency bump could silently drop with
  every test green. The engine is now built explicitly at the one
  `PostgresDb` site through agno's public `create_postgres_engine` factory
  (`pool_pre_ping=True`, `pool_recycle=3600`) and passed as `db_engine`,
  pinned by `agent-builder/tests/test_agno_engine_pool.py`.

- **The e2e harness fails safely when a port is held or a battery is already
  running (#138).** A leftover process on a harness port used to kill startup
  with a raw `EADDRINUSE` stack; the harness now pre-checks its ports and
  exits with a one-line message naming the port, the holder, and the remedy.
  The startup sweep no longer force-removes every e2e container — that
  destroyed a concurrently running battery's database mid-run; cleanup is now
  pid-liveness-gated, so crash residue is still swept but a live battery's
  containers are never touched. "One battery at a time" remains the rule —
  breaking it now fails the second run fast instead of killing the first.

- **Hot-row writes no longer pin pool connections while waiting on the row
  lock (#133).** The template-PATCH and credentials-PUT read-merge-write
  transactions held a pool connection for the whole wait on the row's lock, so
  more concurrent writers to the same row than the pool's max (default 10)
  exhausted the pool — the excess timed out waiting for a connection instead
  of queueing on the row lock. Both paths now serialize in-process on a
  per-key semaphore before the transaction opens: blocked writers queue
  holding no pool connection, and writers to different rows never block each
  other. The row lock remains the multi-process serialization point; the
  semaphore is pool protection.

- **Reconnect replay now closes an open `STEP_*` sequence before a run's
  terminator (#142).** A persisted record shaped `RUN_STARTED → STEP_STARTED →
  RUN_FINISHED` (the crash shape — no `STEP_FINISHED`) replayed `RUN_FINISHED`
  with the step still active, and the AG-UI verifier rejected it, poisoning
  the entire reconnect replay — the same failure class already fixed for
  reasoning/tool-call sequences. Open steps are now tracked and closed with a
  synthesized `STEP_FINISHED` after the inner message/tool/reasoning
  sequences, so such threads reconnect cleanly.

- **Editing an agent no longer wipes its stored JWT secret when the
  encryption key can't decrypt it (#125).** `updateAgent` rebuilt the row
  from its read mapping, which degrades an undecryptable `jwt_secret`
  (rotated/lost `DB_ENCRYPTION_KEY`) to secret-less — so a rename or
  model change permanently destroyed the stored ciphertext, unrecoverable
  even after the key is restored. An update that supplies no new secret
  now writes the stored bytes back byte-for-byte (same fix shape as the
  template store); entering a fresh secret remains the recovery path.

- **Re-syncing a template install whose agent row just vanished no longer
  500s (#135).** If the org deleted the installed agent between the
  lookup and the re-sync read, the install route surfaced the missing row
  as a bare 500. It now answers 409 with a retryable message — a retry
  takes the fresh-install path and recreates the copy.

- **A fresh template install whose just-created agent row vanished before
  the final read no longer 500s (#147).** Nothing holds the new row after
  the INSERT commits, so its org could delete it before
  `installTemplate`'s closing read, surfacing the missing row as a bare
  500. It now answers 409 with a retryable message — a retry takes the
  fresh-install path and recreates the copy.

- **Connector names are slug-validated at the route before any side
  effect (#136).** `PUT /api/connectors` reused the store's http(s)-only
  URL schema but kept a looser name check, so a non-slug name passed the
  route, completed the platform-registry push (not rolled back), then
  400'd at the store — leaving an orphaned registry entry. The route now
  reuses the store's exported `nameSchema`, so the 400 fires before the
  push (same single-source pattern as the URL fix).

- **Local lint ignores a root-level `.venv` too (#131).** `uv sync` run at the
  repo root (not just in `agent-builder/`) creates a `.venv` whose vendored
  wheel JS trips lint rules and made `npm run lint` exit 1. The flat-config
  ignore now covers both locations.
- **Reconnect replay no longer replays post-terminal strays or dangling
  sequences (#67).** A backend that records events after its `RUN_FINISHED`
  (duplicate terminators, trailing traffic) poisoned the whole reconnect
  replay — the AG-UI verifier rejects everything after a terminal. Replay now
  stops at each run's first surviving terminal event while keeping the next
  run's own `RUN_STARTED`. Errored runs also close what they left open: open
  reasoning sequences get a synthetic terminator alongside the existing
  message/tool-call closures, so reconnects no longer show permanently
  spinning reasoning blocks or tool calls.
- **A client-supplied run id reused on a different thread no longer drops
  the run from history (#65).** The event log's `run_id` column carried a
  global unique constraint, so a client that legitimately supplies its own
  run ids and reuses one on another thread hit a uniqueness violation at
  persist — the run streamed fine but was silently missing from history on
  reconnect. Uniqueness is now scoped per thread (`(thread_id, run_id)`,
  migration 0016): the same run id may appear on different threads, while a
  duplicate within one thread is still rejected as before. Strictly weaker
  than the old constraint, so no existing data can violate the new index.
- **Deleting a thread no longer races a starting run into resurrecting it
  (#65).** Deleting a thread while a run on it was starting could leave the
  run persisting rows for the deleted thread afterwards — the thread
  reappeared in the sidebar holding only that run's data, orphaning rows
  against a deleted id. Deletions now record a tombstone in the same
  transaction (migration 0017, new `deleted_threads` table): runs on a
  tombstoned thread are refused at start, and an in-flight run's final
  persistence skips writing, so a deleted thread stays deleted. Tombstones
  older than 30 days are pruned on each delete.
- **Non-http(s) connector URLs are now rejected at submit with a clear
  400 (#72).** `PUT /api/connectors` accepted any URL scheme and stored
  it, failing only later — as the store's generic validation 400 or, once
  the platform fetched the endpoint at run time, as a 502. The
  http(s)-only rule now fires at the input boundary with the reason named
  in the validation error. The SSRF guard's behavior is unchanged.
- **A lost catalog-install race now answers 409 (retry) instead of a
  server error (#72).** Two simultaneous installs of the same template
  are arbitrated by a unique index and the loser re-syncs the winner's
  copy; in a rare visibility window that fallback could find no winner
  and fail with a bare 500. The fallback now retries the winner lookup
  once and, if the winner's row is still invisible, returns 409 —
  retrying completes the install through the normal re-sync path.
- **Concurrent template edits can no longer silently lose a just-saved
  secret (#127).** Two admins editing the same catalog template at the
  same instant raced last-write-wins: a rename racing a secret re-save
  could land with the rename intact and the brand-new secret destroyed
  (the rename carried back the stale secret bytes it read before the
  other save). Template updates now serialize on a row lock — the
  second edit merges over the first's committed state, so both land.
- **Undecryptable secrets can no longer be erased by unrelated edits, and
  concurrent credential rotations can no longer silently drop each other
  (#70).** A template update supplying no new secret preserves the stored
  ciphertext byte-for-byte — a key rotation or backup mismatch previously made
  it read as secret-less, and an unrelated edit then destroyed it
  unrecoverably (a fresh secret is the recovery path). The credentials save is
  serialized on the provider row: two concurrent single-field rotations both
  survive instead of the last write erasing the others. Oversized or malformed
  credential bodies are a clean 400, never an unhandled 500; the pathological
  delete path is a clean 404.
- **Short `X-Forwarded-For` headers no longer mint spoofable rate-limit
  buckets (#68).** When the header carries fewer entries than
  `TRUSTED_PROXY_HOPS`, the IP resolver clamped to its leftmost entry —
  client-suppliable on a misconfigured deployment — so a client could rotate a
  fresh bucket per request through every IP-keyed limiter (flood cap, deep
  health probe, sign-in). Short headers now fail closed to the shared
  `unknown` bucket: those requests mutually throttle, and the fix for the
  operator is correcting the env var. Headers carrying exactly enough hops —
  and the default single-hop self-host topology — still resolve exactly as
  before.
- **Fresh workspaces no longer log a console error on every page load (#74).**
  An org with zero agents made the CopilotKit runtime answer the agent-list
  request with a 500, and the browser logged an error on every page load of a
  brand-new workspace — a completely normal state. An empty workspace now
  resolves to an empty registry (the "No agents yet" empty state renders with
  a clean console), unauthenticated callers still error, and runs against
  unknown agent ids still fail closed with a 404.
- **`clearThreads()` is a deliberate no-op (#99).** The runner's
  interface-required clear method used to fire-and-forget an unscoped
  DELETE across all four persistence tables — unreachable today (the
  copilotkit route 403s the demo's `POST /threads/clear`), but capable
  of erasing a live run's `run_state` lock row if it ever ran mid-run
  (interleaved history + unstoppable stop). The method now does nothing
  by design; a real "clear everything" feature needs deliberate scoping,
  auth, and live-run handling.
- **The disabled-builder banner renders its message once (#81).** With
  `AGENTOS_BASE_URL` unset, both catalog loads fail with the identical
  `AgentosError` message, and the builder form joined the two error slots
  verbatim — the same sentence twice, dot-separated. The join now dedupes
  (`catalogErrorCopy`, alongside the form's other pure copy helpers):
  identical messages collapse to one, while genuinely distinct failures
  (one catalog 503, the other 502) still both display.
- **The admin model Test-button tooltip names where the key goes (#84).**
  The `env_key_set: false` hint read "Set `OPENAI_API_KEY` on the platform
  to test this model" — "on the platform" could mean the Next.js app, the
  builder, or the host, leaving the operator to guess. The tooltip now
  names the destination: "in the agent builder service's environment"
  (matching the service name as `docs/agent-builder.md` uses it). Copy
  only — the probe, its gating, and the `env_key_set` logic are untouched.
- **Models & tools: a provider's enabled state is derived from its model ids
  (#83).** The provider checkbox and model-id list were one fact in two inputs
  — operators could construct both forbidden states (ids under an unticked
  provider, a ticked one with none) scolded only at save. The checkbox is now
  a status indicator — filled dot + count when ids exist, hollow "○ off" when
  none; enablement follows the rows; "Clear all" empties them
  (nothing persists until Save). The UI can't construct either state (backend
  guards remain). A dead ("No longer available") provider keeps its clear path
  — read-only panel, Clear all; saving disables it as unticking did. Toolkits
  keep a real checkbox.
- **Agent builder tool palette: readable rows, palette search, honest tool cap
  (#106).** Rows are now two lines — full name + key badge, then the
  description clamped at two lines with a Show more/Show less toggle when it
  overflows — instead of one flex line the key badge crushed into unreadable
  slivers. A search input filters case-insensitively on label + description
  (display-only: hidden selections keep their payload slot) with a "No tools
  match" state. The cap hint counts live ("3 of 10 selected"), at the cap
  unchecked rows disable with an explanatory title instead of silently
  no-op'ing, and rows render in a deterministic (toolkit, label) order.
- **E2E Tier 2D — catalog install** (`e2e/catalog.spec.ts`): the documented
  lifecycle driven through the real UI — a template seeded via the real admin
  catalog route (auth + SSRF guard included), installed through the real
  catalog card into a managed /agents row (Catalog chip, no Edit/Test — Remove
  only), pointed at the mock agent by editing the template (the copy is an
  entitlement, live propagation), passing the real connection check, and
  tombstoned by the template's delete ("Removed" chip, blast-radius warning)
  before the workspace's Remove. It overflowed the shared agent-mutate bucket,
  which gains a boot-time env override (`AGENT_MUTATE_RATE_MAX`; prod default
  untouched). See #104.
- **E2E Tier 2E — auth journeys** (`e2e/auth.spec.ts`): signup, email
  verification, and password reset driven end-to-end through the real forms
  and better-auth's real endpoints. The harness now runs the app with email
  features ON, the email SDK pointed at a local mail catcher it starts: every
  email the app really sends lands there and the spec drives the real link
  each carries — signup gated on verification (no session until the emailed
  link activates the account, the 403 panel on early sign-in, the resend
  recovery path), a tampered token rejected by the real verifier, and a
  password reset asserted in both directions (the old password stops working,
  the new one signs in). See #107.

- **E2E Tier 2C — orgs, invitations, member visibility** (`e2e/orgs.spec.ts`,
  the first multi-user spec): the real invite → accept handoff — dialog
  invite, badge discovery, invitations-UI acceptance, then the org switcher.
  No mail provider runs in the harness, so the no-email discovery path is
  what's exercised — nothing stubbed, no membership forged. Org scoping is
  asserted both ways: before accepting the member sees none of the owner's
  org; after joining the workspace agent appears but threads stay
  creator-scoped. The doubled logins overflowed two rate-limit buckets, which
  gain boot-time env overrides (`AUTH_SIGNIN_RATE_MAX`, `GLOBAL_IP_RATE_MAX`;
  prod defaults untouched). See #103.
- **E2E Tier 2B — agent CRUD** (`e2e/agents.spec.ts`): the core operator
  workflow driven through the real /agents UI — create a custom-endpoint
  agent, the write-only `jwtSecret` semantic (the edit form opens blank — the
  secret is never echoed; a blank submit preserves the stored secret), the
  real reachability probe, and the confirm-guarded delete of its own agent.
  Two rules land in docs/e2e.md: mutating specs touch only their own rows
  (workers share one seeded DB), and sign-ins pace under the limiter's cap
  with a bounded 429 retry. The run's read traffic sat at the `agentRead`
  bucket's cap, so it gains an operator-facing env override
  (`AGENT_READ_RATE_MAX`; the harness raises it). See #102.

- **E2E Tier 2A — chat depth** (`e2e/chat.spec.ts`, new alongside the frozen
  8-test smoke suite): thread persistence across a real reload (send → reply →
  reload → reopen from the sidebar), AG-UI tool-call rendering (the mock agent
  gains a tool-use trigger branch; the plain-reply path stays byte-identical),
  and multi-turn ordering in one thread. The CI image job's Playwright step
  stays scoped to the smoke suite (the packaging gate); feature tiers run in
  the standalone `e2e` job. See #101 and docs/e2e.md.

- **CI packaging gate (`image` job): every PR boots the shipped container.**
  The e2e job certifies the standalone `server.js` under the CI runner's
  Node 24 (Ubuntu/glibc); the new `image` job certifies the `node:24-alpine`
  image itself — the one environment where musl libc can change native addon
  resolution (`sharp`/libvips). The job builds the image the PR ships, boots
  it against a throwaway `postgres:16-alpine` on a docker network (the same
  plain-`docker run` pattern as the e2e harness), and requires a green
  `/api/health?deep=true` (`ok`, `db`, migration count — response shape, not
  a hard count). Makes the 2026-11-08 one-off Node 24 container certification
  repeatable. See #96.

- **Smoke suite can run against the containerized app (`E2E_APP_IMAGE`).**
  `e2e/web-server.mjs` gains an image mode: setting `E2E_APP_IMAGE=<tag>`
  swaps the app-under-test from the local standalone build to that
  container — same Postgres, seed, mock agent, and eight tests, one shared
  runtime env block so the two modes can't drift. The container runs with
  `--network host` so the loopback-only mock agent stays loopback-only and
  the seeded URLs are unchanged. Wired as the second half of the CI `image`
  job. See #96.

- **Shipped runtime on Node 24 (current LTS since Oct 2025; Node 20 EOL'd
  April 2026).** The Dockerfile moves `node:20-alpine` → `node:24-alpine`,
  the `engines` floor moves to `>=24`, and the remaining CI jobs (`lint`,
  `typecheck`, `e2e`) converge on 24 — the whole battery now matches what
  ships. The e2e Postgres harness keeps plain `docker run`: the original
  swap was a Node-20 workaround (#90), but a dependency-free supervisor
  that survives Playwright's bare-SIGKILL teardown is a permanent property,
  not a version workaround. See #91.

- **CI test tier on Node 24 + fail-loud real-Postgres probe.** The vitest
  real-Postgres tests (testcontainers) were silently skipping on CI: the
  availability probe labeled a Node-20 library crash (nested undici needs
  Node ≥ 22) as "Docker unavailable", so the job ran green with zero
  real-Postgres coverage. The `test` job now runs Node 24, and the probe
  distinguishes genuine Docker-unavailability (skip locally) from any other
  failure (throw — red on CI). See #90.

- **Tier 1 E2E smoke suite** (`npm run test:e2e`, new `e2e` CI job):
  8 Playwright tests run the real built app — the standalone `server.js`
  build against a throwaway Postgres container, real better-auth sessions,
  and a mock AG-UI agent standing in for the model. Covers boot (login page,
  deep health probe), the login journey (session persists across reload),
  the chat run path end-to-end, and every surface rendering with a clean
  console. Verified to fail when the app breaks (breakage test). See
  `docs/e2e.md`.

- **The landing page now sells the whole product, not just the protocol.** The
  hero leads with an outcome instead of AG-UI jargon; a "three ways to get an
  agent" section (build in the no-code builder / install from the catalog /
  connect your own AG-UI backend) replaces the connect-endpoint-first
  how-it-works, with a builder spotlight (rendered when `AGENTOS_ENABLED`), a
  catalog spotlight, and a consolidated "for developers" section; the SEO and
  OG/Twitter card copy follow the same structure.

- **The agent-builder service now lives in this repo** (`agent-builder/`
  at the root), moved out of the agent-warehouse monorepo where it sat
  beside unrelated projects. Location-only move — no functional change.
  Its Python tests run in CI via a path-filtered workflow
  (`ci-python.yml`), and the service's dependency pins carry over the
  exact versions the warehouse lock had tested (the `agents_shared.auth`
  module it used is vendored into the folder).

- **The Docker compose stacks now include the agent builder.** Both compose
  files gain a `db-builder` Postgres (own volume, distinct user/db) and an
  `agent-builder` service — network-internal, no published ports, the app
  stays the sole host-facing interface; `AGENTOS_BASE_URL` defaults to the
  compose service, the shared `AGENTOS_JWT_SECRET` feeds the builder, and
  `AGENTOS_DB_PASSWORD` / `AGENTOS_SENTRY_DSN` are compose-only builder
  variables. The builder image build ignores the host's `.venv` (it previously
  clobbered the venv baked into the image) and keeps `.env` secrets out of
  images.

- **CopilotKit runtime telemetry is opt-out by default for new setups.**
  `.env.example` now ships `COPILOTKIT_TELEMETRY_DISABLED=true` (the
  runtime's anonymous usage telemetry is on by default; `DO_NOT_TRACK=1`
  works too), so configurations copied from the example start
  telemetry-off. Existing deployments are unaffected. Documented in the
  README env table.

- **Boot no longer spams an Edge-Runtime `process.exit` warning.** The
  fail-fast helper moved from `instrumentation.ts` into its own Node-only
  module (`lib/db/fail-fast.ts`) behind a dynamic import: instrumentation
  is compiled for the Edge runtime too, and the Edge compiler rejects
  Node-only APIs it can see even when a `NEXT_RUNTIME` guard prevents them
  from ever running. Boot behavior is unchanged.

- **Replay history is verifier-safe without lying about failures.** The
  connect() replay filters persisted `RUN_ERROR` events (the verifier locks on
  them mid-stream — failed-run threads were unreadable after), but a run left
  without a terminal event got a synthetic `RUN_FINISHED` unconditionally —
  the failed run re-presented as a completed turn with its sequences left open
  (permanently spinning tool calls on reconnect). A synthetic `RUN_FINISHED`
  now lands only when a later run follows in the same verified stream (in the
  history or a live bridge); open sequences close first with an error-flavored
  tool result, and a run unterminated at the history's end stays unresolved.
- **Deleting a thread mid-run can no longer resurrect it.** A thread deleted
  from the sidebar while its run was still streaming came back on run
  completion: the finishing run's persistence re-inserted the run/message/
  metadata rows and re-seeded the sidebar cache — for a FIRST in-flight run
  the delete even reported success-as-failure (no rows existed yet to
  delete, so the cache entry survived too). The delete now always clears the
  thread's caches and marks the in-flight run; the run's persistence window
  (storeRun + captureThreadData) skips writes for the marked thread and the
  marker dies with the connection at teardown.
- **A transient DB failure during a run's lock release no longer wedges the
  thread forever.** The release in end-of-run cleanup is best-effort; when
  it failed, the thread's run_state stayed `is_running` with no runtime
  recovery — every subsequent run was refused with "Thread already running"
  until the next process restart. Run acquisition now detects the stale
  lock (a `current_run_id` with no live in-process connection, aged past a
  grace window so a just-acquired lock in a concurrent race is never
  mistaken for an orphan) and steals it, logging loudly.
- **Connect-vs-completion race no longer regresses the event cache.** A run
  committing while a connect()'s history read was in flight could be
  clobbered: connect's read-through write (from the older snapshot) landed
  after the run's cache merge, regressing the sync readers to pre-run
  history until the next write on the thread. The read-through write is now
  skipped when the cache already holds a run the snapshot doesn't.
- **Run-shaped paths are classified as runs first.** A POST to
  `/agent/<id>/run/connect` used to match the control-path substring check
  and skip the per-user run limit and concurrent cap; run attribution now
  wins over the control-path check, so a run-shaped path that doesn't parse
  (trailing segments, undecodable agent id) fails closed with a 404 instead
  of being treated as exempt control traffic, and the `threads/clear` guard
  is decode- and trailing-slash-tolerant (`%63lear` and a trailing slash can
  no longer smuggle past it).
- **Concurrent catalog installs can no longer create duplicate agents.**
  Two installs of the same template landing at the same moment could
  both pass the existence check and insert duplicate installed-agent
  rows for the same org. A partial unique index (migration 0015) makes
  the duplicate insert fail with a unique violation, which the installer
  now catches and treats as "already installed" — the first install wins
  and both callers end up with the same single agent. The (rarer)
  agent-count-cap overshoot under concurrent different-template installs
  remains a check-then-act window; it is accepted and documented in
  docs/catalog.md.
- **Completed runs now refresh the thread event cache.** The runner's
  sync event/state readers (CopilotKit's runtime exposes them as
  `/threads/:id/events` and `/threads/:id/state`) only ever saw the
  history as of the last `connect()` — a finished run wasn't merged in,
  so those reads served pre-run history until the thread was reconnected.
  Persisting a run now merges its (redacted) events into the cache, with
  the same RUN_ERROR filter the replay path applies. The shipped chat UI
  wasn't affected (it replays via `connect`); the fix closes the gap for
  the HTTP surface and external tooling.
- **Boot fails fast when migrations can't apply; `/api/health?deep=true`
  reports readiness.** A migration failure used to be logged only — the server
  booted and served 500s while liveness stayed green, so orchestrators kept a
  permanently-broken container running. Boot now exits non-zero when the
  migrations or auth tables can't be brought up (the run-state reset stays
  non-fatal). The deep probe round-trips Postgres and counts applied
  migrations, returning 503 when the DB is unreachable — for orchestrator
  readiness gates and post-deploy smoke checks; the plain probe is unchanged
  liveness. The deep probe is rate-limited to 30/min per client IP.
- **Credentials/template hardening + billing/org rate limits.** A credentials
  update intersects the stored row with the provider's current contract —
  stale fields can't ride along; an incomplete map is rejected, not
  half-saved. A re-sync with an undecryptable stored secret no longer nulls
  the installed agent's previously-synced secret. Stripe checkout/portal
  routes gain `billingMutate`; subscription/org reads share `accountRead`. The
  API-keys page offers no second form when a key is saved — that row (flagged
  "Incomplete" when the contract grew) is the only place to rotate/complete
  it. Compose passes `DB_ENCRYPTION_KEY` + the `AGENTOS_*` vars;
  `.env.example` documents the SaaS/Stripe vars.
- **The runner can no longer deadlock a thread.** A pre-run database failure
  used to escape the error handling: the thread stayed marked running forever
  (permanently unrunnable) and the stream never completed (the client hung).
  Every exit path now runs a shared teardown that releases the run lock only
  while this run still owns it, so an aborted run's teardown can't clobber a
  replacement run's lock or stop button; the running check is a single atomic
  upsert, so two concurrent runs can no longer both pass it; a mid-run
  persistence failure can no longer skip the rest of the teardown; and stale
  running rows are reset at boot, so a crash no longer leaves threads
  permanently "already running".
- **Builder connector requirements are id-snapshotted; undecryptable connector
  tokens now 402.** The requirements snapshot stores connector refs by id, not
  bare name — a connector deleted and re-created keeps its name but gets a new
  id, so the run gate now refuses (402, with a re-save remedy) instead of
  delivering a token the run would refuse mid-stream. A saved edit referencing
  a connector whose id no longer resolves is blocked up front (409 with an
  "include connectors" remedy), and a connector whose saved token can no
  longer be decrypted (key rotation, corrupted row) is a hard blocker rather
  than being delivered as an empty bearer token that fails the run mid-stream.
- **Cross-tenant guards on the run and connect paths.** A run resolves the
  target thread's existence and ownership before any state change, so a caller
  who knows another tenant's thread id can no longer mark it running or append
  messages to its history — a brand-new thread id stays creatable. Connect
  applies the same visibility rule as every sync read, so a known thread id no
  longer replays a foreign thread's event history, and the denial fires before
  any cache is touched. CopilotKit's stateless suggest path is now gated
  exactly like a run (it skipped the rate limit, plan gates, builder gate, and
  concurrent cap), with duplicate slashes collapsed so a disguised path can't
  slip past.
- **Saved API keys are editable.** Each row on the API keys page gains an
  Edit button (next to Delete) that opens the provider's form in place —
  blank inputs mean "keep the current value", so one field of a
  multi-credential toolkit (e.g. the X toolkit's access token) rotates
  without re-typing the rest. PUT semantics are position-aware: new
  providers still require the full contract; updates merge submitted
  values over the stored ones (undecryptable rows are treated as absent,
  forcing full re-entry) and a wholly-blank update is rejected.
- **Payment status gates plan enforcement.** `getOrgPlan` reads the
  subscription's Stripe status: only `active`/`trialing` keep their plan — a
  lapsed status (`past_due`, `unpaid`, `canceled`, `incomplete_expired`) reads
  as free, so a dunning org stops riding paid limits (agent caps, concurrent
  runs, quotas) until the subscription is fixed. The plan column alone is not
  authorization.
- **`DB_ENCRYPTION_KEY` is a boot requirement outside solo mode.**
  `instrumentation.ts` throws at boot when the key is missing and
  `AUTH_DISABLED` is not `true` — BYOK keys, connector tokens and agent JWT
  secrets are encrypted at rest, and booting without the key would store them
  in plaintext with only a console.warn. Solo mode (local playground, no real
  tenants) keeps the plaintext fallback.
- **SaaS disables the first-user-admin bootstrap.** The first-signup promotion
  in `lib/auth/auth.ts` runs only outside `SAAS_MODE`; on the hosted product
  the admin comes exclusively from `npm run create-admin` (which now also sets
  `"emailVerified" = true`).
- **Small honest-UI fixes:** an empty connector name now reports "Name is
  required" instead of the charset rule overwriting it; the builder's provider
  picker prettifies provider slugs like the key badges do (the submitted value
  stays the raw slug); "Save changes" with a zero diff relabels to "Open in
  chat" (a stale snapshot still says "Save changes" — that click genuinely
  re-publishes); the custom-endpoint form at the plan cap opens the same
  UpgradeDialog instead of a dead-end 402; "Configured agents (0)" no longer
  flashes during load; the edit-load failure pane gained a Retry; and
  member-visible copy consistently says "the agent builder".
- **Failed fetches no longer impersonate empty states.** The /agents list
  shows a load-error pane with Retry (401 redirects) not claiming "No agents
  yet"; the builder's connector palette distinguishes a failed fetch (error +
  Retry) from a genuinely empty org. The Connectors admin's load/save/remove
  and the custom-endpoint form's submit/delete surface network failures as
  "Couldn't reach the server — please try again."; the builder's connect-key
  form renders save errors inline next to the inputs; the "Manage keys →" link
  on a blocked run fires only for key blockers, so a missing-connector blocker
  can't strand the user; and key badges prettify provider/toolkit slugs
  instead of raw dep keys.

- **Review-pass hardening for the doors feature.** The run gate's stale-snapshot
  refusal (keyed model without a declared `depKey`) is now pinned at the store
  level too — a pre-door blob must FAIL the schema and read back `undefined`
  (the gate blocks on that), so re-optionalizing the fields reopens a visible
  test failure, not a silent fail-open. The builder badge treats a keyed model
  with no `depKey` as missing with no connect form (never slug-guessed), the
  credentials catalog warns when it skips such a model, and the dead
  `depKeyForProvider` helper is gone. `docs/agent-builder.md` now describes
  the fail-closed 402 instead of the removed mechanical fallback.

- **The agent builder offers every model class a vendor ships — API doors
  included.** Discovery registers every model class each agno module defines,
  not one canonical per module: OpenAI's chat + Responses doors side by side,
  self-hoster adapters, OpenRouter/xAI/Azure doors. One vendor's doors share
  one key; the same id may exist under two doors — configs bind by `(id, class
  name)`, duplicate-id rule per-provider. tackui: the snapshot requires the
  declared dep key + binding name (a keyed model without them is stale — the
  gate refuses with a re-save remedy), the run gate 402s via the vendor's key
  and label, the credentials page collapses a vendor's doors, and the key
  badge targets it.

- **Cross-tenant thread isolation (IDOR cluster).** The runner's thread
  endpoints dispatched on thread id alone: a signed-in member of any org could
  read another tenant's messages, events, and state — or kill its in-flight
  run — with a thread id. One visibility rule now guards every thread path
  (list, messages, events, state, stop, delete, rename): exact org match with
  owner-or-ownerless rows (legacy ownerless rows stay org-shared), solo mode
  sees everything, a cache miss denies fail-closed, and denials are
  indistinguishable from unknown ids. Management matches: delete/rename is
  owner-or-ownerless — a same-org member could previously delete or rename a
  thread they couldn't even view.
- **SSRF guard hardened: fail-closed DNS, more bogon ranges, run-time
  re-validation, redirect re-guarding.** An unresolvable hostname is now
  refused instead of passed through. The blocked set gains carrier-grade NAT
  100.64.0.0/10, 192.0.0.0/24, 198.18.0.0/15 and TEST-NET; IPv4-mapped IPv6 is
  decoded in any textual form, and an unparseable IPv6 literal is refused.
  Tenant-supplied run endpoints are re-guarded at request time — on the URL
  and every redirect hop actually followed — so a public endpoint redirecting
  to an internal address no longer becomes a pass-through. Builder agents are
  exempt: their endpoint is operator-configured platform infrastructure, not a
  tenant-supplied URL.
- **The agent-builder service's URL transport is public-only per hop
  (#251).** The fetch behind knowledge URL uploads had no per-hop checks —
  the SSRF guard vetted the URL only before submission, so a page public
  when vetted could still resolve or redirect to an internal address at
  fetch time. Each fetch now resolves DNS per hop and requires every answer
  to be a global address (fail-closed), connects to the IP it validated (a
  DNS flip between check and connect is dead), and keeps redirects on the
  submitted origin — scheme included, so `https://` never hops to
  `http://`. Work is bounded: at most 4 requests (3 redirects), a 4 MB
  body, standard ports, a 30s deadline.
- **The SSRF guard classifies RFC 6052 NAT64 addresses by their
  embedded IPv4 (#297).** An address in `64:ff9b::/96` — the
  well-known NAT64 prefix — passed the guard even when its embedded
  IPv4 was private (the 128-bit form reads as public). The guard now
  decodes the prefix and applies the normal private-range rules to the
  embedded address: `64:ff9b::10.0.0.1` is refused, `64:ff9b::8.8.8.8`
  still passes. The agent-builder service's URL transport still
  inherits the upstream classification gap for this form
  (deployment-dependent, tracked upstream).
- **The CopilotKit runtime's global thread-wipe endpoint is unreachable** — `POST /api/copilotkit/threads/clear` is classified as a run by the copilotkit route (POST, not connect/stop), fell through to the runner's `clearThreads()`, which deletes EVERY tenant's runs, run states, messages and metadata with no caller identity to scope by (the runner is server-side). Nothing in the app calls it; the route now refuses it unconditionally, before auth and before any rate-limit accounting could burn a slot on it.
- **The live run stream is redacted with the same rule as persistence** — the `RUN_STARTED` fill (emitted when the backend doesn't echo the input) copies `request.input`, whose context carries the gate-injected secrets (model keys + MCP connector tokens): those streamed to every subscriber while `storeRun` redacted only the persisted copy. Every live event now passes the same `redactReservedEvent` rule before any subscriber sees it, with the reserved set captured inside the runner ALS scope so the redaction never depends on callback timing.
- **Closed the default-plan fallback that handed out the self-host sentinel** — `defaultPlan()` keyed on `BILLING_ENABLED`, so a SaaS deploy without Stripe wired (the exact state a launch passes through) fell back to the unlimited self-host plan for every org. It keys on `SAAS_MODE`: the hosted product's no-subscription default is free, always; `BILLING_ENABLED` only gates checkout.
- **MCP connector URLs now come from a platform-side registry — never the run
  wire.** A wire-supplied URL was an SSRF primitive: the dispatcher would
  connect to attacker-chosen addresses with org tokens attached. Connector
  create/edit now push the endpoint (id, URL, label — never tokens) to the
  platform's connector registry before the local write (a failed push changes
  nothing locally), deletes remove the registry entry first, and the run wire
  carries a connector id + token only. Agent configs reference connector ids;
  agent saves re-register them so a restored platform database can't orphan
  them. The platform skips an unregistered id loudly and ignores any wire URL
  outright.
- **Stale-snapshot agents can actually be saved again** — the run gate's 402 remedy for a snapshot-less row ("open it in the agent builder and save it again") was a dead end: the edit form diffs against the missing snapshot, sending an empty patch (409) or — if one tool was ticked — a partial config that would silently destroy the agent's real tool set. A snapshot-less edit now sends the FULL config (`buildEditPayload` with a null original), so a zero-edit save works, and an amber banner explains why the model/tools/connectors fields start blank.

- **Builder-origin rows can no longer be edited through the generic `PATCH /api/agents/[id]`** — an org admin PATCHing a builder agent there would write fields the registry ignores (endpoint/authMode/jwtSecret) while desyncing the local name/description from the AgentOS component with no sync path. The route now 400s with `AGENT_BUILDER_MANAGED` and points at the builder; DELETE still works (it soft-deletes the remote component). The builder route owns every edit for these rows.
- **Fixed a monetization bug where a 429 burned a daily platform-key run.**
  The builder run gate consumed the daily platform-key quota before acquiring
  a concurrent slot, so a user at their concurrent cap could lose a daily run
  to a 429 with nothing running. The quota is now consumed only after a slot
  is acquired (requirement checks stay first — nothing consumed, nothing
  held), and a failure inside the quota phase releases the slot instead of
  leaking it.
- **Closed a client-supplied credential-injection vector on the run path.** A
  signed-in user could ride a raw run request with a forged connector or BYOK
  context item — the dispatcher would connect to attacker-chosen addresses
  with attacker-chosen credentials, bypassing the run gate. The registry
  middleware now strips any client-sent context item whose key is a reserved
  dependency key before merging in the server-resolved per-run stash: the
  mechanical `*_api_key` family, plus — inside a gated run — the run gate's
  exact delivered key set, covering multi-field credential contracts a name
  pattern can't know. Non-reserved client context still flows; applies to
  every agent, builder or not.
- **Config-declared MCP connectors enforced AgentOS-side (defense in depth)** — the builder writes the agent's referenced connectors into the stored component config (initially keyed by name; the connector-registry redesign above switched configs and the wire to stable **ids** — the bullet above reflects the shipped design), and the platform-os dispatcher refuses any wire `mcp_connectors` key outside that list (fail-closed: warn + skip, the run proceeds without them). The dispatcher enforces the namespace, not the payload — see docs/security.md for the precise trust model. Config carries ids only, never URLs or tokens.
- **SSRF guard on `PUT /api/connectors`** — connector URLs now run `assertSafeUrl` before persisting (the AgentOS fetches connector URLs at run time with the org's token attached; the previous http(s)-only check did nothing against private-IP targets). `ALLOW_PRIVATE_ENDPOINTS=true` preserves localhost MCP servers for self-hosters; SaaS mode hard-locks the guard on.
- **Rate limit on `GET /api/connectors`** — member reads now go through the per-user `agentRead` bucket (writes were already limited).

- **Real-Postgres test coverage via testcontainers** — the five tests that were permanently skipped (pg-mem can't parse `WITH RECURSIVE` CTEs, do cross-statement ROLLBACK, or expose pg_catalog index metadata — the `pg-runner` connect() suite, the `withTransaction` rollback test, the migration index test) now run against a throwaway Postgres container (`lib/db/test-postgres.ts`); they skip with a console note when Docker isn't running, so Docker-less environments stay green.
- **Agent builder (create your own agents)** — members can create and edit agents on the platform AgentOS service (identity, model picker, tool palette, connectors) with BYOK credentials, per-run dependency delivery, run-gate 402s, and a platform-key daily quota.
- **DB-backed, discovery-driven models & tools admin (`/admin/platform`).**
  What the builder offers is now checkboxes: the platform scans agno at boot;
  the admin ticks providers (per-provider model ids), toolkits, and per-model
  attributes. Only the admin's decisions persist (tables start empty; re-tick
  once after deploy); all else derives read-only from the scan; a new
  model/tool is one agno import + a checkbox, no code/env/redeploy. tackui
  proxies it (the platform JWT secret never reaches the browser); validation
  errors surface to the admin as a detail line; members see sanitized copy; a
  Test button probes a model on the platform's env key. Platform-admin-only.
- **The agent builder as the single source of truth for the builder** — the tool palette and the BYOK provider catalog are derived live from the agent builder service (`GET /platform/tools`, `GET /platform/models`); adding a tool or model provider is a builder-side change with zero tackui code (not even env). The `BUILDER_TOOLS`/`CREDENTIAL_PROVIDERS` hardcodes are gone; the run gate is driven by the per-agent requirements snapshot captured at create/update time, and the builder's model/provider key-state badges derive from the same catalogs.
- **API keys page (`/app/credentials`)** — a dedicated BYOK credentials page linked from the account menu (the builder's inline connect forms stay as contextual shortcuts). Saved rows always render from the local DB; add-rows come from the live platform catalog per request (no cache). When the platform is unreachable, a banner explains that saved keys are unaffected and only new keys can't be added — `PUT` is fail-closed against the live catalog, while `DELETE` accepts any saved provider (a provider removed from the catalog shows "No longer supported" and stays deletable).

- **`/agents` is the one agent-management surface — the standalone builder
  pages are gone.** The sidebar's "Create agent"/"Add agent" entries collapse
  into one member-visible "Add agent" icon opening `/agents`, panel open.
  The panel shows the right form per kind — the builder form for
  creating new agents, the endpoint/JWT form for connecting an existing AG-UI
  backend (admins flip the toggle; members get the builder form), and Edit
  opens the row's form (builder rows author-only with "Built with the agent
  builder"; custom rows the admin endpoint form; catalog installs
  curator-managed). The builder rows' dead Test button is gone; the old
  `/app/builder` routes are removed, no redirects.
- **The builder edit form prefills the current instructions** — they were invisible after creation (blank field + "leave blank to keep" semantics, a pattern borrowed from write-only secrets). Instructions aren't a secret: `GET /api/agents/[id]` now reads them back from the AgentOS component config for builder agents (best-effort — an unreachable platform omits the field and the blank-preserve PATCH contract keeps the stored value), the form prefills, and the "leave blank to keep" hint is gone. Owner-editable like every other field.
- **Provider labels read correctly in member-visible copy** — `prettifyProviderLabel` applies a small acronym map ("openai" → "OpenAI", "azure_openai" → "Azure OpenAI", "z-ai" → "Z AI"), so the 402 run-gate banner, key badges, and connect forms no longer say "Openai" or "Api key".
- **The builder's model picker is two dropdowns (provider, then model).** The
  provider decides whose API key a run needs, so it's an explicit first
  choice, and picking one resets the model to that provider's default; the
  model dropdown holds raw ids, so ids with colons (OpenRouter's `:free`
  suffixes) round-trip exactly where the old combined `provider:model-id`
  select mangled them. In edit mode, a saved model or provider the platform no
  longer offers renders as an explicit "(no longer offered)" placeholder with
  a notice that the agent keeps its definition until a replacement is picked.
- **AgentOS misconfiguration is loud again** — `logAgentosWarnings()` existed but was never called (dead code): a deployment with `AGENTOS_BASE_URL` set but no `AGENTOS_JWT_SECRET` booted silently and every builder run failed as an opaque 502. It now runs from `instrumentation.ts` at boot.
- **AgentOS error copy is sanitized at the source.** Failure messages used to
  embed the HTTP method/path, status, and 300 chars of the upstream body,
  surfaced verbatim: a SaaS user saw "AgentOS is unreachable (fetch failed)."
  and an admin's failed model test rendered raw JSON. Messages are now
  end-user-safe ("The agent builder is unavailable right now — please try
  again shortly." for unreachable/5xx, generic for 4xx; the builder-disabled
  503 no longer names the env var); upstream validation text rides a separate
  `detail` field — admin-gated routes return `{error, detail}` so operators
  keep the platform's "why", member routes get the message only. The full body
  is still logged server-side.
- **Model catalog entries whose provider slug doesn't match the model class are dropped (fail-closed)** — each platform model class now declares the credential dep key it resolves (`openai` → `openai_api_key`); a `PLATFORM_MODELS` entry whose provider slug doesn't match (e.g. `z-ai:...` for an OpenRouter-class model) would have passed the pre-run gate but failed at run time when the runner key was injected under a key name the class never reads. The entry is now dropped with a warning, and the operator-facing README documents the contract.
- **Dispatcher run-error events no longer leak raw exception text; MCP
  teardown is cancellation-safe.** The terminal run-error event carries a
  generic message — raw detail (internal paths, URLs, provider errors) stays
  in server logs instead of reaching any signed-in client. Per-run MCP
  connector sessions now close cancellation-safely: a client disconnect can't
  skip the session close or leak an open connection to the MCP server, and the
  per-run credential reset runs on the cancellation path too.
- **The platform catalogs are empty by default** — the AgentOS no longer ships default tools or models: a freshly deployed platform exposes nothing to the builder until the platform admin enables providers/toolkits on `/admin/platform` (see the `/admin/platform` entry above — the old env-allowlist flow is gone). The tool palette, model picker, and the credentials page's Connect-a-key section each get empty-state copy ("The agent builder has no tools yet — a platform admin can enable them in Models & tools.") when a catalog is reachable but empty, while the unreachable banner keeps covering actual fetch failures. Create stays disabled while the model catalog is empty; edit is unaffected.
- **BYOK credentials are multi-field** (migration 0014) — one row per provider
  with a per-field map (the old single-secret column is backfilled then
  dropped; field values are AES-256-GCM ciphertext at rest), matching how
  toolkits take credentials. Connect forms render one password input per field
  of the provider's contract (saving requires every field), and the save
  validates the exact contract — unknown and missing fields are rejected, and
  the save is all-or-nothing (a partial contract would pass the run gate and
  fail mid-run). The run gate delivers one context item per key a contract
  needs; API responses carry field names only, never values.
- **Builder runs are 100% BYOK — the platform-key free tier is dormant** — the run gate no longer exempts platform-tier models or serves platform-fallback tools from the platform env key: `platformTier`/`platformFallback` stay in the requirements snapshot and the platform-key quota wiring stays in place, but the gate ignores both and the daily platform-key quota never fires until Phase 3 publishing wakes them. The builder badges drop the "runs on the platform key" states accordingly (model badges are connected/missing/keyless; tool badges are connected/missing).
- **Pricing page leads with outcomes** — headline is now "Run real AI agents in your browser." (was "Pricing"), tiers show marketing prices that must match the configured Stripe Prices, Free's agent cap line is explicit that it covers catalog installs and your own agents ("Connect up to 3 agents — from the catalog or your own"), and the usage-limit copy was sharpened: Free lists "Daily usage limits on catalog agents (enough to get a feel)" while Pro mirrors it with "Much higher usage on every catalog agent." The upgrade dialog's tier lists match the new page copy.
- **Quota 402 banner carries an inline Upgrade button** — chat run failures with 402 `AGENT_QUOTA_EXCEEDED` / `PLAN_AGENT_LOCKED` render as a calm blue info banner (quota exhaustion isn't an error — red stays for genuine failures like rate limits and removed agents) with an "Upgrade" button beside the message that opens the upgrade dialog, so the conversion ask lands at the paywall moment rather than behind the account menu. The button only renders when an upgrade actually helps: free-plan quota exhaustion (Pro raises the cap) and plan-locked agents (a higher tier always exists); paid plans exhausting a shared paid quota get the countdown without a button, since Team shares Pro's allowance.
- **Quota 402 copy no longer says "daily"** — "You've reached your daily usage limit for this agent." → "You've reached your usage limit for this agent — you can use it again in 5h 12m." (the window is rolling-24h, not calendar-day; the countdown was already accurate).

- **A config edit on a builder row without a requirements snapshot can no longer silently wipe its tools and connectors** — a partial config patch (e.g. model only) on such a row defaulted the unpatched halves to empty and published a config with no tools; it now 409s with "include its model, tools, and connectors", mirroring the model half's existing refusal, and the compensating revert now restores (or clears) the snapshot unconditionally so a failed publish can never leave the local row leading the AgentOS. Unreachable through the app — every create writes a snapshot — this is a guard for hand-edited rows and future create paths. Pinned by tests.
- **Clicking the "Tools" or "Connectors" heading no longer toggles the first checkbox** — the section titles were `<label>` elements, which browsers wire to the first checkbox inside them; they're now proper fieldset/legend headings.
- **Thread rename/delete stop failing silently** — a network error during either action showed nothing; both now surface "Couldn't reach the server — please try again.", the rename/delete buttons also become visible on keyboard focus (they were hover-only, leaving keyboard users tabbing to invisible controls), and the status-dot/info icons are announced by assistive tech (`role="img"` — aria-label on a bare span is ignored).
- **Models & tools: Save is disabled while any enabled provider has no model ids** — the file's own docs claimed client-side blocking, but Save stayed clickable: the server's 400 would reject the entire full-state batch, discarding every other valid change with it. The inline row error + the Save tooltip say what to repair; dead-row clearing is unaffected.
- **Keyless-provider agents actually run now (the fix is complete this time)** — the previous round taught the run gate to skip the key demand for `requiresKey: false` models but missed that the agent store's zod schema didn't declare the field: zod strips undeclared keys on every write *and* read, so every DB-loaded snapshot looked legacy and ollama agents still 402'd with an unsaveable key demand. The schema now round-trips `requiresKey` (optional, never defaulted — absent stays absent so legacy snapshots stay legacy), the create test asserts the full shape, and a store round-trip test pins both directions.
- **The chat shell no longer sits on "Loading agents..." forever** — a failed or non-401 erroring agent-list fetch never set the loaded flag; it now surfaces a retryable "Couldn't load your agents" state with a Retry button (a window focus also refetches, as before).
- **The builder edit form no longer renders a blank provider select when the platform catalog is empty** — the empty-catalog state (the documented default before an admin enables anything) left the saved provider matching no rendered option; it now shows "«provider» (no models are enabled yet)" instead of nothing.
- **Builder PATCH 409s (concurrent edit) now re-converge the local row** — the compensating revert restores only the fields the request actually wrote, and it runs on a 409 too: the AgentOS write was refused, so the local row would otherwise lead the AgentOS. A 409 still surfaces as "This agent was just updated by someone else — reload and try again." Pinned by tests, including that a revert never touches fields the patch didn't change.
- **Internal jargon no longer reaches end users on failure paths.** The
  sidebar's status-dot tooltip told every member the probe "does NOT validate
  AG-UI protocol compliance" (members get plain copy; the admin tooltip keeps
  the detail), a failed reachability probe named an internal route path (now
  "Couldn't check the connection — try again shortly."), an org with zero
  agents threw "Add agents via the /agents admin page" into the run path, 500s
  told users to "Check server logs" (the agents/credentials/connectors/catalog
  routes now say "please try again"), and the catalog 409 leaked its "template
  with the slug" phrasing.
- **Keyless-provider agents are runnable** — the run gate unconditionally demanded a runner key for the model even when the platform catalog marks the provider keyless (`requires_key: false`, e.g. ollama), while the credentials catalog deliberately excludes keyless providers — so an ollama agent 402'd with "add your own Ollama key" that could never be satisfied. The requirements snapshot now carries the model's `requiresKey`, and the gate skips the key demand for it (legacy snapshots without the field keep the old behavior).
- **The models & tools admin page stops losing work silently.** A dirty draft
  now warns on tab close/refresh; a failed post-save refresh shows an explicit
  "Saved — but the page couldn't refresh" with the draft preserved, instead of
  the save looking like nothing happened; a mid-save network failure shows an
  error; a failed catalog load gets a Retry button instead of an empty state;
  open provider rows survive the post-save reload; the draft is frozen while a
  save + refresh is in flight (a keystroke landing mid-flight used to be
  silently reverted); a save with nothing to change is disabled; and a
  partial-failure save says the models half applied instead of implying
  nothing was saved.
- **The edit form no longer claims a saved model is "no longer offered" just because the catalog is empty** — a reachable-but-empty catalog (the documented first-run state, before the platform admin enables anything) made every existing agent's edit page show the removal copy and lock the model select; empty-catalog and removed-model are now distinct states. An enabled provider/toolkit the platform no longer offers can also be unticked again (the dead-row clear path was unreachable because the checkbox was disabled outright — the admin was stuck in a permanent 400 loop), and the builder page's catalog-failure banner gets the same Retry button as the admin page.
- **A failed model test can no longer fail silently** — a client-side fetch exception (proxy down mid-request) in the Test button used to render nothing at all; the row now shows "✗ Couldn't reach the server — try again shortly."
- **Catalog-save warnings are no longer invisible** — the AgentOS PUT response can carry a `warnings` array of soft notes on an otherwise successful save (skipped rows, normalized entries); tackui's proxy dropped it, so the admin saw "Catalog saved." and never learned the save wasn't quite what they typed — the note surfaced later as a member's agent failing to run. The proxy now passes `warnings` through, and the admin page renders them in an amber "Saved with notes" banner that stays until dismissed (the ✕) or the next save — unlike the green notice, it doesn't auto-dismiss, because a warning the admin never saw is the exact failure mode this surface exists to prevent.
- **The admin page is screen-reader navigable** — the 36 accordion headers expose `aria-expanded`/`aria-controls` with panel ids (previously the expansion state was visual-only), provider/toolkit checkboxes and model-row inputs carry accessible names, and the remove buttons no longer rely on `title` alone. A provider slug that outgrows its header now truncates instead of overflowing the card.
- **A corrupt builder row no longer half-registers** — `getAgents()` used a non-null assertion on a builder row's `remoteAgentId`; a row with origin "builder" and a missing remote id (e.g. a failed write) would mint an endpoint of `/agui/undefined` and 404 at run time. Such rows are now skipped like a disabled platform.
- **Malformed percent-encoding in a run path no longer 500s** — extracting the agent id from `/api/copilotkit/agent/{id}/run` called `decodeURIComponent` unguarded; a path segment like `%%` throws URIError and would surface as a 500 on the run path. Malformed encodings now return null (the request is treated as no agent — 404-shaped), keeping the failure contained.
- **Run-failure banners no longer mislabel a paywall or a removed agent as
  "too many requests".** The chat shell's fallback copy for bare 402/410
  failures is now status-specific — "This agent can't run right now." / "This
  agent is no longer available." (the server's own message still wins when it
  has one). Alongside: the dismiss glyph matches the ✕ used elsewhere, the
  inline key-form inputs have accessible names, the catalog Test buttons
  announce which model they test, the "Your agents" list degrades silently on
  a network failure like every other loader, and save/delete on the
  credentials page disable each other.

*(agent-builder service history imported from the agent-warehouse monorepo, where this service lived as `agents/platform-os` until the move above)*

- **The MCP cleanup close is capped like the attach.** When a connector
  handshake times out, the best-effort close of the in-flight session ran
  unbounded — a hung endpoint could hang the close just as it hung the open,
  reintroducing the eternal-spinner / occupied-slot failure the attach timeout
  exists to prevent. The cleanup now gets the same timeout cap, and a
  cancelled cleanup never masks the original failure. The attach-timeout env
  var is also parsed defensively (a typo'd value falls back to the 20s default
  instead of crashing the service at boot) and is documented in
  `.env.example`.

- **Upgrade note for pre-registry deployments:** components created
  before the connector registry carry connector NAMES in their stored
  config; the wire now carries ids and the dispatcher filters against
  the declared list — such agents silently run without their connectors
  until re-saved in the agent builder. Fresh deployments are unaffected
  (nothing to migrate). See the builder docs' connectors section.

- **Nit sweep:** the tool-function index warns when two different toolkits
  expose the same function name (an overlap must be a decision, not a silent
  shadow); the service module no longer builds the whole app at import
  (importing it for tooling no longer opens database connections); and the
  per-agent thread-id contract is documented in the run client's architecture
  doc.

- **The event loop is no longer the bottleneck for blocking catalog work.**
  The dispatcher's pre-stream work (a DB round-trip, a full registry rebuild
  on a revision bump, and agent construction) now runs off the event loop, as
  do the model/tool catalog routes — previously a rebuild stalled every
  concurrently streaming run for its whole duration. The pool bounds its
  acquire wait at 10s and fails fast with a clear timeout instead of piling
  requests up silently.
- **Each MCP connector handshake is capped** (`MCP_ATTACH_TIMEOUT_SECONDS`,
  default 20s, env-overridable): a hung connector endpoint (unreachable
  host, silent drop) no longer holds the run start indefinitely — the
  in-flight session is closed and the run proceeds without the connector,
  same skip-with-warning posture as any other failed handshake. Pinned by
  test alongside the cancellation-leak test.
- **The platform catalog refuses a version-mismatched database at boot.**
  `platform_catalog_version` carries a `schema_version` marker (column
  added idempotently): a fresh database is stamped with the code's version,
  and a mismatch (code deployed against newer tables, or stale tables under
  new code) fails the boot with the remediation in the error instead of
  serving rows it misreads.
- **CORS is now actually absent, not just unconfigured.** Agno's AgentOS
  unconditionally installs CORSMiddleware with its own default allowlist
  (localhost:3000, agno.com domains) — and passing `cors_allowed_origins=[]`
  does NOT help: agno's `resolve_origins` treats an empty list as falsy and
  falls back to those defaults anyway. `build_app` now strips the middleware
  entirely; a test pins that no `Access-Control-Allow-Origin` header is ever
  emitted, even on Origin-bearing requests (the service is
  private-network-only; its only browser-adjacent client proxies
  server-to-server).
- **The smoke test's destructive-boot guard no longer trusts single-label
  hostnames.** A bare hostname (`db`, `postgres`) is NOT proof of a
  container — Railway-style private networks name REAL production databases
  that way, and the old clause let the smoke test's destructive boot run
  against them with no override. Local compose targets now need
  `SMOKE_ALLOW_DESTROY` (testcontainers fixtures are loopback anyway).
- **Deployable as a Railway service**: `agents/platform-os/Dockerfile`
  (same two-stage uv workspace pattern as the sibling agents), and AGENTS.md
  documents the service's Dockerfile path + watch paths.
- **Optional Sentry, env-driven**: `SENTRY_DSN` initializes the FastAPI
  integration at boot (no-op when unset); traces stay off (provider
  streaming dominates latency — request spans are noise at chat volume).
  Documented in `.env.example`.
- **Platform env-key dormancy is now written down where the operator
  reads it**: `.env.example` carries the Tavily-style discipline on
  `OPENAI_API_KEY`/`OPENROUTER_API_KEY` — SaaS leaves them UNSET (the run
  gate 402s without a runner key), because an env key here lets any run
  silently spend the platform's money. The stale "Duplicate model ids"
  CHANGELOG bullet — which described a uniqueness rule the same unreleased
  series later replaced (per-provider ids, same-id doors, binding-pair
  uniqueness) — is removed rather than left contradicting the doors
  bullet.

- **Model bindings refuse to fall back, and the picker can't offer a dead
  row.** A run whose model binding doesn't resolve to a live registry instance
  is now refused — an identity check agno's resolution order can't bypass: its
  fallback would rebuild a keyless model from the serialized dict on a
  registry miss, silently converting a BYOK run into a platform-funded one.
  The refusal runs before anything starts and surfaces the run-error event
  with an actionable, member-safe message. The builder-facing model index is
  built from the same accepted-rows pass as the registry, so a row the
  registry skipped can no longer be saved against and hit the fallback at run
  time.
- **MCP connector URLs resolve from a platform-side registry, never the
  wire.** The platform gains a connector registry (id → URL/label, no tokens —
  tokens stay per-run deliveries) with admin endpoints, written only by the
  app's server-side push. The dispatcher attaches MCP toolkits using the
  registry's URL for the wire's connector id; any URL arriving on the wire is
  ignored outright — a wire URL was an SSRF primitive, connecting
  attacker-chosen addresses with org tokens attached — and an unregistered
  connector id is skipped loudly (the run proceeds without it, same posture as
  a failed handshake).
- **Review-pass hardening for the doors feature.** Discovery now accepts
  single-file model modules (a module defining `Model` subclasses directly) —
  the export filter only matched the package layout and silently dropped such
  modules with no skip line. The catalog PUT now enforces the registry binding
  invariant: two rows sharing both a model id and an effective binding name
  are rejected with the collision named, so a model always resolves to exactly
  one instance.

- **The per-provider model wrapper cache keys on the provider class, not the
  module.** A doors-feature regression: the cache key was identical for every
  door of one vendor, so the `openai-responses` row was built as a chat
  wrapper — a chat run silently lost the row's attributes (tool runs on the
  chat door 400'd again), and a responses run matched nothing and fell back to
  a plain instance on the PLATFORM's env key, a silent BYOK bypass. The cache
  now keys on the provider class, so same-id doors produce one wrapper per
  class and each binding resolves to exactly its own instance.

- **Model discovery offers every class a module defines — no canonical
  picks.** The canonical-class map (which silently skipped multi-class
  modules) is gone: every concrete `Model` subclass an agno module exports is
  offered, slug derived from where agno defines it — the module's own file
  keeps the bare slug, another file gets `<module>-<defining-submodule>`. A
  slug change from an agno reorganization is a fail-closed dead row the admin
  re-enables, never a silent redirect. One vendor's doors share one credential
  — `dep_key` derives from the agno module, not the slug. The model index keys
  by `(provider slug, id)`, the PUT enforces that pair's uniqueness
  (duplicate-id rule now per-provider).
- **UPGRADE NOTE (slug renames):** deployments with saved catalog rows
  under the old bare slugs (`openai`, `azure`) now have dead rows — the
  rebuild skips them with a warning and the admin page lists them as
  "No longer available" (their checkbox is disabled). Re-enable the same
  models under the new slugs (`openai-chat`, `azure-openai-chat`); any
  per-model attributes (e.g. `reasoning_effort=none`) must be re-entered.
  Nothing runs broken in the meantime: a dead row serves nothing and
  agents bound to it fail closed at run time.
- **The smoke test can no longer destroy prod data.** It used to blanket-merge
  a sibling project's `.env` into its environment — pulling in a production
  `DATABASE_URL` that satisfied the boot check and was then DROPped by the
  destructive boot (catalog tables, sessions, memories, learnings). That file
  is now read key-only (a production `DATABASE_URL` can only come from the
  service's own config), and the destructive boot refuses non-throwaway
  targets — loopback/container hosts only — unless `SMOKE_ALLOW_DESTROY=1` is
  set, with the guard re-asserted immediately before the drops.
- **The catalog runs on a connection pool:** every `catalog.py` operation
  — including each run's revision check — used a full TCP/TLS
  connect+close per call; a lazily-created `psycopg_pool.ConnectionPool`
  (one per DSN, min 1 / max 8, 5s connect timeout, created on first
  CatalogDB use — never at import) serves them all now, with identical
  context-manager semantics. The dep is `psycopg[binary,pool]`, and the
  dead `psycopg2-binary` is removed (agno rewrites `postgresql://` to the
  psycopg3 `postgresql+psycopg` dialect — no psycopg2 anywhere).
- **Rebuild stamps the revision it snapshotted.** The registry rebuild read
  the revision after the row reads, so a write committing in between was
  stamped as already built and a non-self writer's change never triggered a
  rebuild until the next write — permanent staleness. The rebuild now reads
  revision and rows over one transaction and stamps that captured revision;
  the in-place registry swap also builds its fresh lists first and
  bulk-assigns, keeping the residual race window to one request at worst.
- **MCP attach no longer leaks sessions on client disconnect:** a
  cancellation during the attach phase (disconnect before the first byte
  streams) escaped the old `except Exception` (CancelledError is a
  BaseException) without closing the in-flight toolkit, and the partial
  attach progress was lost with the local list. `_attach_mcp_connectors`
  now appends every opened toolkit to a CALLER-OWNED list immediately
  after its handshake (survives the raise; the generator's shielded
  teardown closes them) and closes the in-flight toolkit best-effort
  before re-raising. Regression test cancels the task mid-attach and
  asserts both closes happen.
- **Smaller fixes:** the model env scan matches only assignment-shaped lines
  (a docstring merely mentioning another `*_API_KEY` can no longer misderive
  the platform env key); attribute coercion rejects non-finite floats
  (nan/inf); a credential value that decodes to a non-string is logged as
  "sent but not a string — treating as missing" instead of being silently
  dropped; and the service's `.env.example` points at the frontend's
  `/admin/platform`.
- **SQLite → Postgres:** the whole service now runs on the owner's
  `DATABASE_URL` Postgres (Neon for prod, local Postgres for dev). Agno's
  session store moves to its Postgres DB (auto-creates its schema and tables),
  and the catalog store is rewritten onto psycopg; the `PLATFORM_OS_DB_FILE` /
  `PLATFORM_CATALOG_DB_FILE` env vars are gone. Model `attrs` moved to a
  native JSONB column — malformed JSON is now rejected by the database at
  write time, so a corrupt row can no longer brick the catalog endpoints and
  every run request. The rebuild-time fail-closed skips for unconstructible
  and credential-bearing rows are unchanged.
- **Model-entry grammar guard:** a `key=value` token that is not trailing —
  e.g. `openrouter:…:max_tokens=100:free`, an attribute typed before the
  `:free` suffix — is now rejected with a 400 instead of being glued into
  the model id. The old parse persisted a bogus `…:max_tokens=100` id that
  construct-checked fine and silently mutated into a different row on the
  next admin save (the client's round-trip drops the token).
- **Credential-attribute rejection re-applied at rebuild:** the
  rebuild-time re-validation of stored rows (`_validate_attrs`) now also
  rejects credential-shaped attrs, so a row hand-inserted with
  `attrs = {"api_key": …}` (direct DB edit or downgrade) is skipped with a
  warning instead of being served as a shared platform fallback key.
- **More grammar guards:** a mid-id `tier` token
  (`openai:model:tier:free`) and empty segments (`openai::gpt-4o`) are now
  rejected with a clear 400 instead of being silently glued into the id /
  silently filtered. The old parse persisted a bogus id with the tier flag
  dropped, and let a doubled colon change nothing while the admin thought
  it saved. Legit trailing orders (`provider:id:tier`,
  `provider:id:k=v`, either order) and colon-bearing ids (OpenRouter
  `:free` variants, `ft:gpt-4o-mini:org:suffix:ab12`) still parse.
- **Model-test probe is capped:** `POST /platform/test/model` now sends a
  30s timeout and a small `max_tokens` budget (64, explicit attrs win)
  whenever the model class accepts them — previously a class without a
  typed timeout fell back to the OpenAI SDK's ~10-minute default, and no
  token cap existed at all, while the client's proxy times out at 10s.
- **Dependencies:** the package now declares `agno[mcp,…]` (the
  dispatcher's MCP connectors import `agno.tools.mcp` — previously
  resolved only via a sibling workspace package, so a fresh
  `uv sync --package agents-platform-os` yielded a broken MCP feature) and
  `fastmcp` as a dev dependency (the test suite imports it directly).
- **Same-module toolkit collisions are surfaced:** two Toolkit subclasses
  in one agno module with different function sets silently overwrote each
  other in the discovery map; the overwrite is now logged like the
  cross-module dedupe (which one wins is unchanged). Plus dead-code
  removal (`models.py` unreferenced OpenAI client imports, a never-true
  `origin is Optional` check in `discovery.py`) and a `.env.example` for
  the service (default port documented as 7778).
- **Registry rebuild is swap-lock-protected:** `CatalogState.ensure_current`
  / `refresh` now hold a `threading.Lock` around the
  staleness-check → rebuild → registry-swap sequence (double-checked inside
  the lock). FastAPI's sync endpoints run in a threadpool, so two
  concurrent requests could both see a stale revision, both rebuild, and
  race the in-place swap — wasted rebuilds at best, an interleaved
  registry at worst. The common current-registry path stays lock-free.
- **Attribute values cannot contain `:` — rejected honestly:** a value
  like `base_url=http://localhost:11434` is tokenized at every colon and
  the tail lands in the model id; the entry is now rejected with a 400
  naming the attribute and stating the delimiter rule (nothing truncated
  is ever stored; the misplaced-attribute typo keeps its generic message).
  Related fix: `_coerce` now tries each member of a multi-member `Union`
  (e.g. `base_url: Union[str, httpx.URL, None]`) instead of falling through
  to `json.loads`, so union-typed attributes accept plain strings —
  previously every string value failed with an opaque "expects Union".
  Documented in the README's Known limitations.
- **Anonymous-401 pinned per `/platform` route:** every admin/builder
  `/platform/*` route is now pinned to answer 401 with no Authorization
  header (and 401 — not 403 — for a present-but-invalid token), with an
  inventory test that fails when a new platform route ships unpinned.
- **Silent drops now warn:** disabling a provider the deployment can no
  longer produce clears its dead row, and the save response's `warnings`
  now says so (previously the provider vanished from the catalog with no
  record of why). The disabled-provider-with-ids warning path is now
  asserted by test, and the model-test endpoint re-raises deliberate
  `HTTPException`s instead of re-wrapping them into "test failed: …" /
  "does not construct (HTTPException: …)" noise.

## [2.0.0] — 2026-10-17

### Added
- **Agent catalog (one-click agent installs, managed-plugin model)** — a curated, platform-admin-managed catalog of agent templates (`agent_templates` table, migration 0010) that any workspace can install with one click: an in-app page at `/app/catalog` (Add / Added ✓ / 🔒 plan-locked states; long card copy clamps with a Show more toggle so a 2000-char description can't stretch the grid; descriptions render typed line breaks, taglines are single-line), entry points in the chat sidebar's Agents header (book icon) + chat empty state, and a template-CRUD section on the platform-admin `/admin` page. Templates require a non-empty `tagline` + `description` (published cards can't be blank) and the optional `icon` must be a single emoji. Installed agents are **references, not copies**: the runtime resolves endpoint/auth live from the template on every run, so template edits (endpoint fixes, secret rotation, renames) propagate to every org with no user action — display copy too (the sidebar shows the live tagline/description/icon; the row's avatar is the live emoji, or a first-letter placeholder when the template has none). Install is idempotent — re-installing refreshes the snapshot in place, agent id preserved. Managed agents are **fully locked** (any PATCH → 400 `AGENT_MANAGED`; only Remove offered) and their `endpoint` is stripped from all API responses — curator backend URLs never reach the client. Works in both SaaS and self-host.
- **Catalog run gates (both modes) + monetization gates (SaaS-only)** — `checkCatalogRunGates` in the copilotkit run path: tombstoned agents → 410 `AGENT_REMOVED`, deactivated templates → 402 `AGENT_UNPUBLISHED` (the reversible kill switch) — both in every mode. Then SaaS-only: `requiredPlan` enforcement (402 `PLAN_AGENT_LOCKED`, catches post-install downgrades) and **per-tier rolling-24h per-user quotas** (402 `AGENT_QUOTA_EXCEEDED` with a "you can use it again in 5h 12m" countdown) — the cap picked by the org's plan: free → `freeDailyQuota`, pro/team → `paidDailyQuota` (one shared paid value; Team members get Pro's allowance; migration 0012 adds the column; nullable = uncapped). Usage limits surface only in the run 402 and on the pricing page — never on catalog cards. The sidebar annotates gated installs with a 🔒 Pro/Team chip (covers gated-after-install and downgrade-after-install). Quota counts come fresh from the run log on every run — attempts that never reach a backend don't consume it.
- **Template tombstones (migration 0011)** — deleting a template stamps its installed copies `agents.template_deleted_at` instead of deleting them: users keep browsing past conversations (a "Removed" chip in the sidebar; history replay works via the row's last-synced config), new runs are 410'd at the route before anything reaches the backend, and the org can clean up via the normal Remove. Tombstones never count toward the plan's agent cap (`countAgents` excludes them). Deactivation (`is_active = false`) stays the reversible kill switch.
- **Public `/catalog` marketing page (SaaS-only)** — server-rendered catalog with per-template `#slug` anchors for shareable deep links to individual agents (cards use the same tagline/description clamping as the in-app grid — the server emits the clamped `<p>`, the client adds the Show more toggle). Session-aware CTAs — uniform **"Get started"** → `/signup` when signed out (no per-card tier signals), **"Open in TackUI"** → `/app/catalog` when signed in; self-host redirects to `/app` (like `/pricing`); proxy allowlists it under SaaS mode. Pricing tiers now mention catalog usage qualitatively ("Catalog agents with daily usage limits" on Free / "Much higher daily limits on catalog agents" on Pro; Team inherits it via "Everything in Pro").
- **Marketing discoverability for `/catalog`** — "Agents" nav + footer link on all marketing pages (session-agnostic; the catalog page adapts its own CTAs) and a static catalog strip on the landing (copy + "Browse the agent catalog →" button — no live template data, so it renders the same regardless of catalog size). Per-page metadata (title + description) on all five marketing pages (landing, `/catalog`, `/pricing`, `/terms`, `/privacy`) so tab titles and shared-link previews no longer fall back to the root default.
- **Per-agent JWT auth (HS256)** — optional `authMode: "jwt"` per `agui` agent: the runtime mints a short-lived JWT (`sub` = the authenticated user's Better Auth id, `exp` +1h) signed with the agent's `jwtSecret` and sends it as `Authorization: Bearer <token>` on every run. Optional `jwtScopes` claim for backends with authorization (RBAC) enabled. `jwtSecret` is write-only (`PublicAgent.hasJwtSecret: boolean` replaces the raw value); encrypted at rest when `DB_ENCRYPTION_KEY` is set (see Security below).
- **User identity forwarding** — the runtime injects the authenticated user's id into `input.forwardedProps.user_id` on every `agui` run (Agno's convention for per-user memory/sessions). Done server-side per-request in `lib/agents/registry.ts`; client-supplied `forwardedProps` are preserved. Sent in both auth modes — when a JWT is present the backend pins to `sub`, otherwise it uses `user_id`.
- **Optional Umami analytics** — self-hosted web analytics integration (no-op when unset); CSP `script-src` origin wired accordingly.
- **Branded icon set** — thumbtack favicon (`app/icon.svg`, theme-aware via `prefers-color-scheme`), generated apple-touch icon + OG/Twitter social-share cards via `next/og` (no committed binaries), `metadataBase` from `BETTER_AUTH_URL`; removed the dead `COPY public/` Dockerfile line that broke builds with an empty `public/`.
- **Social provider icons** on the Google/GitHub sign-in buttons.
- **Sidebar agent avatars** — every chat-sidebar row leads with an avatar: the agent's emoji icon live-stamped from its catalog template, or a first-letter placeholder when there's no icon. Status dots ride the avatar's corner (white-ringed overlay) in both sidebar modes, and rows align now that every row has one.
- **Responsive UI** — drawer sidebar, mobile-friendly tables, compact back button on small screens; responsive landing navbar + hero.
- **Landing page expansion** — product mockup, bento grid, how-it-works section, scroll reveals; theme toggle added to the marketing header.
- **Active press feedback** on public-facing buttons.

### Changed
- **Agent `description` is now enforced as required** — the zod schema only rejected oversized descriptions; empty ones passed despite being documented as required. Create + PATCH now reject empty/whitespace-only values (trimmed at the boundary), and the `/agents` form marks the field required.
- **Test-connection results auto-dismiss** — the ✓/✗ reachability badges on `/agents` + `/admin` clear after ~5 seconds (successes included) instead of lingering. The chat sidebar's persistent status dots remain the always-on status surface — now for manually-added agents only: managed (catalog) agents have no client-visible endpoint to probe, so they render no dot (the avatar's corner carries state flags instead: amber = Paused, blue = plan-locked).
- **Forms on `/agents` no longer auto-open** — the agent and catalog-template forms are hidden by default behind a quiet "+ Add agent" / "+ New template" button on each section's heading row (Cancel closes; a successful submit closes too; Edit opens the form pre-filled and scrolls it into view). Arriving via the chat sidebar's + icon (`/agents?add=1`) opens the add-agent form automatically. Empty states carry an inline first-agent/first-template button. The page now leads with the data instead of a wall of inputs. Also fixes the "Configured agents" section's missing bottom margin (invisible in 1.0.0 when it was the last section, crowded once more sections stacked below).
- **Sidebar actions moved into the AGENTS header; `/admin` page split** — the chat sidebar's stacked footer links are gone: "Browse catalog" is now a book icon and "Manage agents" a + icon on the Agents section header (book for everyone, + gated to `canManage` and links to `/agents?add=1` which auto-opens the add-agent form; collapsed mode mirrors this under the agent-avatar stack) — the footer is down to avatar + theme. `/agents` is now purely workspace agent management; the platform-admin tools (catalog templates + user management) moved to a new gated `/admin` page ("Admin settings"), linked from the account menu's Admin section (and from the solo-mode avatar's new mini menu, which replaces the previously static synthetic-admin badge).
- **Tool-call rendering rewrite** — the `useRenderTool` wildcard now renders inline ChatGPT/Claude-style activity rows: status icon (spinner → ✓/✗), humanized tool name, inline arg preview; the expanded panel shows arguments as key-value rows and results as rendered markdown (`react-markdown` + `remark-gfm`), HTML tables (array-of-objects), pretty JSON, or plain text. Results that arrive JSON-escaped (literal `\n` / `\"` / `\uXXXX` — e.g. Agno/Tavily) are decoded first via `normalizeResultString` (conservative gate: zero real newlines + escape artifacts present). No size caps — only a visual height clip with Show all/Show less; `useMemo` + `React.memo` keep big results parsing once. Pure helpers live in `lib/tools/format.ts` (40 tests).

### Removed
- **`langgraph` agent kind** — the LangGraph Platform API integration (`LangGraphAgent` + Graph ID / LangSmith API Key fields) shipped in 1.0.0 without ever being smoke-tested against a real deployment. Removed rather than ship an admin-UI option that may silently not work; LangGraph users are served via `ag-ui-langgraph`. Migration 0008 deletes existing `kind='langgraph'` agent rows and drops the `graph_id` + `langsmith_api_key` columns (the langsmith secret's entire write-only stripping surface existed solely for this kind). Restore from git history when there's real demand (plus the missing smoke test).
- **Agent `kind` field removed entirely** — with `langgraph` gone, `kind` had exactly one legal value: a constant column, a single-value schema, and a one-case registry switch. Migration 0009 drops the `kind` column. POST/PATCH bodies that still send `kind` are accepted and discarded (zod strips unknown fields); the reachability probe no longer expects it (it was validated but never read); the admin sidebar no longer renders a kind badge. When a second kind is genuinely demanded, re-add the column + adapter in the same migration as its config fields.

### Fixed
- **Markdown tables in chat rendered broken** — Streamdown 1.6.x (pinned transitively by CopilotKit) stamps the inner `<table>` element with its wrapper's `data-streamdown="table-wrapper"` attribute via a prop-spread bug, so CopilotKit's stylesheet applied its `display: flex` wrapper rule to the table itself — destroying the table's column grid: header and body columns sized independently (header text not aligned over body cells), rows shrink-wrapped to content width inside the full-width box (dead space to the right), and a black gap between the header band and the first row. `app/globals.css` forces the real table back to `display: table` (the selector only matches the buggy attribute shape, so it goes dormant once streamdown is upgraded past 1.6.x), plus table polish: tables hug content instead of stretching full-width (wide tables still scroll via the wrapper's `overflow-x-auto`), solid header band, transparent body rows on the existing hairline separators instead of the stacked translucent tints, and a touch more horizontal cell padding (20px vs CopilotKit's 16px) so the outermost text doesn't sit against the hairline border.
- **Mobile marketing pages had no sign-in entry point** — the mobile nav in `MarketingLayout` rendered only a "Sign up" CTA when signed out ("Sign in" existed solely in the desktop nav), so mobile visitors had to go through the signup page to reach `/login`. A text "Sign in" link now sits beside the "Sign up" button on all four marketing pages (`/`, `/pricing`, `/terms`, `/privacy`).
- **Better Auth per-IP rate limiting behind proxies** — `ipAddress` headers configured so Better Auth's own limiter resolves the real client IP instead of the proxy's.
- **`/pricing` public under SaaS mode** — the proxy cookie gate now allows it (was redirecting signed-out visitors to `/login`).
- **Pricing page Team tier deduped** — the Team card listed "Priority support" separately despite "Everything in Pro" already covering it. Removed, and the upgrade dialog's feature lists now match the pricing page.
- **AG-UI no longer breaks across lines** in landing page headings.
- **Arabic/Quranic glyphs** now render via the Amiri font fallback instead of falling back to a Latin font.

### Security
- **Encryption at rest for agent JWT secrets** — `jwtSecret` values are stored as AES-256-GCM ciphertext (`enc:v1:<iv>:<ciphertext>:<tag>`, `lib/crypto/encrypt.ts`) when the new `DB_ENCRYPTION_KEY` env var is set (32-byte hex, `openssl rand -hex 32`), so a leaked DB dump/backup alone no longer exposes backend JWT verification keys. Encryption/decryption is contained inside `lib/agents/agent-store.ts` (write boundary encrypts, read boundary decrypts) — the registry, API responses, and blank-preserve PATCH flow work unchanged. An idempotent boot pass (`lib/crypto/backfill.ts`, wired into `instrumentation.ts`) re-encrypts legacy plaintext rows automatically. Unset key = documented plaintext fallback with loud boot warning. Per-row decrypt failure (rotated key, tampered value) degrades gracefully — the agent is treated as secret-less and the rest of the app is unaffected. Rotating the key requires re-saving each agent's JWT secret.

### Docs
- README cleanup + rename agent_frontend → tackui; Docker Compose V2 syntax + migration note; self-hosting note for same-host agent backends; placeholder GitHub links replaced with the actual repo URL; legal-page updates (account deletion claims, hardcoded "Last updated" date); AGENTS.md updates (Conventional Commits, branded icon set).

### Environment
- New optional env var: `DB_ENCRYPTION_KEY` — 32-byte hex key (`openssl rand -hex 32`) used to encrypt agent JWT secrets at rest (see Security above). Unset = documented plaintext fallback with a loud boot warning.
- New optional env vars: `NEXT_PUBLIC_UMAMI_URL` + `NEXT_PUBLIC_UMAMI_WEBSITE_ID` — self-hosted Umami web analytics (no-op when unset). `NEXT_PUBLIC_*` vars are baked at build time, so the prebuilt image can't enable them (see the README's build-time vs runtime note).

## [1.0.0] — 2026-09-09

Initial public release.

### Added
- **Streaming chat** — token streaming, multi-turn, cancel/resume (AG-UI protocol over SSE via CopilotKit)
- **Human-in-the-loop interrupts** — `useInterrupt` approval cards
- **Multi-agent switching** with per-agent threads (`AgentChat` wrapper keys `CopilotChat` by `agentId + threadId`)
- **Tool-call visualization** — `useRenderTool`
- **Postgres-backed thread runner** with conversation persistence (`PostgresAgentRunner` — extends `AgentRunner` from `@copilotkit/runtime/v2`, smart-replay `connect()` filters `RUN_ERROR` events, in-memory cache bridges the sync `LocalThreadEndpointRunner` interface to async PG)
- **Multi-conversation sidebar** — `useThreads` + auto-refetch on run completion, inline rename + delete (`PATCH/DELETE /api/threads/[id]`)
- **Dynamic agent registry** — DB-backed `getAgents()` factory + `/agents` admin UI with add/edit/delete + test connection + sidebar status dots. No restart needed when adding/editing/removing agents. Agent kind dropdown shows labeled options ("AG-UI / Generic", "LangGraph Platform") with descriptions; Graph ID + LangSmith API Key fields only appear when `langgraph` is selected.
- **Collapsible sidebar** — icon-only mode with smooth width transition, persisted to localStorage
- **LangGraph + Agno + raw AG-UI backends** wired first
- **Authentication (Better Auth):** email/password, Google/GitHub OAuth, OIDC SSO (Keycloak/Authentik/Okta/Entra), admin/member roles, per-user + per-org thread scoping, `AUTH_DISABLED` solo mode, first-user-is-admin bootstrap, user management admin UI, personal-org pattern (every user gets a workspace on signup via the `organization` plugin)
- **Multi-tenant org scoping** — `org_id` NOT NULL on `agents` + `thread_metadata`, all queries scope by the user's active org, org-level agent management (`canManageAgents`), solo mode creates a real org row on boot
- **Workspace member management** — `/app/members` page: roster via `listMembers` with role badges; remove a member (inline confirm); change a member's role (member↔admin↔owner) via `updateMemberRole` — enables ownership transfer; cancel a pending invitation; self-leave via `removeMember`; non-admins see only the roster + their own Leave button
- **SaaS mode (`SAAS_MODE`)** — same codebase as OSS self-host, gated by one env var. SaaS-only paths are inert when unset. SaaS pages (`/`, `/terms`, `/privacy`, `/pricing`, cookie notice) render at request time (`force-dynamic`), reading the live env var instead of build-time values.
- **Billing (Stripe flat subscriptions, SaaS-only):** Free / Pro / Team plans with per-plan agent + seat caps. Webhook receiver is signature-verified, bypasses the cookie gate, returns 500 on handler errors so Stripe retries transient failures.
- **Plan enforcement (SaaS-only):** `checkAgentCountLimit` (POST `/api/agents` 402s at cap), `checkMemberCountLimit` (invite path 402s at seat cap), `checkCanCreateOrg` (always allowed — workspace creation is free), plan-derived `runsPerMinute` + `concurrentRuns` overrides fed to the rate-limit middleware
- **Org switcher + invitations** — `org-switcher.tsx`, `invite-dialog.tsx`, `new-workspace-dialog.tsx`, `upgrade-dialog.tsx`, `/app/invitations` page
- **Marketing + legal pages (SaaS-only)** — `landing.tsx`, `/pricing`, `/terms`, `/privacy`, `cookie-notice.tsx`; session-aware buttons ("Go to app" for signed-in users instead of "Sign in to upgrade")
- **Email verification + password reset** — env-gated via `RESEND_API_KEY`. `sendOnSignIn: false` (verification email not auto-sent on every login); login page catches the 403 "email not verified" error and shows a "Resend verification email" button
- **Error tracking** — `@sentry/nextjs` integration (server + client + edge configs). No-op when `SENTRY_DSN` is not set. Error boundaries call `Sentry.captureException`. Trace sampling via `SENTRY_TRACES_SAMPLE_RATE`.
- **Error boundaries** — `app/error.tsx` (child-segment errors) + `app/global-error.tsx` (root layout failures, replaces `<html>`/`<body>`)
- **Server-side structured logging** — `[copilotkit] handler error`, `[runner] run failed`, `[reachability-probe] fetch failed`, `[billing-webhook] ...`, `[ratelimit] watchdog force-released concurrent slot`
- **Marketing layout** — `components/marketing-layout.tsx`, shared header/footer for SaaS marketing pages. Session-aware nav: "Go to app" for signed-in users, "Sign in" + "Sign up free" for signed-out.
- **Landing page redesign** — Linear/Vercel style with blue accent: radial glow, gradient headline, SVG feature icons, "Built on" trust section, final CTA. CSS animations (`fade-in-up`, `pulse-glow`) in `globals.css`.
- **"Need an agent backend?" links** on the admin page + chat empty state + README, pointing to the [AG-UI quickstart](https://docs.ag-ui.com/quickstart/server) + [19 integration packages](https://github.com/ag-ui-protocol/ag-ui/tree/main/integrations).
- **Security hardening:** `langsmithApiKey` stripped from all GET responses (`PublicAgent.hasLangsmithApiKey: boolean`); SSRF guard on agent create/edit (`lib/net/safe-fetch.ts` + `ALLOW_PRIVATE_ENDPOINTS` opt-in); security headers in `next.config.ts` (CSP, HSTS, X-Frame-Options, Referrer-Policy, Permissions-Policy, `poweredByHeader: false`); `BETTER_AUTH_SECRET` throws on boot if unset when auth enabled; open-redirect fix (`safeRedirect()` in login page); `/api/health` liveness endpoint (bypassed by proxy cookie gate); error-message masking on reachability probe
- **Rate limiting (two-layer):** per-IP global flood protection in `proxy.ts` (300/min) + per-user route-level limits in `lib/ratelimit/` (20 runs/min, 3 concurrent SSE streams, 10/min probe/mutations, 60/min reads). Better Auth `rateLimit` config (sign-in: 10/min, sign-up: 5/min per IP). 429 responses with standard `X-RateLimit-*` headers. Client-IP resolution checks `CF-Connecting-IP` first (Cloudflare → Traefik setups overwrite `X-Forwarded-For`), so the counter doesn't split across edge IPs.
- **Dockerfile + docker-compose.yml** — multi-stage build, non-root user, standalone Next.js output, Postgres 16 with healthcheck, app healthcheck wired to `/api/health`
- **In-memory test suite** — vitest + `pg-mem` (no Docker required, no cleanup needed between runs). 324 tests covering API routes, stores, billing, ratelimit, SSRF, auth, email templates, plan enforcement.

### Security
- **SSRF guard on reachability probe:** `POST /api/agents/reachability-probe` now applies `assertSafeUrl`. Previously any logged-in user could make the server issue an outbound GET to any URL — including cloud-metadata endpoints. Any logged-in user can still probe (the sidebar's status dots need it for members too), but only public URLs are allowed.
- **Mask internal errors on agent POST:** `POST /api/agents` no longer returns raw `err.message` on non-23505 failures (could leak DB topology / schema details). Now returns a fixed message and logs the detail server-side.
- **Pin session-cookie `secure` flag:** `betterAuth()` now sets `advanced.defaultCookieAttributes.secure = NODE_ENV === "production"` explicitly, instead of relying on Better Auth's `secure: "auto"` default (which depends on proxy header forwarding).
- **Webhook orgId cross-check:** Stripe webhook handler now cross-checks `sub.metadata.orgId` against `getOrgIdByCustomerId(sub.customer)` and drops the event on mismatch — defense against Stripe-account compromise attempting to re-attribute a subscription to a different org.
- **`X-Forwarded-For` spoofing fix:** `proxy.ts` now takes the Nth-from-right entry (configurable via `TRUSTED_PROXY_HOPS`, default `1`) instead of the leftmost. A malicious client can no longer override the rate-limit client IP by prepending `X-Forwarded-For: fake-ip`.
- **Concurrent-run watchdog:** `acquireConcurrent` now force-releases the rate-limit slot after `CONCURRENT_RUN_TIMEOUT_MS` (default 10 min) if `release()` was never called. Prevents slot leaks when a client opens a run and drops TCP without triggering `ReadableStream.cancel()`. The actual SSE stream / agent run is NOT cancelled — only the counter is decremented.
- **Empty webhook secret → null:** `getWebhookSecret()` now treats empty-string `STRIPE_WEBHOOK_SECRET` as `null` (was `""`), preventing silent signature-verification failures + Stripe's infinite-retry storm.
- **Defensive solo-mode secret fallback:** `AUTH_SECRET` const makes the `"solo-mode-no-sessions"` fallback unreachable by construction when `AUTH_DISABLED !== true` — guards against a future refactor removing the boot-time throw.
- See the README [Security](./README.md#security) section for the full posture: SSRF guard, rate limiting, session-cookie flags, `BETTER_AUTH_SECRET` enforcement, open-redirect protection, security headers, secret handling, known limitations.

### Added (OSS release)
- `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`
- `.github/workflows/ci.yml` — lint + tsc + test on push/PR (pg-mem in-memory, no Postgres service)
- `.github/PULL_REQUEST_TEMPLATE.md`, `.github/ISSUE_TEMPLATE/bug.yml` + `feature.yml`, `.github/dependabot.yml`
- `package.json` metadata: `license`, `repository`, `author`, `engines`, `bugs`, `homepage`, `description`
- `CHANGELOG.md` (this file)

### Environment
- New optional env var: `TRUSTED_PROXY_HOPS` (default `1`) — number of reverse-proxy hops in front of the server, used to resolve the real client IP from `X-Forwarded-For`. Set to `2` for Cloudflare → Nginx → app, etc.
- New optional env var: `CONCURRENT_RUN_TIMEOUT_MS` (default `600000` = 10 min) — watchdog timeout for concurrent-run rate-limit slots. Floor is `60000` (1 min). Override if your agents do legitimately long research runs.
