/**
 * Mission worker entry point (plan §8.1/§8.6).
 *
 *   npm run worker
 *
 * Environment is loaded the same way Next.js loads it (`.env.local` in dev,
 * real env in production) BEFORE any app module is imported: several modules
 * read env at module load, and Next.js does not hot-reload them.
 *
 * This process never runs migrations — the app does that at boot. It waits
 * (bounded) for its required migration, then claims and runs missions. SIGINT/SIGTERM
 * stop claiming, abort in-flight runs, and give them a bounded window to mark
 * their cycle interrupted and release the lease; anything slower is settled by
 * lease recovery.
 */

import { loadEnvConfig } from "@next/env";
import * as Sentry from "@sentry/node";
import { privacyOptions } from "../lib/observability/sentry";
import { logError, setErrorReporter } from "../lib/log/error";

async function main(): Promise<void> {
  const dev = process.env.NODE_ENV !== "production";
  loadEnvConfig(process.cwd(), dev);
  const dsn = process.env.MISSION_WORKER_SENTRY_DSN || process.env.SENTRY_DSN;
  if (dsn && !dev) {
    Sentry.init({
      ...privacyOptions("mission-worker"),
      dsn,
      environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV,
      integrations: (defaults) => defaults.filter(({ name }) => name !== "LocalVariables"),
    });
    setErrorReporter((error, operation) => Sentry.captureException(error, { tags: { "tackui.operation": operation } }));
  }

  // Dynamic imports after loadEnvConfig: module-level env reads (db pool,
  // encryption, token helpers) must see the loaded values.
  const {
    createWorkerId,
    parseMissionWorkerBootEnv,
    parseMissionWorkerConfig,
  } = await import("../lib/missions/lease");

  const boot = parseMissionWorkerBootEnv(process.env);
  const config = parseMissionWorkerConfig(process.env);
  const {
    createMissionWorker,
    waitForMissionSchema,
    MISSION_SCHEMA_MIGRATION_ID,
  } = await import("../lib/missions/worker");
  const { getPool } = await import("../lib/db/pg");

  const workerId = createWorkerId();
  const controller = new AbortController();
  let shuttingDown = false;

  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      console.warn(
        `[mission-worker] ${signal} received again; still draining in-flight cycles (lease recovery covers a hard exit).`,
      );
      return;
    }
    shuttingDown = true;
    console.log(
      `[mission-worker] ${signal} received; stopping claims and aborting in-flight cycles...`,
    );
    controller.abort();
  };
  const onSigint = (): void => onSignal("SIGINT");
  const onSigterm = (): void => onSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);

  try {
    console.log(
      `[mission-worker] ${workerId} starting (concurrency=${config.concurrency}, ` +
        `leaseTtlMs=${config.leaseTtlMs}, heartbeatMs=${config.heartbeatMs}, ` +
        `auth=${boot.authDisabled ? "solo" : "enabled"}, ` +
        `encryption=${boot.encryptionConfigured ? "on" : "off"})`,
    );
    console.log(
      `[mission-worker] waiting for migration ${MISSION_SCHEMA_MIGRATION_ID} (the app applies it at boot)...`,
    );
    await waitForMissionSchema();
    console.log("[mission-worker] schema ready; claiming due missions");

    const worker = createMissionWorker({
      workerId,
      config,
      signal: controller.signal,
      onCycleFinished: (result) => {
        console.log(
          `[mission-worker] cycle settled: mission=${result.missionId.slice(0, 64)} ` +
            `outcome=${result.outcome}` +
            (result.reason ? ` reason=${result.reason}` : ""),
        );
      },
    });

    await worker.start();
    console.log("[mission-worker] stopped");
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    await getPool().end();
    await Sentry.flush(2_000);
  }
}

main().catch(async (error: unknown) => {
  logError("[mission-worker] startup or shutdown failed", error);
  await Sentry.flush(2_000);
  process.exit(1);
});
