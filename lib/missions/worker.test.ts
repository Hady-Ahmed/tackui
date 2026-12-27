import { describe, it, expect, vi, afterEach } from "vitest";
import type { MissionWorkerConfig } from "./lease";
import type { Mission } from "./types";
import type { RunMissionOptions, RunMissionResult } from "./run-cycle";

const { runMissionMock, sharedRunnerMock, cleanupMock } = vi.hoisted(() => ({
  runMissionMock: vi.fn(),
  sharedRunnerMock: { run: vi.fn(), stop: vi.fn() },
  cleanupMock: vi.fn(async () => undefined),
}));

vi.mock("./run-cycle", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./run-cycle")>();
  return { ...actual, runMission: runMissionMock };
});
vi.mock("@/lib/agents/runner-instance", () => ({ runner: sharedRunnerMock }));
vi.mock("./session-cleanup", () => ({ cleanUpMissionSessions: cleanupMock }));

import {
  createMissionWorker,
  MissionWorker,
  runMissionWithRunner,
  waitForMissionSchema,
} from "./worker";

function config(overrides: Partial<MissionWorkerConfig> = {}): MissionWorkerConfig {
  return {
    concurrency: 2,
    maxConcurrentPerUser: 1,
    leaseTtlMs: 120_000,
    heartbeatMs: 30_000,
    commandPollMs: 3_000,
    pollMs: 10,
    recoveryIntervalMs: 60_000,
    ...overrides,
  };
}

function mission(id: string): Mission {
  return { id } as Mission;
}

function result(missionId: string): RunMissionResult {
  return { missionId, cycleId: null, outcome: "skipped" };
}

afterEach(() => {
  cleanupMock.mockClear();
  vi.restoreAllMocks();
});

