import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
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
