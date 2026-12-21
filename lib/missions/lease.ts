/**
 * Worker identity, configuration, and the lease heartbeat (plan §8.1/§8.2).
 *
 * The lease is the worker's only authority to write a cycle: every
 * status-changing transition it makes is guarded by `lease_owner` plus a live
 * expiry, and a heartbeat that returns no row (or can no longer renew before
 * the local deadline) means another worker (or recovery) owns the mission
 * now. This module keeps the
 * timing knobs in one place so the worker, the script, and the tests agree,
 * and so a typo in `.env` fails at boot instead of silently disabling the
 * heartbeat.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { heartbeatMissionLease } from "./store";

export interface MissionWorkerConfig {
  concurrency: number;
  maxConcurrentPerUser: number;
  leaseTtlMs: number;
  heartbeatMs: number;
  commandPollMs: number;
  pollMs: number;
  recoveryIntervalMs: number;
}

export const MISSION_WORKER_DEFAULTS: MissionWorkerConfig = {
  concurrency: 4,
  maxConcurrentPerUser: 1,
  leaseTtlMs: 120_000,
  heartbeatMs: 30_000,
  commandPollMs: 3_000,
  pollMs: 1_000,
  recoveryIntervalMs: 30_000,
};

interface IntBounds {
  min: number;
  max: number;
  /** Out-of-range numeric values are clamped instead of rejected. */
  clamp?: boolean;
}

/** The worker only reads string keys; `NodeJS.ProcessEnv` is assignable. */
export type MissionWorkerEnv = Readonly<Record<string, string | undefined>>;

function readInt(
  env: MissionWorkerEnv,
  name: string,
  fallback: number,
  bounds: IntBounds,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  // `Number("12px")` is NaN and `Number("1.5")` is a float; both are config
  // typos, not values to round. Reject them before any range handling.
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(
      `${name} must be an integer (${bounds.min}–${bounds.max}); got "${raw}".`,
    );
  }
  const value = Number(raw);
  if (bounds.clamp) {
    return Math.min(bounds.max, Math.max(bounds.min, value));
  }
  if (value < bounds.min || value > bounds.max) {
    throw new Error(
      `${name} must be between ${bounds.min} and ${bounds.max}; got ${value}.`,
    );
  }
  return value;
}

/**
 * Parse the worker's timing configuration. Empty/unset values take the plan
 * defaults; junk throws at boot (a heartbeat typo must not silently turn into
 * `NaN` and stop renewing the lease). `MISSION_COMMAND_POLL_MS` is the one
 * deliberate clamp: the command poll is a latency knob, and a value outside
 * 1–10 s is more likely an operator rounding mistake than a meaningful
 * setting.
 */
export function parseMissionWorkerConfig(
  env: MissionWorkerEnv = process.env,
): MissionWorkerConfig {
  const config: MissionWorkerConfig = {
    concurrency: readInt(env, "MISSION_WORKER_CONCURRENCY", 4, {
      min: 1,
      max: 64,
    }),
    maxConcurrentPerUser: readInt(
      env,
      "MISSION_MAX_CONCURRENT_PER_USER",
      1,
      { min: 1, max: 64 },
    ),
    leaseTtlMs: readInt(env, "MISSION_LEASE_TTL_MS", 120_000, {
      min: 10_000,
      max: 3_600_000,
    }),
    heartbeatMs: readInt(env, "MISSION_HEARTBEAT_MS", 30_000, {
      min: 1_000,
      max: 3_600_000,
    }),
    commandPollMs: readInt(env, "MISSION_COMMAND_POLL_MS", 3_000, {
      min: 1_000,
      max: 10_000,
      clamp: true,
    }),
    pollMs: readInt(env, "MISSION_WORKER_POLL_MS", 1_000, {
      min: 100,
      max: 60_000,
    }),
    recoveryIntervalMs: readInt(env, "MISSION_RECOVERY_INTERVAL_MS", 30_000, {
      min: 1_000,
      max: 600_000,
    }),
  };
  if (config.heartbeatMs >= config.leaseTtlMs) {
    throw new Error(
      `MISSION_HEARTBEAT_MS (${config.heartbeatMs}) must be shorter than MISSION_LEASE_TTL_MS (${config.leaseTtlMs}); otherwise the lease can expire between heartbeats.`,
    );
  }
  return config;
}

/** A process-unique lease owner. Host+pid makes a stale lease attributable in
 *  the journal; the random suffix keeps two workers on one host distinct. */
export function createWorkerId(host = hostname()): string {
  const safeHost = host.replace(/[^\w.-]/g, "_").slice(0, 64) || "worker";
  return `${safeHost}:${process.pid}:${randomUUID().slice(0, 8)}`;
}

export interface LeaseHeartbeatOptions {
  missionId: string;
  workerId: string;
  ttlMs: number;
  intervalMs: number;
  /** Called exactly once when the heartbeat finds the lease gone. */
  onLost: (error?: unknown) => void;
  /** Non-fatal update failure (a transient DB blip); the next tick retries. */
  onError?: (error: unknown) => void;
  /** Test seam: defaults to the store's heartbeat. */
  update?: (
    missionId: string,
    workerId: string,
    ttlMs: number,
  ) => Promise<Date | null>;
}

