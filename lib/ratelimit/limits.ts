/**
 * Numeric env override for one limit's max — e.g. AGENT_READ_RATE_MAX.
 * Self-hosters with many humans on one busy single-instance deployment
 * legitimately outgrow per-user read presets; the E2E harness sets this
 * because its entire suite is ONE shared user charging the same buckets
 * from ten routes (see docs/e2e.md "The auth budget" — without it the
 * 15-test run trips the agentRead cap by design). Read once at module
 * load (the same boot-time contract as lib/config) — never per request.
 * Only a positive integer overrides; junk, zero, and negatives keep the
 * preset so a typo can't silently disable a limit.
 */
export function maxFromEnv(envName: string, fallback: number): number {
  const raw = Number(process.env[envName]);
  return Number.isInteger(raw) && raw > 0 ? raw : fallback;
}

/**
 * Named rate-limit presets. Each defines a max count and a window in ms.
 * Used by the route handlers and proxy to enforce consistent limits.
 *
 * Limits are deliberately generous for reads and tight for expensive
 * operations (agent runs, SSRF-adjacent probes, mutations).
 */
export const LIMITS = {
  /** GET /api/threads — paged conversation history. */
  threadRead: { max: 120, windowMs: 60_000 },
  /** Per-user: agent run requests (POST /api/copilotkit). 20/min. */
  copilotkit: { max: 20, windowMs: 60_000 },
  /** Per-user: concurrent in-flight SSE streams. 3 at a time. */
  copilotkitConcurrent: { max: 3 },
  chatAttachmentUpload: { max: 12, windowMs: 60_000 },
  chatAttachmentWorkspace: { max: 60, windowMs: 60_000 },
  chatAttachmentRead: { max: 120, windowMs: 60_000 },
  dataSourceResultRead: { max: 60, windowMs: 60_000 },
  dataSourceResultExport: { max: 8, windowMs: 60_000 },
  dataSourceResultRerun: { max: 6, windowMs: 60_000 },
  /** Per-user: reachability probe (outbound fetch). 30/min. */
  reachabilityProbe: { max: 30, windowMs: 60_000 },
  /** Per-user: agent mutations (POST/PATCH/DELETE /api/agents). 10/min,
   *  AGENT_MUTATE_RATE_MAX-overridable (same contract as agentRead
   *  above): the catalog's install/template routes share this bucket
   *  with agent CRUD, and one busy deployment (or one e2e suite) where
   *  several surfaces mutate in the same minute legitimately outgrows
   *  the member-facing preset. */
  agentMutate: {
    max: maxFromEnv("AGENT_MUTATE_RATE_MAX", 10),
    windowMs: 60_000,
  },
  /** Per-user: agent reads (GET /api/agents — and the ten other routes
   *  that charge this bucket: agent detail, catalog, connectors,
   *  credentials, models, tools, can-manage-agents). 60/min by default,
   *  AGENT_READ_RATE_MAX-overridable (see maxFromEnv above). */
  agentRead: {
    max: maxFromEnv("AGENT_READ_RATE_MAX", 60),
    windowMs: 60_000,
  },
  /**
   * Per-user: platform-admin catalog writes (PUT catalog, POST test-model).
   * Separate from agentMutate: admin configuration legitimately bursts
   * (fix-and-resave validation loops, testing several models) and must
   * not compete with the member-facing mutation budget. Still bounded —
   * a buggy loop can't hammer the AgentOS.
   */
  adminMutate: { max: 30, windowMs: 60_000 },
  /** Per-user: thread mutations (PATCH/DELETE /api/threads). 30/min. */
  threadMutate: { max: 30, windowMs: 60_000 },
  /** Per-IP: sign-in/sign-up attempts. 10/min. */
  authIp: { max: 10, windowMs: 60_000 },
  /** Per-IP: global flood protection on all /api/* routes. 300/min.
   *  Generous enough for active use (page refreshes, CopilotKit connect/info
   *  streams, conversation switching) while still blocking flood attacks.
   *  GLOBAL_IP_RATE_MAX-overridable for the same busy-deployment case as
   *  agentRead above — the aggregate of many humans (or the E2E suite's
   *  concurrent browser workers) is one IP's worth of /api traffic. */
  globalIp: {
    max: maxFromEnv("GLOBAL_IP_RATE_MAX", 300),
    windowMs: 60_000,
  },
  /** PUT/DELETE /api/credentials — BYOK key upserts/removals. */
  credentialMutate: { max: 20, windowMs: 60_000 },
  /** Per-user: knowledge-base registry mutations (POST /api/kb,
   *  PATCH/DELETE /api/kb/[id] — create/rename/delete of the org KB row).
   *  Separate from agentMutate (different surface, different bursts) and
   *  from knowledgeMutate below (that one prices CORPUS work — ingest
   *  and vector deletes; this one prices cheap registry writes). 20/min:
   *  renames and creates legitimately burst, a buggy loop can't hammer. */
  kbMutate: { max: 20, windowMs: 60_000 },
  /** Per-user: knowledge corpus mutations (POST/DELETE on
   *  /api/kb/[id]/content — uploads hit the service's ingest pipeline and
   *  embed with the actor's key; deletes cascade vector rows). 20/min:
   *  corpus curation legitimately bursts (multi-file drops), but a buggy
   *  loop can't hammer the ingest. GET rides agentRead. */
  knowledgeMutate: { max: 20, windowMs: 60_000 },
  /** Per-user: catalog listing reports (POST /api/catalog/[id]/report,
   *  #415). 5/min, CATALOG_REPORT_RATE_MAX-overridable (same env contract
   *  as agentRead/agentMutate above). Filing is a cheap write, but the
   *  report queue is a human-read list: tight enough that one account
   *  can't pump it, generous for genuine flags — reporting several
   *  different listings inside a minute is already unusual. */
  catalogReport: {
    max: maxFromEnv("CATALOG_REPORT_RATE_MAX", 5),
    windowMs: 60_000,
  },
  /** PUT/DELETE /api/connectors — org connector upserts/removals. */
  connectorMutate: { max: 20, windowMs: 60_000 },
  /** POST /api/billing/checkout + /api/billing/portal — each creates an
   *  outbound Stripe session. Tight: nothing legitimate bursts these. */
  billingMutate: { max: 10, windowMs: 60_000 },
  /** GET /api/billing/subscription + GET /api/org — account/org reads
   *  that hit multiple DB tables (org also counts members per org). */
  accountRead: { max: 60, windowMs: 60_000 },
  /** GET /api/health?deep=true — unauthenticated DB roundtrip. The proxy
   *  leaves /api/health unlimited (orchestrators poll it without a
   *  session), so the deep branch rate-limits itself per IP: liveness
   *  stays free, but the DB-touching readiness probe can't be flooded. */
  healthDeep: { max: 30, windowMs: 60_000 },
  /** Authenticated event deliveries, keyed by mission owner. */
  /** Tool receipts have a separate bucket from end-of-cycle reports. */
  missionToolAttempt: { max: 240, windowMs: 60_000 },
  missionTrigger: { max: 60, windowMs: 60_000 },
  /** Token-authenticated machine callbacks (POST /api/internal/missions/
   *  :id/report, and the artifact callback in PR 3), keyed by the token's
   *  user. 120/min covers a 50-artifact cycle; the global IP flood check
   *  in proxy.ts still applies. Solo mode bypasses the per-user bucket by
   *  design (the middleware's central short-circuit). */
  missionCallback: {
    max: maxFromEnv("MISSION_CALLBACK_RATE_MAX", 120),
    windowMs: 60_000,
  },
  /** Per-user: mission reads. Polling uses the combined detail endpoint:
   *  one poll every 2s = 30/min per open mission. 180 leaves headroom for
   *  two tabs plus deep pagination; do not reintroduce three independent
   *  polls (that arithmetic exceeded the old 120). */
  missionRead: {
    max: maxFromEnv("MISSION_READ_RATE_MAX", 180),
    windowMs: 60_000,
  },
  /** Per-user: mission control writes (pause/steer/stop/budget/...). */
  missionMutate: {
    max: maxFromEnv("MISSION_MUTATE_RATE_MAX", 30),
    windowMs: 60_000,
  },
  /** Per-user: mission creation. Launching is expensive (thread + worker
   *  slot); 10/min is generous for a human and hostile to a loop. */
  missionCreate: {
    max: maxFromEnv("MISSION_CREATE_RATE_MAX", 10),
    windowMs: 60_000,
  },
  /** Per-user: OAuth connection setup (save app keys, authorize, disconnect,
   *  test). A human-paced flow; the callback applies it keyed by the state
   *  row's user after the state resolves. */
  connectionMutate: {
    max: maxFromEnv("CONNECTION_MUTATE_RATE_MAX", 20),
    windowMs: 60_000,
  },
} as const;

export type LimitName = keyof typeof LIMITS;
