import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  ownerLabels,
  ownerProcessAlive,
  sweepClientFor,
  sweepOrphanedTestcontainers,
  type SweepCandidate,
  type SweepClient,
} from "./test-postgres";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

function candidate(
  overrides: Partial<SweepCandidate> & { Id: string },
): SweepCandidate {
  return {
    Image: "postgres:16-alpine",
    Created: Math.floor((NOW - 2 * HOUR_MS) / 1000),
    State: "running",
    Labels: {
      "org.testcontainers": "true",
      "org.testcontainers.session-id": "session-1",
    },
    ...overrides,
  };
}

function ryuk(
  sessionId: string,
  overrides: Partial<SweepCandidate> = {},
): SweepCandidate {
  return candidate({
    Id: "ryuk-container",
    Image: "testcontainers/ryuk:0.11.0",
    Labels: {
      "org.testcontainers": "true",
      "org.testcontainers.ryuk": "true",
      "org.testcontainers.session-id": sessionId,
    },
    ...overrides,
  });
}

const OWNER_PID = 4242;
const OWNER_TOKEN = "1700000000:987654";

/** A Postgres testcontainer carrying #585's owner-pid identity labels. */
function ownerCandidate(
  id: string,
  opts: { sessionId?: string; token?: string } = {},
): SweepCandidate {
  return candidate({
    Id: id,
    Labels: {
      "org.testcontainers": "true",
      "org.testcontainers.session-id": opts.sessionId ?? "owner-session",
      "tackui.test-pid": String(OWNER_PID),
      "tackui.test-pid-start": opts.token ?? OWNER_TOKEN,
    },
  });
}

function fakeClient(containers: SweepCandidate[]): {
  client: SweepClient;
  removed: string[];
} {
  const removed: string[] = [];
  return {
    client: {
      list: async () => containers,
      remove: async (c) => {
        removed.push(c.Id);
      },
    },
    removed,
  };
}

