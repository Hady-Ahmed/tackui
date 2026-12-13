import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createWorkerId,
  parseMissionWorkerBootEnv,
  parseMissionWorkerConfig,
  startLeaseHeartbeat,
} from "./lease";

afterEach(() => {
  vi.useRealTimers();
});

describe("parseMissionWorkerConfig", () => {
  it("uses the plan defaults for unset values", () => {
    expect(parseMissionWorkerConfig({})).toEqual({
      concurrency: 4,
      maxConcurrentPerUser: 1,
      leaseTtlMs: 120_000,
      heartbeatMs: 30_000,
      commandPollMs: 3_000,
      pollMs: 1_000,
      recoveryIntervalMs: 30_000,
    });
  });

  it("reads overrides and treats blanks as unset", () => {
    const config = parseMissionWorkerConfig({
      MISSION_WORKER_CONCURRENCY: "8",
      MISSION_MAX_CONCURRENT_PER_USER: "2",
      MISSION_LEASE_TTL_MS: "90000",
      MISSION_HEARTBEAT_MS: "15000",
      MISSION_COMMAND_POLL_MS: "2500",
      MISSION_WORKER_POLL_MS: "250",
      MISSION_RECOVERY_INTERVAL_MS: "45000",
    });
    expect(config).toEqual({
      concurrency: 8,
      maxConcurrentPerUser: 2,
      leaseTtlMs: 90_000,
      heartbeatMs: 15_000,
      commandPollMs: 2_500,
      pollMs: 250,
      recoveryIntervalMs: 45_000,
    });
    expect(
      parseMissionWorkerConfig({ MISSION_WORKER_CONCURRENCY: "  " }).concurrency,
    ).toBe(4);
  });

  it("clamps the command poll to 1–10 s", () => {
    expect(
      parseMissionWorkerConfig({ MISSION_COMMAND_POLL_MS: "50" }).commandPollMs,
    ).toBe(1_000);
    expect(
      parseMissionWorkerConfig({ MISSION_COMMAND_POLL_MS: "60000" })
        .commandPollMs,
    ).toBe(10_000);
  });

  it("throws on junk and non-integer values", () => {
    expect(() =>
      parseMissionWorkerConfig({ MISSION_HEARTBEAT_MS: "soon" }),
    ).toThrow(/integer/);
    expect(() =>
      parseMissionWorkerConfig({ MISSION_LEASE_TTL_MS: "120000.5" }),
    ).toThrow(/integer/);
    expect(() =>
      parseMissionWorkerConfig({ MISSION_WORKER_CONCURRENCY: "0" }),
    ).toThrow(/between 1 and 64/);
  });

  it("refuses a heartbeat that is not shorter than the lease", () => {
    expect(() =>
      parseMissionWorkerConfig({
        MISSION_LEASE_TTL_MS: "30000",
        MISSION_HEARTBEAT_MS: "30000",
      }),
    ).toThrow(/must be shorter/);
  });
});

describe("createWorkerId", () => {
  it("combines a sanitized host, pid, and random suffix", () => {
    const id = createWorkerId("box one/1");
    expect(id.startsWith(`box_one_1:${process.pid}:`)).toBe(true);
    expect(id.split(":")).toHaveLength(3);
    expect(createWorkerId("box")).not.toBe(createWorkerId("box"));
  });
});

