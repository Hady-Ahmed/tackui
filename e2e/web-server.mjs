/**
 * E2E web-server helper — everything the smoke suite needs to run the REAL
 * app: the compiled Next.js server (standalone build), a throwaway Postgres
 * container, and the mock AG-UI agent.
 *
 * Playwright's built-in webServer can't express this — it starts a single
 * command, but we need the Postgres container BEFORE the app boots (its
 * instrumentation runs migrations on boot and fails fast without a DB) and
 * the app needs the DB connection string in its env. So this script is the
 * single webServer command: it owns the full lifecycle, streams the app's
 * output so failures are visible, and never exits while the app is up.
 *
 * Order of operations:
 *   1. Start a throwaway Postgres container (docker run, postgres:16-alpine).
 *   2. Run migrations + auth tables + seed the admin user + the test agent.
 *   3. Start the mock AG-UI agent (127.0.0.1, E2E_MOCK_AGENT_PORT).
 *   4. Start the app: the built standalone server.js — or, when
 *      E2E_APP_IMAGE names an image, that container (`docker run --network
 *      host` of the packaged artifact; see the note at the definition).
 *   5. Wait for the app's readiness probe.
 *
 * Postgres is started with plain `docker run`, not testcontainers. The
 * original swap was a Node-20 workaround (testcontainers' nested undici
 * crashed at import there, #90 — the Dockerfile now ships 24), but the
 * split stays: this script is a long-lived supervisor that must survive
 * Playwright's bare-SIGKILL teardown — no in-process handler can run — and
 * keeping the boot path dependency-free (like the mock agent) is a
 * permanent property, not a version workaround. The vitest tier keeps
 * testcontainers; `@testcontainers/postgresql` is its dependency, not ours.
 *
 * The E2E env is passed inline to the child process — never written to
 * .env.local, never inherited from the developer's environment. The
 * database is a disposable container; the mock agent is loopback-only.
 * Nothing here can touch prod or a real deployment.
 */
import { execFile, execSync, spawn } from "node:child_process";
import { cp } from "node:fs/promises";
import net from "node:net";
import { Pool } from "pg";
import { startMockAgent } from "./mock-agent.mjs";
import { EMAIL_CATCHER_PORT, startEmailCatcher } from "./email-catcher.mjs";
import {
  parseLsofListeners,
  parseSsListeners,
  probePort,
  selectStaleContainers,
} from "./harness-safety.mjs";

const APP_PORT = Number(process.env.E2E_APP_PORT || 3990);
const APP_URL = `http://127.0.0.1:${APP_PORT}`;
const MOCK_PORT = Number(process.env.E2E_MOCK_AGENT_PORT || 3999);
const missionMode = process.argv.includes("--missions");

// Image mode (stretch, #96): when E2E_APP_IMAGE names a built image, the
// app under test is that container instead of a local spawn of the
// standalone build. Everything else — Postgres, migrations, seed, mock
// agent, the eight tests — is identical: the Playwright tests only hit
// APP_URL. The image ships the standalone server.js the Dockerfile builds,
// so this certifies the packaged artifact on the real journeys, not just
// at boot (that boot check lives in e2e/image-smoke.mjs / the CI image job).
//
// The container runs with `--network host` on purpose: the mock agent is
// loopback-only by design (a permanent property — see its file), and pg is
// published to host loopback. Host networking lets the container reach both
// exactly as the spawned process does — no docker network, no seed-URL
// changes, no loopback-only exception. The container boundary isn't doing
// security work here: it's the same app with the same throwaway env.
const APP_IMAGE = process.env.E2E_APP_IMAGE || "";

// The throwaway Postgres container's name — module scope so the exit
// handlers and the watchdog can always find it, however the script dies.
const PG_CONTAINER = `tackui-e2e-pg-${process.pid}`;

// Image mode only: the app container's name (pid-suffixed like pg's) so
// teardown, the reaper, and the sweep can always find it.
const APP_CONTAINER = APP_IMAGE ? `tackui-e2e-app-${process.pid}` : null;

// Fixed test credentials — the seed admin + the seeded second user
// (e2e/seed.mjs). Not secrets; the whole DB is disposable. The mock agent
// needs a 32+ char secret for the JWT signing path; the app auth secret
// is a throwaway too.
const E2E_ADMIN_EMAIL = "e2e-admin@test.local";
const E2E_ADMIN_PASSWORD = "e2e-admin-password";
const E2E_MEMBER_EMAIL = "e2e-member@test.local";
const E2E_MEMBER_PASSWORD = "e2e-member-password";
const AUTH_SECRET = "e2e-only-throwaway-secret-0123456789abcdef";
const MOCK_AGENT_JWT_SECRET = "e2e-mock-agent-jwt-secret-0123456789abcdef";