describe("sweepOrphanedTestcontainers", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("removes an old testcontainer whose session has no running ryuk", async () => {
    const { client, removed } = fakeClient([candidate({ Id: "orphan-1" })]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual(["orphan-1"]);
    expect(removed).toEqual(["orphan-1"]);
  });

  it("leaves a young container untouched even with no running ryuk", async () => {
    const { client, removed } = fakeClient([
      candidate({
        Id: "young-1",
        Created: Math.floor((NOW - 30 * 60 * 1000) / 1000),
      }),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("leaves an old container alone while its session's ryuk is running", async () => {
    const { client, removed } = fakeClient([
      candidate({
        Id: "live-1",
        Labels: {
          "org.testcontainers": "true",
          "org.testcontainers.session-id": "live-session",
        },
      }),
      ryuk("live-session"),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("removes an old testcontainer with no session-id label", async () => {
    const { client, removed } = fakeClient([
      candidate({ Id: "no-session", Labels: { "org.testcontainers": "true" } }),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual(["no-session"]);
    expect(removed).toEqual(["no-session"]);
  });

  it("never touches an old non-testcontainer on the Postgres image", async () => {
    const { client, removed } = fakeClient([
      candidate({ Id: "dev-db", Labels: null }),
      candidate({ Id: "other-labels", Labels: { "com.example": "dev" } }),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("never touches an old testcontainer on a different image", async () => {
    const { client, removed } = fakeClient([
      candidate({ Id: "redis", Image: "redis:7-alpine" }),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("never touches the old ryuk container itself", async () => {
    // Exited + Postgres image, so neither the live-session rule nor the
    // image rule can exclude it — only the ryuk-label rule stands between
    // this container and removal.
    const { client, removed } = fakeClient([
      ryuk("stale-session", { Image: "postgres:16-alpine", State: "exited" }),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("removes an old container when its session's ryuk has exited", async () => {
    // An exited ryuk is not a live owner — only a RUNNING one protects the
    // session (the grace window keeps it running until it reaps).
    const { client, removed } = fakeClient([
      candidate({
        Id: "orphan-1",
        Labels: {
          "org.testcontainers": "true",
          "org.testcontainers.session-id": "dead-session",
        },
      }),
      ryuk("dead-session", { State: "exited" }),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual(["orphan-1"]);
    expect(removed).toEqual(["orphan-1"]);
  });

  it("leaves a young container alone even when its owner is provably dead", async () => {
    // The 1h grace window precedes the owner probe: a fresh container must
    // never be swept mid-startup, whatever the probe says.
    const young = ownerCandidate("young-owned");
    young.Created = Math.floor((NOW - 30 * 60 * 1000) / 1000);
    const { client, removed } = fakeClient([young]);

    const result = await sweepOrphanedTestcontainers(client, NOW, () => false);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("protects a container whose owner process is still alive, even with no ryuk", async () => {
    // #585 blind spot 2: a live session whose ryuk was killed by hand.
    // The owner pid is the primary signal; ryuk state is irrelevant.
    const { client, removed } = fakeClient([ownerCandidate("owned-live")]);

    const result = await sweepOrphanedTestcontainers(client, NOW, () => true);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("removes a dead owner's container even while its session's ryuk runs (wedged ryuk)", async () => {
    // #585 blind spot 1: a wedged ryuk that stays running must not keep the
    // dead owner's container forever.
    const { client, removed } = fakeClient([
      ownerCandidate("owned-dead", { sessionId: "wedged" }),
      ryuk("wedged"),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW, () => false);

    expect(result).toEqual(["owned-dead"]);
    expect(removed).toEqual(["owned-dead"]);
  });

  it("falls back to the ryuk rule when the owner labels are unusable", async () => {
    // A malformed pid/token is not an owner identity: do not probe, and
    // let the live ryuk protect the session like a pre-#585 container.
    const { client, removed } = fakeClient([
      candidate({
        Id: "bad-owner",
        Labels: {
          "org.testcontainers": "true",
          "org.testcontainers.session-id": "session-1",
          "tackui.test-pid": "0",
          "tackui.test-pid-start": "not-a-token",
        },
      }),
      ryuk("session-1"),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW, () => {
      throw new Error("probe must not run for unusable labels");
    });

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("counts a recycled pid as dead when its start token no longer matches", async () => {
    // The pid is live-looking; the token belongs to an older process. Token
    // comparison is the probe's job (see `ownerProcessAlive`), so the sweep
    // only sees `false` and may remove, even under a live ryuk.
    const { client, removed } = fakeClient([
      ownerCandidate("reused-pid", {
        sessionId: "reused",
        token: "1700000000:111111",
      }),
      ryuk("reused"),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW, () => false);

    expect(result).toEqual(["reused-pid"]);
    expect(removed).toEqual(["reused-pid"]);
  });

  it("falls back to the ryuk rule when the probe cannot tell (non-Linux)", async () => {
    const { client, removed } = fakeClient([
      ownerCandidate("owned-live-ryuk", { sessionId: "live-session" }),
      ryuk("live-session"),
      ownerCandidate("owned-no-ryuk", { sessionId: "gone-session" }),
    ]);

    const result = await sweepOrphanedTestcontainers(
      client,
      NOW,
      () => undefined,
    );

    expect(result).toEqual(["owned-no-ryuk"]);
    expect(removed).toEqual(["owned-no-ryuk"]);
  });

  it("falls back to the ryuk rule for containers without owner labels", async () => {
    // Pre-#585 containers (and every macOS container) carry no pid labels.
    // The probe must not even be consulted; a live ryuk still protects.
    const probe = vi.fn(() => true);
    const { client, removed } = fakeClient([
      candidate({
        Id: "unlabelled",
        Labels: {
          "org.testcontainers": "true",
          "org.testcontainers.session-id": "live-session",
        },
      }),
      ryuk("live-session"),
    ]);

    const result = await sweepOrphanedTestcontainers(client, NOW, probe);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
  });

  it("keeps sweeping when one removal rejects", async () => {
    const containers = [
      candidate({ Id: "fails" }),
      candidate({ Id: "succeeds" }),
    ];
    const removed: string[] = [];
    const client: SweepClient = {
      list: async () => containers,
      remove: async (c) => {
        if (c.Id === "fails") throw new Error("daemon said no");
        removed.push(c.Id);
      },
    };

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual(["succeeds"]);
    expect(removed).toEqual(["succeeds"]);
  });

  it("caps removals at 25 candidates per sweep", async () => {
    const containers = Array.from({ length: 30 }, (_, i) =>
      candidate({ Id: `orphan-${i}` }),
    );
    const { client, removed } = fakeClient(containers);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toHaveLength(25);
    expect(removed).toHaveLength(25);
    expect(removed).not.toContain("orphan-29");
  });

  it("does nothing when there are no candidates", async () => {
    const { client, removed } = fakeClient([]);

    const result = await sweepOrphanedTestcontainers(client, NOW);

    expect(result).toEqual([]);
    expect(removed).toEqual([]);
  });

  it("the runtime adapter lists all containers and force-removes", async () => {
    // Pins the exact adapter the sweep runs against Docker: without
    // `all: true` exited residue is invisible, and without `force` a
    // running container's remove 409s (the original bug this fixes).
    const listArgs: unknown[] = [];
    const removeArgs: unknown[] = [];
    const client = sweepClientFor({
      dockerode: {
        listContainers: async (opts) => {
          listArgs.push(opts);
          return [];
        },
      },
      getById: (id) => ({
        remove: async (opts) => {
          removeArgs.push({ id, opts });
        },
      }),
    });

    await client.list();
    await client.remove(candidate({ Id: "orphan-1" }));

    expect(listArgs).toEqual([{ all: true }]);
    expect(removeArgs).toEqual([
      { id: "orphan-1", opts: { force: true, v: true } },
    ]);
  });
});

describe("ownerLabels", () => {
  // No fake `/proc` on other platforms: the fallback is the documented
  // behaviour there, so the suite skips instead of exercising it.
  it.runIf(process.platform === "linux")(
    "returns this process's numeric pid and a boot-id:start token",
    () => {
      const labels = ownerLabels();

      expect(labels["tackui.test-pid"]).toBe(String(process.pid));
      expect(labels["tackui.test-pid-start"]).toMatch(/^[^:\s]+:\d+$/);
    },
  );

  it("degrades to no labels on a platform without /proc", () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", {
      value: "darwin",
      configurable: true,
    });
    try {
      expect(ownerLabels()).toEqual({});
      expect(ownerProcessAlive(process.pid, "boot:1")).toBeUndefined();
    } finally {
      if (original) Object.defineProperty(process, "platform", original);
    }
  });
});

describe("ownerProcessAlive", () => {
  it.runIf(process.platform === "linux")(
    "proves our own process alive from its real token",
    () => {
      const token = ownerLabels()["tackui.test-pid-start"];

      expect(token).toBeDefined();
      expect(ownerProcessAlive(process.pid, token ?? "")).toBe(true);
    },
  );

  it.runIf(process.platform === "linux")(
    "returns false for our live pid when the token is stale (pid reuse)",
    () => {
      expect(ownerProcessAlive(process.pid, "0:0")).toBe(false);
    },
  );

  it.runIf(process.platform === "linux")(
    "returns false for a pid that cannot exist",
    () => {
      // Above every kernel pid_max (max 2^22), so /proc/<pid>/stat is
      // ENOENT by construction — no dependence on a "likely free" pid.
      expect(ownerProcessAlive(2 ** 31 - 1, "1:1")).toBe(false);
    },
  );

  it.runIf(process.platform === "linux")(
    "protects the container when the label token is malformed",
    () => {
      // Never guess from corruption: an unparseable token counts as alive.
      expect(ownerProcessAlive(process.pid, "not-a-token")).toBe(true);
    },
  );
});