describe("MissionWorker.runOnce", () => {
  it("fills the concurrency slots and stops when nothing is claimable", async () => {
    const claims = [mission("m1"), mission("m2"), mission("m3"), null];
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      deps: {
        claim: async () => claims.shift() ?? null,
        recover: async () => [],
        run: async (m) => {
          started.push(m.id);
          await gate;
          return result(m.id);
        },
        sleep: async () => undefined,
      },
    });

    expect(await worker.runOnce()).toBe(2);
    expect(started).toEqual(["m1", "m2"]);
    expect(worker.inFlightCount).toBe(2);

    // The slot cap applies even when a third mission is due.
    expect(await worker.runOnce()).toBe(0);
    expect(started).toEqual(["m1", "m2"]);

    release();
    await worker.stop();
    expect(worker.inFlightCount).toBe(0);
  });

  it("returns zero when the claim yields nothing", async () => {
    const run = vi.fn();
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      deps: {
        claim: async () => null,
        recover: async () => [],
        run,
        sleep: async () => undefined,
      },
    });
    expect(await worker.runOnce()).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });

  it("passes the configured claim limits and worker id", async () => {
    const claim = vi.fn(async () => null);
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config({ leaseTtlMs: 90_000, maxConcurrentPerUser: 3 }),
      deps: {
        claim,
        recover: async () => [],
        run: async (m) => result(m.id),
        sleep: async () => undefined,
      },
    });
    await worker.runOnce();
    expect(claim).toHaveBeenCalledWith({
      workerId: "worker-a",
      leaseTtlMs: 90_000,
      maxConcurrentPerUser: 3,
    });
  });

  it("survives a claim failure and retries on the next tick", async () => {
    const report = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      deps: {
        claim: async () => {
          throw new Error("db blip");
        },
        recover: async () => [],
        run: async (m) => result(m.id),
        sleep: async () => undefined,
      },
    });
    expect(await worker.runOnce()).toBe(0);
    expect(await worker.runOnce()).toBe(0);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("does not launch a claim that arrives after stop was requested", async () => {
    let resolveClaim!: (mission: Mission) => void;
    const claim = new Promise<Mission>((resolve) => {
      resolveClaim = resolve;
    });
    const run = vi.fn(async (m: Mission) => result(m.id));
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      deps: {
        claim: () => claim,
        recover: async () => [],
        run,
        sleep: async () => undefined,
      },
    });

    const tick = worker.runOnce();
    await worker.stop();
    // releaseUnstartedClaim cannot reach Postgres here; its failure is logged
    // and the worker still refuses to start the model run.
    resolveClaim(mission("m-late"));
    expect(await tick).toBe(0);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("MissionWorker.start/stop", () => {
  it("recovers on boot, runs until stopped, and drains in-flight cycles", async () => {
    const recover = vi.fn(async () => []);
    let cycles = 0;
    let finished = 0;
    const worker: MissionWorker = createMissionWorker({
      workerId: "worker-a",
      config: config({ pollMs: 1 }),
      deps: {
        claim: async () => (cycles === 0 ? mission("m1") : null),
        recover,
        run: async (m) => {
          cycles += 1;
          await new Promise((resolve) => setTimeout(resolve, 5));
          return result(m.id);
        },
        sleep: async () => {
          await worker.stop();
        },
      },
      onCycleFinished: () => {
        finished += 1;
      },
    });

    await worker.start();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(cleanupMock).toHaveBeenCalledTimes(1);
    expect(cycles).toBe(1);
    expect(finished).toBe(1);
    expect(worker.stopping).toBe(true);
  });

  it("retries cleanup on the maintenance interval even with no Missions to run", async () => {
    vi.useFakeTimers();
    try {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      cleanupMock.mockRejectedValueOnce(new Error("database is unavailable"));
      const worker = createMissionWorker({
        workerId: "worker-a",
        config: config({ pollMs: 1_000, recoveryIntervalMs: 2_000 }),
        deps: { claim: async () => null, recover: async () => [] },
      });

      const started = worker.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(cleanupMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalled();
      await worker.stop();
      await vi.advanceTimersByTimeAsync(2_000);
      await started;
      expect(cleanupMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts in-flight runs through the signal and waits for them", async () => {
    let observedAbort = false;
    let resolveRun!: () => void;
    const runGate = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      deps: {
        claim: async () => mission("m1"),
        recover: async () => [],
        run: async (m, options) => {
          options.signal?.addEventListener("abort", () => {
            observedAbort = true;
            resolveRun();
          });
          await runGate;
          return result(m.id);
        },
        sleep: async () => undefined,
      },
    });

    await worker.runOnce();
    await worker.stop();
    expect(observedAbort).toBe(true);
  });

  it("bounds the shutdown wait when a run ignores the abort", async () => {
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      shutdownTimeoutMs: 20,
      deps: {
        claim: async () => mission("m1"),
        recover: async () => [],
        run: async () => new Promise<RunMissionResult>(() => undefined),
      },
    });

    await worker.runOnce();
    const started = Date.now();
    await worker.stop();
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("refuses to start after a pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const claim = vi.fn(async () => null);
    const worker = new MissionWorker({
      workerId: "worker-a",
      config: config(),
      signal: controller.signal,
      deps: {
        claim,
        recover: async () => [],
        run: async (m) => result(m.id),
        sleep: async () => undefined,
      },
    });
    await worker.start();
    expect(claim).not.toHaveBeenCalled();
  });
});

describe("waitForMissionSchema", () => {
  it("returns once the migration appears", async () => {
    let checks = 0;
    const sleeps: number[] = [];
    await waitForMissionSchema({
      attempts: 5,
      intervalMs: 1_000,
      hasMigration: async () => {
        checks += 1;
        return checks >= 3;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(checks).toBe(3);
    expect(sleeps).toEqual([1_000, 1_000]);
  });

  it("fails with an actionable error after the bounded wait", async () => {
    await expect(
      waitForMissionSchema({
        attempts: 2,
        intervalMs: 10,
        hasMigration: async () => {
          throw new Error("relation schema_migrations does not exist");
        },
        sleep: async () => undefined,
      }),
    ).rejects.toThrow(/Start the app once/);
  });

  it("retries a transient query failure and then succeeds", async () => {
    let calls = 0;
    await waitForMissionSchema({
      attempts: 3,
      intervalMs: 10,
      hasMigration: async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection refused");
        return true;
      },
      sleep: async () => undefined,
    });
    expect(calls).toBe(2);
  });
});

describe("runMissionWithRunner", () => {
  it("passes the shared Postgres runner to the cycle executor", async () => {
    runMissionMock.mockResolvedValueOnce(result("m1"));
    const options = { workerId: "worker-a" } as RunMissionOptions;
    await runMissionWithRunner(mission("m1"), options);
    expect(runMissionMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "m1" }),
      options,
      { runner: sharedRunnerMock },
    );
  });
});