function log(msg) {
  // Single-line prefix so Playwright's webServer output stays readable.
  console.log(`[e2e-server] ${msg}`);
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "ignore" });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code}`));
    });
    child.on("error", reject);
  });
}

/** Run a command and capture stdout (utf8); rejects on a non-zero exit. */
function runOut(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf8" }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

/**
 * Is a harness pid alive? `kill -0` semantics: signal 0 is delivered
 * nowhere but probes permission — ESRCH means the process is gone,
 * EPERM means it runs but belongs to another user (alive), anything
 * else we also treat as alive: the only dead verdict is certainty.
 * This is the predicate the container sweep trusts a live battery's
 * DB container to.
 */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Fail toward residue: only ESRCH (no such process) marks a pid dead —
    // any other error (EPERM = foreign-owned, or exotic) counts as alive,
    // so an ambiguous verdict can never gate a `docker rm -f`.
    return err.code !== "ESRCH";
  }
}

/**
 * Best-effort: ask ss (preferred) then lsof who listens on the port.
 * Missing tooling, a foreign-owned listener (ss hides other users'
 * process names without root), or any probe failure degrades to an
 * empty list — the startup message then names the port and the generic
 * remedy instead of hard-failing on a missing diagnostic tool.
 */
async function identifyPortHolder(port) {
  try {
    const holders = parseSsListeners(await runOut("ss", ["-ltnp"]), port);
    if (holders.length) return holders;
  } catch {
    // ss missing or failed — fall through to lsof
  }
  try {
    return parseLsofListeners(
      await runOut("lsof", [`-iTCP:${port}`, "-sTCP:LISTEN", "-P", "-n"]),
      port,
    );
  } catch {
    return [];
  }
}

/** Grab a free loopback port for the container's host-side mapping. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/**
 * Remove the throwaway containers. execSync because exit handlers can't
 * await — this must finish synchronously before the process disappears.
 * `rm -f` is idempotent: a container that never started is fine.
 */
function teardownStack() {
  try {
    execSync(`docker rm -f ${PG_CONTAINER}`, { stdio: "ignore" });
  } catch {
    // nothing to remove
  }
  if (APP_CONTAINER) {
    try {
      execSync(`docker rm -f ${APP_CONTAINER}`, { stdio: "ignore" });
    } catch {
      // nothing to remove
    }
  }
}

/**
 * Detached container reaper. Playwright kills the webServer process group
 * with a bare SIGKILL (see the shutdown code in playwright-core — no
 * SIGTERM, no grace period), so no in-process handler ever runs on webServer
 * shutdown and the containers would leak every run. This watchdog is started
 * in its own session (detached) precisely so that kill misses it: it polls
 * the harness pid and removes the containers the moment the harness is
 * gone. Harmless when a container is already gone — `rm -f` is idempotent.
 */
function startReaper() {
  const targets = APP_CONTAINER ? `${PG_CONTAINER} ${APP_CONTAINER}` : PG_CONTAINER;
  const cmd = `while kill -0 ${process.pid} 2>/dev/null; do sleep 1; done; docker rm -f ${targets}`;
  spawn("sh", ["-c", cmd], { detached: true, stdio: "ignore" }).unref();
}

/**
 * Remove stale containers from previous runs (crash residue, etc.) — and
 * ONLY those (issue #138). The container names embed the pid of the
 * harness that created them, so a container is removed only when that
 * pid is provably dead: a second harness booting while a battery runs
 * used to `docker rm -f` the LIVE battery's DB container here, whose
 * symptoms (`[pg] idle client error … Connection terminated unexpectedly`,
 * then ECONNREFUSED / navigation timeouts on every test) looked like an
 * app bug. A container whose pid was recycled by an unrelated process
 * counts as alive — the safe direction: the residue lingers until
 * removed by hand (`docker rm -f tackui-e2e-pg-<pid>`) instead of a live
 * run being destroyed. The detached reaper still owns a live harness's
 * own teardown.
 */
async function sweepStaleContainers() {
  let names;
  try {
    names = (
      await runOut("docker", [
        "ps", "-a", "--format", "{{.Names}}",
        // Repeated `name` filters are OR'd ("match any") per docker's
        // filter docs — this lists both prefixes, not the intersection.
        // Even if a docker version AND'd them, the sweep would find
        // nothing and residue would linger — the safe direction.
        "--filter", "name=tackui-e2e-pg-",
        "--filter", "name=tackui-e2e-app-",
      ])
    ).split("\n").filter(Boolean);
  } catch {
    return; // docker unreachable — nothing to sweep; the boot will fail loudly anyway
  }
  const stale = selectStaleContainers(names, pidAlive);
  if (stale.length) await run("docker", ["rm", "-f", ...stale]);
}

async function main() {
  const cleanup = [];

  // Tear down on every way out. Playwright SIGTERMs the whole process
  // group on webServer shutdown (which also delivers SIGTERM to the app +
  // mock agent children), so the containers are removed here — nothing
  // else owns their lifecycle. The 'exit' backstop covers crashes and the
  // catch-all below; it runs synchronously, hence teardownStack only.
  const exitNow = (signal) => {
    log(`received ${signal} — tearing down`);
    for (const fn of cleanup) fn();
    teardownStack();
    process.exit(0);
  };
  process.on("SIGTERM", () => exitNow("SIGTERM"));
  process.on("SIGINT", () => exitNow("SIGINT"));
  process.on("exit", teardownStack);

  // 0. Port pre-check — fail here with an actionable one-liner instead
  //    of a raw EADDRINUSE unhandled-error stack from a dying child
  //    (issue #138). The Postgres port is deliberately NOT checked: it is
  //    picked free at boot below.
  const missionStack = missionMode ? await import("./missions/stack.mjs") : null;
  const missionPorts = missionMode ? await import("./missions/scenario.mjs") : null;
  for (const { label, port, envVar } of [
    { label: "app", port: APP_PORT, envVar: "E2E_APP_PORT" },
    ...(missionPorts ? [
      { label: "AgentOS", port: missionPorts.AGENTOS_PORT, envVar: "E2E_AGENTOS_PORT" },
      { label: "Mission provider fixture", port: missionPorts.PROVIDER_PORT, envVar: "E2E_MISSION_PROVIDER_PORT" },
    ] : [{ label: "mock agent", port: MOCK_PORT, envVar: "E2E_MOCK_AGENT_PORT" }]),
    { label: "email catcher", port: EMAIL_CATCHER_PORT, envVar: "E2E_EMAIL_CATCHER_PORT" },
  ]) {
    let free;
    try {
      free = await probePort(port);
    } catch (err) {
      log(`FATAL: could not probe port ${port} (${label}): ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    }
    if (free) continue;
    const holders = await identifyPortHolder(port);
    const who = holders.length
      ? holders.map((h) => `${h.name} (pid ${h.pid})`).join(", ")
      : "an unidentified process (ss/lsof found none — run `ss -ltnp` or `sudo lsof -iTCP:<port> -sTCP:LISTEN` for a root-owned holder)";
    log(`FATAL: port ${port} (${label}) is already in use by ${who} — the harness cannot start.`);
    log(`Stop that process (kill <pid>, or pkill -f next-server for a leftover app) or move this run with ${envVar}=<port>, then re-run.`);
    process.exit(1);
  }

  // 1. Postgres — throwaway container, bound to loopback only.
  await sweepStaleContainers();
  log("starting Postgres container...");
  const pgPort = await freePort();
  const pgPassword = "e2e-postgres-password";
  await run("docker", [
    "run", "--rm", "-d", "--name", PG_CONTAINER,
    "-e", "POSTGRES_USER=postgres",
    "-e", `POSTGRES_PASSWORD=${pgPassword}`,
    "-e", "POSTGRES_DB=tackui_e2e",
    "-p", `127.0.0.1:${pgPort}:5432`,
    missionStack ? "pgvector/pgvector:pg16" : "postgres:16-alpine",
  ]);
  startReaper();
  const dbUrl = `postgres://postgres:${pgPassword}@127.0.0.1:${pgPort}/tackui_e2e`;

  // `docker run -d` returns before Postgres accepts connections — poll a
  // real query instead of trusting the container being "running".
  const pool = new Pool({ connectionString: dbUrl });
  const pgDeadline = Date.now() + 30_000;
  for (;;) {
    try {
      await pool.query("select 1");
      break;
    } catch (err) {
      if (Date.now() > pgDeadline) {
        throw new Error(
          `postgres did not accept connections in 30s: ${err instanceof Error ? err.message : err}`,
        );
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  log(`postgres ready on 127.0.0.1:${pgPort}`);

  // 2. Migrations + auth tables + seed data. The app's own instrumentation
  //    would run migrations on boot, but the seed data needs the tables
  //    BEFORE the app accepts requests — so we run them here, then the
  //    app's boot migrations are no-ops (idempotent).
  log("running migrations + auth tables + seed...");
  const { runMigrations } = await import("./migrate.mjs");

  const mig = await runMigrations(pool);
  log(`migrations applied: ${mig.applied.length} (skipped ${mig.skipped.length})`);

  // Better Auth tables — the same ensureAuthTables() the app's boot uses.
  const { ensureAuthTables } = await import("./auth-tables.mjs");
  const authOk = await ensureAuthTables(pool);
  if (!authOk) throw new Error("ensureAuthTables failed");
  log("auth tables ready");

  const { seed } = await import("./seed.mjs");
  const seedInfo = await seed(pool, {
    adminEmail: E2E_ADMIN_EMAIL,
    adminPassword: E2E_ADMIN_PASSWORD,
    memberEmail: E2E_MEMBER_EMAIL,
    memberPassword: E2E_MEMBER_PASSWORD,
    mockAgentUrl: `http://127.0.0.1:${MOCK_PORT}/`,
    mockAgentJwtSecret: MOCK_AGENT_JWT_SECRET,
  });
  log(`seeded: ${seedInfo.adminEmail} + ${seedInfo.memberEmail} + ${seedInfo.agents.length} agent(s)`);
  if (missionStack) await pool.query("CREATE DATABASE agentos_e2e");
  await pool.end();

  if (missionStack) {
    log("starting AgentOS and local Mission providers...");
    await missionStack.startMissionStack(dbUrl, APP_URL, cleanup);
  } else {
    log("starting mock AG-UI agent...");
    const mockServer = await startMockAgent(MOCK_PORT);
    cleanup.push(() => mockServer.close());
    log(`mock agent listening on 127.0.0.1:${MOCK_PORT}`);
  }

  // 3b. Email catcher — loopback-only, the mail transport's local target.
  //     The app env below sets RESEND_API_KEY (flips the app's EMAIL_ENABLED
  //     on, so the email-verification and password-reset flows EXIST here as
  //     they do in production with SMTP) and RESEND_BASE_URL pointing at
  //     this catcher (the Resend SDK resolves its endpoint from that env
  //     var) — so the app's real sendEmail delivers every email here and
  //     the auth-journeys spec drives the real links, verbatim, through
  //     the real UI. Nothing about the app is stubbed; only where the
  //     transport sends changed, like the mock agent for the model.
  log("starting local email catcher...");
  const mailServer = await startEmailCatcher();
  cleanup.push(() => mailServer.close());
  log(`email catcher listening on 127.0.0.1:${EMAIL_CATCHER_PORT}`);

  // 4. The app under test — two modes, one env:
  //      default:  spawn the standalone build's server.js (the same binary
  //                the Dockerfile ships)
  //      image:    `docker run` the E2E_APP_IMAGE container — the packaged
  //                artifact itself (stretch, #96)
  //
  //    The standalone build's server.js does NOT include the `.next/static`
  //    folder by default — it must be copied into standalone/.next/static
  //    before the server starts (the Dockerfile does exactly this COPY
  //    step). Without it, every static chunk 404s. Image mode skips the
  //    copy: the image contains it already.
  const appEnv = {
    NODE_ENV: "production",
    PORT: String(APP_PORT),
    HOSTNAME: "127.0.0.1",
    DATABASE_URL: dbUrl,
    AUTH_DISABLED: "false",
    BETTER_AUTH_SECRET: AUTH_SECRET,
    BETTER_AUTH_URL: APP_URL,
    ALLOW_PRIVATE_ENDPOINTS: "true",
    // The suite is ONE shared user charging the agentRead bucket from ten
    // routes on every surface load — the 15-test run would trip the
    // 60/min read cap by design (docs/e2e.md "The auth budget"). Same
    // relaxation shape as ALLOW_PRIVATE_ENDPOINTS above: a harness env,
    // not a test-if.
    AGENT_READ_RATE_MAX: "600",
    // Same relaxation for the mutation bucket: agent CRUD (2B) and the
    // catalog lifecycle (2D — seed, install, template edit, template
    // delete, tombstone cleanup) share agentMutate (10/min in prod),
    // and the combined suite's mutations land in the same window as ONE
    // user — 12 charges against the 10 preset (agents.spec's 7: tests
    // 1/2/4 each create+delete their row plus test 2's PATCH; the
    // catalog file's 5) — observed live when the catalog file joined
    // (2D): a DELETE 429ed. Same harness-env shape, prod default
    // untouched (docs/e2e.md "The auth budget").
    AGENT_MUTATE_RATE_MAX: "60",
    // 17 paced sign-ins across the 6-spec suite trip better-auth's sign-in
    // cap (10/min, and its counter only resets after a >60s quiet gap —
    // sustained sub-rate traffic accumulates forever; #107 added the auth
    // spec's two real logins + two expected-rejection gate checks, #104's
    // catalog file one), and the
    // aggregate /api traffic of 4 workers + 2 chat runs saturates the
    // 300/min per-IP flood cap. Both knobs are the same harness-relaxation
    // shape as AGENT_READ_RATE_MAX above; prod defaults are untouched
    // (docs/e2e.md "The auth budget").
    AUTH_SIGNIN_RATE_MAX: "30",
    GLOBAL_IP_RATE_MAX: "1200",
    SAAS_MODE: "false",
    // The app's boot guard requires DB_ENCRYPTION_KEY when auth is
    // enabled (agent JWT secrets are encrypted at rest). A throwaway
    // key — same contract as prod, disposable value. 64 hex chars
    // (openssl rand -hex 32 format).
    DB_ENCRYPTION_KEY: "e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e0",
    // Sentry: no DSN → no-op (the config files guard on it).
    SENTRY_DSN: "",
    // Builder features off (no AGENTOS_BASE_URL) — the smoke suite
    // doesn't need them; keeps boot free of platform warnings.
    AGENTOS_BASE_URL: "",
    NEXT_TELEMETRY_DISABLED: "1",
    // Email features ON for the harness (Tier 2E, #107): RESEND_API_KEY
    // flips lib/email/client.ts EMAIL_ENABLED, which turns on
    // requireEmailVerification + the sendVerificationEmail/sendResetPassword
    // callbacks — the signup/verification/reset journeys the auth spec
    // drives. The key is a throwaway; the SDK's RESEND_BASE_URL env var
    // points delivery at the local catcher above, so no internet and no
    // real Resend account are involved. The seeded users are verified via
    // SQL (e2e/seed.mjs) and unaffected; the orgs spec's invitation email
    // now lands in the catcher too (the badge discovery path it tests
    // does not read mail).
    RESEND_API_KEY: "e2e-only-throwaway-resend-key",
    RESEND_BASE_URL: `http://127.0.0.1:${EMAIL_CATCHER_PORT}`,
    ...missionStack?.missionAppEnv(APP_URL),
  };

  if (missionStack) await missionStack.seedAndStartMissionWorker(seedInfo, appEnv, cleanup);

  if (APP_IMAGE) {
    log(`starting app image ${APP_IMAGE}...`);
    // Args-array spawn, not a shell string — env values go in verbatim
    // with no quoting to get wrong.
    const dockerArgs = [
      "run",
      "-d",
      "--name",
      APP_CONTAINER,
      "--network",
      "host",
      ...Object.entries(appEnv).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
      APP_IMAGE,
    ];
    await run("docker", dockerArgs);
    // Follow the container's logs so failures surface in the webServer log.
    const logs = spawn("docker", ["logs", "-f", APP_CONTAINER], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    logs.stdout.on("data", (c) => process.stdout.write(`[app] ${c}`));
    logs.stderr.on("data", (c) => process.stderr.write(`[app] ${c}`));
    logs.on("exit", (code) => log(`app container gone (logs stream ended, code ${code})`));
    cleanup.push(() => {
      logs.kill("SIGTERM");
    });
  } else {
    log("starting built app...");
    await Promise.all([
      cp(".next/static", ".next/standalone/.next/static", { recursive: true }),
      cp("lib/db/migrations", ".next/standalone/lib/db/migrations", { recursive: true }),
    ]);
    const app = spawn("node", ["server.js"], {
      cwd: ".next/standalone",
      env: { ...process.env, ...appEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Stream app output so failures surface in the Playwright webServer log.
    app.stdout.on("data", (c) => process.stdout.write(`[app] ${c}`));
    app.stderr.on("data", (c) => process.stderr.write(`[app] ${c}`));
    app.on("exit", (code) => log(`app exited ${code}`));
    cleanup.push(() => {
      app.kill("SIGTERM");
    });
  }

  // 5. Wait for readiness (the deep probe pings Postgres + migrations).
  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${APP_URL}/api/health?deep=true`);
      if (res.ok) {
        ready = true;
        break;
      }
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!ready) {
    log("app failed to become ready in 60s — dumping last output");
    process.exit(1);
  }
  log(`app ready at ${APP_URL}`);

  // Stay alive — Playwright's webServer process owns this script.
  await new Promise(() => {});
}

main().catch((err) => {
  log(`FATAL: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
