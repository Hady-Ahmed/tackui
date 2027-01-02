import { spawn } from "node:child_process";
import { accessSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { AGENTOS_PORT, AGENTOS_URL, PROVIDER_URL } from "./scenario.mjs";
import { startProviderFixture } from "./provider.mjs";

const AGENTOS_SECRET = "e2e-only-agentos-secret-0123456789abcdef";

function startChild(label, command, args, options, cleanup) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", (chunk) => process.stdout.write(`[${label}] ${chunk}`));
  child.stderr.on("data", (chunk) => process.stderr.write(`[${label}] ${chunk}`));
  child.on("error", (error) => console.error(`[${label}] ${error.message}`));
  child.on("exit", (code, signal) => console.log(`[${label}] exited (${signal ?? code})`));
  cleanup.push(() => child.kill("SIGTERM"));
  return child;
}

function waitForExit(child, label) {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${label} exited (${signal ?? code})`));
    });
  });
}

/** Start the production AgentOS entry point on a separate database inside
 * the same disposable Postgres container the browser harness owns. */
export async function startMissionStack(dbUrl, appUrl, cleanup) {
  const python = resolve("agent-builder/.venv/bin/python");
  try {
    accessSync(python);
  } catch {
    throw new Error("Install AgentOS dependencies with uv sync --project agent-builder --locked --no-dev.");
  }
  const provider = await startProviderFixture();
  cleanup.push(() => {
    provider.closeAllConnections();
    provider.close();
  });

  const agentosDb = new URL(dbUrl);
  agentosDb.pathname = "/agentos_e2e";
  const agentos = startChild("agentos", python, [resolve("e2e/missions/agentos-fixture.py")], {
    cwd: "agent-builder",
    env: {
      ...process.env,
      ANTHROPIC_FOUNDRY_RESOURCE: undefined,
      PORT: String(AGENTOS_PORT),
      AGENT_OS_HOST: "127.0.0.1",
      DATABASE_URL: agentosDb.href,
      JWT_SECRET: AGENTOS_SECRET,
      SENTRY_DSN: `http://e2e@127.0.0.1:${new URL(PROVIDER_URL).port}/9`,
      SENTRY_ENVIRONMENT: "e2e",
      AGNO_TELEMETRY: "false",
      E2E_PROVIDER_URL: PROVIDER_URL,
      ANTHROPIC_BASE_URL: PROVIDER_URL,
      ANTHROPIC_FOUNDRY_BASE_URL: `${PROVIDER_URL}/foundry`,
      AZURE_OPENAI_ENDPOINT: `${PROVIDER_URL}/azure`,
      GOOGLE_GENAI_USE_VERTEXAI: "false",
      GOOGLE_GEMINI_BASE_URL: `${PROVIDER_URL}/gemini`,
      GROQ_BASE_URL: `${PROVIDER_URL}/groq`,
      KNOWLEDGE_EMBEDDER: "openai:text-embedding-3-small",
      OPENAI_BASE_URL: `${PROVIDER_URL}/v1`,
      ETSY_API_BASE_URL: PROVIDER_URL,
      ALLOW_PRIVATE_ENDPOINTS: "true",
      SAAS_MODE: "false",
      PYTHONUNBUFFERED: "1",
      MISSION_CALLBACK_BASE_URL: appUrl,
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
  }, cleanup);

  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (agentos.exitCode !== null || agentos.signalCode !== null) throw new Error("AgentOS exited before readiness.");
    const ready = await fetch(`${AGENTOS_URL}/health`, { signal: AbortSignal.timeout(1000) })
      .then((response) => response.ok, () => false);
    if (ready) return;
    await delay(250);
  }
  throw new Error("AgentOS did not become ready in 90 seconds.");
}

export function missionAppEnv(appUrl) {
  return {
    AGENTOS_BASE_URL: AGENTOS_URL,
    SENTRY_DSN: `http://e2e@127.0.0.1:${new URL(PROVIDER_URL).port}/8`,
    MISSION_WORKER_SENTRY_DSN: `http://e2e@127.0.0.1:${new URL(PROVIDER_URL).port}/7`,
    SENTRY_ENVIRONMENT: "e2e",
    AGENTOS_JWT_SECRET: AGENTOS_SECRET,
    DIRECT_CHAT_OPENROUTER_API_KEY: "e2e-openrouter-free-key",
    COPILOTKIT_TELEMETRY_DISABLED: "true",
    MISSION_CALLBACK_SECRET: "e2e-only-mission-callback-secret-0123456789abcdef",
    MISSION_CALLBACK_BASE_URL: appUrl,
    MISSION_WORKER_POLL_MS: "250",
    MISSION_COMMAND_POLL_MS: "1000",
    MISSION_LEASE_TTL_MS: "12000",
    MISSION_HEARTBEAT_MS: "2000",
    MISSION_RECOVERY_INTERVAL_MS: "1000",
  };
}

export async function seedAndStartMissionWorker(seedInfo, appEnv, cleanup) {
  if (!seedInfo.userId || !seedInfo.orgId) throw new Error("The Mission fixture requires the test workspace owner.");
  const workerPath = resolve("dist/mission-worker.cjs");
  try {
    accessSync(workerPath);
  } catch {
    throw new Error("Build the production worker with npm run build:worker.");
  }
  // Bundle the seed with real stores and the component API client. Keep it
  // below the workspace so npm dependencies resolve for the temporary CJS.
  mkdirSync("dist", { recursive: true });
  const directory = mkdtempSync(resolve("dist/e2e-mission-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const seedPath = resolve(directory, "seed.cjs");
  await build({
    entryPoints: ["e2e/missions/seed.ts"],
    outfile: seedPath,
    bundle: true,
    platform: "node",
    packages: "external",
    alias: { "@": "." },
  });
  const env = { ...process.env, ...appEnv };
  const seed = startChild("mission-seed", process.execPath, [seedPath, seedInfo.userId, seedInfo.orgId], { env }, cleanup);
  await waitForExit(seed, "Mission seed");

  // A separate cwd keeps the worker's Next env loader away from the user's
  // .env.local. The production bundle still resolves deps from dist/.
  const worker = startChild("mission-worker", process.execPath, [workerPath], { cwd: directory, env }, cleanup);
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Mission worker did not become ready.")), 30_000);
    let output = "";
    worker.once("error", (error) => { clearTimeout(timeout); reject(error); });
    worker.once("exit", () => { clearTimeout(timeout); reject(new Error("Mission worker exited before readiness.")); });
    worker.stdout.on("data", function checkReady(chunk) {
      output += chunk.toString();
      if (output.includes("schema ready; claiming due missions")) {
        worker.stdout.off("data", checkReady);
        clearTimeout(timeout);
        resolve();
      }
    });
  });
}