describe("parseMissionWorkerBootEnv", () => {
  const base = {
    DATABASE_URL: "postgres://user:pass@localhost:5432/tackui",
    MISSION_CALLBACK_SECRET: "x".repeat(32),
    MISSION_CALLBACK_BASE_URL: "http://dispatcher:8000/",
    DB_ENCRYPTION_KEY: "a".repeat(64),
  };

  it("accepts a complete auth-mode environment and trims the base URL", () => {
    expect(parseMissionWorkerBootEnv(base)).toEqual({
      databaseUrl: base.DATABASE_URL,
      authDisabled: false,
      callbackBaseUrl: "http://dispatcher:8000",
      encryptionConfigured: true,
    });
  });

  it("allows solo mode without an encryption key", () => {
    const env = { ...base, AUTH_DISABLED: "true" };
    delete (env as { DB_ENCRYPTION_KEY?: string }).DB_ENCRYPTION_KEY;
    const parsed = parseMissionWorkerBootEnv(env);
    expect(parsed.authDisabled).toBe(true);
    expect(parsed.encryptionConfigured).toBe(false);
  });

  it("rejects a missing database URL", () => {
    expect(() =>
      parseMissionWorkerBootEnv({ ...base, DATABASE_URL: "  " }),
    ).toThrow(/DATABASE_URL is required/);
  });

  it("rejects a short or empty callback secret without echoing it", () => {
    const short = "short-secret";
    expect(() =>
      parseMissionWorkerBootEnv({ ...base, MISSION_CALLBACK_SECRET: short }),
    ).toThrow(/at least 32 bytes/);
    expect(() =>
      parseMissionWorkerBootEnv({ ...base, MISSION_CALLBACK_SECRET: "" }),
    ).toThrow(/at least 32 bytes/);
    try {
      parseMissionWorkerBootEnv({ ...base, MISSION_CALLBACK_SECRET: short });
    } catch (err) {
      expect(String(err)).not.toContain(short);
    }
  });

  it("requires and validates the callback base URL", () => {
    expect(() =>
      parseMissionWorkerBootEnv({ ...base, MISSION_CALLBACK_BASE_URL: "" }),
    ).toThrow(/MISSION_CALLBACK_BASE_URL is required/);
    expect(() =>
      parseMissionWorkerBootEnv({
        ...base,
        MISSION_CALLBACK_BASE_URL: "not a url",
      }),
    ).toThrow(/absolute http\(s\) URL/);
    expect(() =>
      parseMissionWorkerBootEnv({
        ...base,
        MISSION_CALLBACK_BASE_URL: "ftp://dispatcher",
      }),
    ).toThrow(/http or https/);
  });

  it("requires a well-formed encryption key in auth mode", () => {
    expect(() =>
      parseMissionWorkerBootEnv({ ...base, DB_ENCRYPTION_KEY: "" }),
    ).toThrow(/DB_ENCRYPTION_KEY is required/);
    expect(() =>
      parseMissionWorkerBootEnv({ ...base, DB_ENCRYPTION_KEY: "abc" }),
    ).toThrow(/malformed/);
    // A malformed key is rejected even in solo mode: silently running with a
    // typo'd key would fail every decryption later.
    expect(() =>
      parseMissionWorkerBootEnv({
        ...base,
        AUTH_DISABLED: "true",
        DB_ENCRYPTION_KEY: "zz".repeat(32),
      }),
    ).toThrow(/malformed/);
  });
});

describe("startLeaseHeartbeat", () => {
  it("renews on the interval and stops cleanly", async () => {
    vi.useFakeTimers();
    const update = vi.fn(async () => new Date());
    const heartbeat = startLeaseHeartbeat({
      missionId: "mission-1",
      workerId: "worker-a",
      ttlMs: 120_000,
      intervalMs: 30_000,
      onLost: vi.fn(),
      update,
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith("mission-1", "worker-a", 120_000);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(update).toHaveBeenCalledTimes(3);
    expect(heartbeat.lost()).toBe(false);

    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(update).toHaveBeenCalledTimes(3);
  });

  it("reports a lost lease exactly once and keeps ticking", async () => {
    vi.useFakeTimers();
    const onLost = vi.fn();
    const update = vi.fn(async () => null);
    startLeaseHeartbeat({
      missionId: "mission-1",
      workerId: "worker-a",
      ttlMs: 120_000,
      intervalMs: 1_000,
      onLost,
      update,
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(onLost).toHaveBeenCalledTimes(1);
  });

  it("declares the lease lost once renewals have failed past its TTL", async () => {
    vi.useFakeTimers();
    const onLost = vi.fn();
    const onError = vi.fn();
    const update = vi.fn(async () => {
      throw new Error("db down");
    });
    const heartbeat = startLeaseHeartbeat({
      missionId: "mission-1",
      workerId: "worker-a",
      ttlMs: 5_000,
      intervalMs: 1_000,
      onLost,
      onError,
      update,
    });

    await vi.advanceTimersByTimeAsync(4_000);
    expect(onLost).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(4);
    expect(heartbeat.lost()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(heartbeat.lost()).toBe(true);
    expect(update).toHaveBeenCalledTimes(5);

    // Once lost, the heartbeat never renews again (a recovered DB must not
    // revive an abandoned claim) and later failures are not re-reported.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onLost).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(4);
    expect(update).toHaveBeenCalledTimes(5);
    await heartbeat.stop();
  });

  it("survives a transient update failure", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const onLost = vi.fn();
    const update = vi
      .fn<() => Promise<Date | null>>()
      .mockRejectedValueOnce(new Error("db blip"))
      .mockResolvedValue(new Date());
    startLeaseHeartbeat({
      missionId: "mission-1",
      workerId: "worker-a",
      ttlMs: 120_000,
      intervalMs: 1_000,
      onLost,
      onError,
      update,
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onLost).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(2);
  });
});