export interface LeaseHeartbeatHandle {
  /** Stop renewing and wait for an in-flight update to settle. */
  stop(): Promise<void>;
  /** True once an update returned no row (the lease moved on). */
  lost(): boolean;
}

/**
 * Renew the mission lease on a fixed interval. The timer is `unref`'d so a
 * worker test that forgets to stop a heartbeat cannot keep the process alive;
 * ticks never overlap, and a lost lease invokes `onLost` once (the run must
 * stop — another worker owns the mission now).
 */
export function startLeaseHeartbeat(
  options: LeaseHeartbeatOptions,
): LeaseHeartbeatHandle {
  const update = options.update ?? heartbeatMissionLease;
  let stopped = false;
  let lost = false;
  let inFlight: Promise<void> | null = null;
  // The claim that handed us this mission just renewed the lease. If renewal
  // fails long enough for that local deadline to pass, the lease has expired
  // in the database even though no query has told us yet: stop the run now
  // instead of writing on an expired lease.
  let lastRenewedAt = Date.now();

  const timer = setInterval(() => {
    // Once lost, never renew: the lease may have been recovered and a fresh
    // UPDATE would revive an abandoned claim under this worker's name.
    if (stopped || lost || inFlight) return;
    inFlight = (async () => {
      try {
        const expiresAt = await update(
          options.missionId,
          options.workerId,
          options.ttlMs,
        );
        if (!expiresAt && !stopped && !lost) {
          lost = true;
          options.onLost();
        } else if (expiresAt) {
          lastRenewedAt = Date.now();
        }
      } catch (err) {
        if (stopped || lost) return;
        if (Date.now() - lastRenewedAt >= options.ttlMs) {
          lost = true;
          options.onLost(err);
        } else {
          options.onError?.(err);
        }
      } finally {
        inFlight = null;
      }
    })();
  }, options.intervalMs);
  timer.unref?.();

  return {
    lost: () => lost,
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (inFlight) await inFlight;
    },
  };
}

/* ---------------------------------------------------------------------- */
/* Boot-time environment validation                                        */
/* ---------------------------------------------------------------------- */

export interface MissionWorkerBootEnv {
  databaseUrl: string;
  authDisabled: boolean;
  /** Callback base URL without a trailing slash. */
  callbackBaseUrl: string;
  /** True when DB_ENCRYPTION_KEY is a valid 64-hex-char key. */
  encryptionConfigured: boolean;
}

const ENCRYPTION_KEY_RE = /^[0-9a-fA-F]{64}$/;
const MIN_CALLBACK_SECRET_BYTES = 32;

/**
 * Validate the environment the worker cannot run without (plan §8.6).
 *
 * The app deliberately boots without `MISSION_CALLBACK_SECRET` (missions are
 * optional and its routes answer 503); the worker is the opposite — signing
 * with an empty secret or delivering deps encrypted under a different key
 * would fail every cycle, so it refuses to start instead. Error messages name
 * the variable and the fix, never echo a secret.
 */
export function parseMissionWorkerBootEnv(
  env: MissionWorkerEnv = process.env,
): MissionWorkerBootEnv {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      "DATABASE_URL is required by the mission worker (e.g. postgres://user:pass@localhost:5432/tackui).",
    );
  }

  const callbackSecret = env.MISSION_CALLBACK_SECRET ?? "";
  if (
    new TextEncoder().encode(callbackSecret).length <
    MIN_CALLBACK_SECRET_BYTES
  ) {
    throw new Error(
      `MISSION_CALLBACK_SECRET must be at least ${MIN_CALLBACK_SECRET_BYTES} bytes (generate with: openssl rand -base64 48). The mission worker refuses to sign callbacks with a weak or empty secret.`,
    );
  }

  const rawBaseUrl = env.MISSION_CALLBACK_BASE_URL?.trim();
  if (!rawBaseUrl) {
    throw new Error(
      "MISSION_CALLBACK_BASE_URL is required by the mission worker (tackui's origin as reachable from AgentOS, e.g. http://app:3000).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new Error(
      "MISSION_CALLBACK_BASE_URL must be an absolute http(s) URL (e.g. http://app:3000).",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      "MISSION_CALLBACK_BASE_URL must use http or https.",
    );
  }

  const authDisabled = env.AUTH_DISABLED === "true";
  const rawKey = env.DB_ENCRYPTION_KEY?.trim() ?? "";
  if (rawKey && !ENCRYPTION_KEY_RE.test(rawKey)) {
    throw new Error(
      "DB_ENCRYPTION_KEY is malformed — expected 64 hex chars (generate with: openssl rand -hex 32).",
    );
  }
  if (!authDisabled && !rawKey) {
    throw new Error(
      "DB_ENCRYPTION_KEY is required when auth is enabled (AUTH_DISABLED is not \"true\"); it must match the app's key byte-for-byte or every BYOK/connector decryption fails.",
    );
  }

  return {
    databaseUrl,
    authDisabled,
    callbackBaseUrl: parsed.toString().replace(/\/+$/, ""),
    encryptionConfigured: rawKey.length > 0,
  };
}
