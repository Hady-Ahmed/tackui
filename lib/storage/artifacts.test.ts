/**
 * Mission artifact store. Real Postgres: the per-mission caps are re-checked
 * under a `SELECT ... FOR UPDATE` on the mission row, which pg-mem does not
 * model faithfully.
 */
import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useRealPostgres } from "@/lib/db/test-postgres";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { createMission } from "@/lib/missions/store";
import { assertSafeUrl, fetchGuardedRedirects, UnsafeUrlError } from "@/lib/net/safe-fetch";
import {
  ArtifactError,
  MAX_ARTIFACT_BYTES,
  MAX_MISSION_ARTIFACTS,
  getArtifact,
  listMissionArtifacts,
  resolveReportArtifactRefs,
  saveArtifactSchema,
  saveMissionArtifact,
  sniffArtifactMime,
} from "./artifacts";
import { deleteObject, putObject, StorageNotConfiguredError } from "./client";

vi.mock("@/lib/net/safe-fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/safe-fetch")>();
  return {
    ...actual,
    assertSafeUrl: vi.fn(),
    fetchGuardedRedirects: vi.fn(),
  };
});

vi.mock("./client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client")>();
  return {
    ...actual,
    putObject: vi.fn(),
    deleteObject: vi.fn(),
  };
});

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02,
]);
const PDF = Buffer.from("%PDF-1.7\n");

let restorePg: (() => void) | null = null;
let pgStarted = false;

beforeAll(async () => {
  restorePg = await useRealPostgres();
  pgStarted = restorePg !== null;
});

afterAll(() => {
  restorePg?.();
  restorePg = null;
});

beforeEach(async () => {
  vi.mocked(putObject).mockReset().mockResolvedValue(undefined);
  vi.mocked(deleteObject).mockReset().mockResolvedValue(undefined);
  vi.mocked(assertSafeUrl).mockReset().mockResolvedValue(undefined);
  vi.mocked(fetchGuardedRedirects).mockReset();
  if (!pgStarted) return;
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM thread_metadata");
});

function itPg(name: string, fn: () => Promise<void>): void {
  it(name, async (ctx) => {
    ctx.skip(!pgStarted, "Real Postgres (Docker) unavailable");
    await fn();
  });
}

async function seedMission() {
  return createMission({
    orgId: "org-artifacts",
    userId: "user-artifacts",
    userName: "Alice",
    userEmail: null,
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${randomUUID()}`,
    title: "Mission: artifacts",
    goal: "Produce images.",
    successCriteria: null,
    constraints: null,
    maxCycles: 10,
    cycleTimeoutMinutes: 30,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications: false,
  });
}

const CYCLE = "cycle-1";

describe("sniffArtifactMime", () => {
  it("identifies the allowlisted formats by magic bytes", () => {
    expect(sniffArtifactMime(PNG)).toBe("image/png");
    expect(sniffArtifactMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg",
    );
    expect(sniffArtifactMime(Buffer.from("GIF89a......"))).toBe("image/gif");
    expect(
      sniffArtifactMime(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")),
    ).toBe("image/webp");
    expect(sniffArtifactMime(PDF)).toBe("application/pdf");
    expect(sniffArtifactMime(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(
      "application/zip",
    );
    expect(sniffArtifactMime(Buffer.from("name,price\nx,1\n"))).toBe(
      "text/plain",
    );
  });

  it("returns null for binary payloads outside the allowlist", () => {
    expect(sniffArtifactMime(Buffer.from([0x00, 0x01, 0x02, 0xff]))).toBeNull();
    expect(sniffArtifactMime(Buffer.from("<svg></svg>"))).toBe("text/plain");
  });
});

describe("saveArtifactSchema", () => {
  it("requires exactly one source", () => {
    expect(
      saveArtifactSchema.safeParse({ name: "x", mime: "image/png" }).success,
    ).toBe(false);
    expect(
      saveArtifactSchema.safeParse({
        name: "x",
        mime: "image/png",
        url: "https://example.com/x.png",
        base64: "aGVsbG8=",
      }).success,
    ).toBe(false);
    expect(
      saveArtifactSchema.safeParse({
        name: "x",
        mime: "image/png",
        url: "https://example.com/x.png",
      }).success,
    ).toBe(true);
  });

  it("refuses SVG, HTML, and oversized metadata", () => {
    expect(
      saveArtifactSchema.safeParse({
        name: "x",
        mime: "image/svg+xml",
        base64: "aGVsbG8=",
      }).success,
    ).toBe(false);
    expect(
      saveArtifactSchema.safeParse({
        name: "x",
        mime: "text/html",
        base64: "aGVsbG8=",
      }).success,
    ).toBe(false);
    expect(
      saveArtifactSchema.safeParse({
        name: "x",
        mime: "image/png",
        base64: "aGVsbG8=",
        metadata: { blob: "x".repeat(5000) },
      }).success,
    ).toBe(false);
  });
});

describe("saveMissionArtifact", () => {
  itPg("stores bytes and metadata, journals the save, and lists it", async () => {
    const mission = await seedMission();
    const bytes = PNG.toString("base64");

    const saved = await saveMissionArtifact(mission, CYCLE, {
      name: "draft.png",
      mime: "image/png",
      base64: bytes,
      metadata: { width: 2000 },
    });

    expect(putObject).toHaveBeenCalledTimes(1);
    const [key, body, contentType] = vi.mocked(putObject).mock.calls[0]!;
    expect(key.startsWith(`missions/${mission.id}/`)).toBe(true);
    expect(Buffer.from(body).equals(PNG)).toBe(true);
    expect(contentType).toBe("image/png");

    const artifact = await getArtifact(saved.artifactId);
    expect(artifact).toMatchObject({
      missionId: mission.id,
      cycleId: CYCLE,
      name: "draft.png",
      mime: "image/png",
      size: PNG.byteLength,
      storageKey: key,
      metadata: { width: 2000 },
    });

    const list = await listMissionArtifacts(mission.id);
    expect(list).toHaveLength(1);
    expect(list[0]!.id).toBe(saved.artifactId);

    const events = await query<{ type: string }>(
      `SELECT type FROM mission_events WHERE mission_id = $1`,
      [mission.id],
    );
    expect(events.rows.map((row) => row.type)).toContain("artifact_saved");
  });

  itPg("redacts secret-shaped metadata keys before storing and listing", async () => {
    const mission = await seedMission();
    const saved = await saveMissionArtifact(mission, CYCLE, {
      name: "draft.png",
      mime: "image/png",
      base64: PNG.toString("base64"),
      metadata: { width: 2000, api_key: "sk-test-secret" },
    });

    const artifact = await getArtifact(saved.artifactId);
    expect(artifact?.metadata).toEqual({ width: 2000, api_key: "[redacted]" });

    const listed = await listMissionArtifacts(mission.id);
    expect(listed[0]?.metadata).toEqual({ width: 2000, api_key: "[redacted]" });
  });

  itPg("fetches a URL through the guard and sniffs the bytes", async () => {
    vi.mocked(fetchGuardedRedirects).mockResolvedValue(
      new Response(PDF, {
        status: 200,
        headers: { "Content-Type": "application/pdf" },
      }),
    );
    const mission = await seedMission();

    const saved = await saveMissionArtifact(mission, CYCLE, {
      name: "report.pdf",
      mime: "application/pdf",
      url: "https://example.com/report.pdf",
    });

    expect(assertSafeUrl).toHaveBeenCalledWith("https://example.com/report.pdf");
    expect((await getArtifact(saved.artifactId))?.size).toBe(PDF.byteLength);
  });

  itPg("rejects a declared MIME that does not match the bytes", async () => {
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "fake.png",
        mime: "image/png",
        base64: Buffer.from("hello").toString("base64"),
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
      status: 400,
    });

    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects an oversized content-length before buffering", async () => {
    vi.mocked(fetchGuardedRedirects).mockResolvedValue(
      new Response(new Uint8Array([1]), {
        status: 200,
        headers: { "Content-Length": String(MAX_ARTIFACT_BYTES + 1) },
      }),
    );
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "huge.png",
        mime: "image/png",
        url: "https://example.com/huge.png",
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
      status: 413,
    });
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a streamed body past the cap without a content-length", async () => {
    const megabyte = new Uint8Array(1024 * 1024);
    vi.mocked(fetchGuardedRedirects).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let index = 0; index < 26; index += 1) {
              controller.enqueue(megabyte);
            }
            controller.close();
          },
        }),
        { status: 200 },
      ),
    );
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "huge.png",
        mime: "image/png",
        url: "https://example.com/huge.png",
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_TOO_LARGE",
      status: 413,
    });
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("counts the stream when content-length lies", async () => {
    const megabyte = new Uint8Array(1024 * 1024);
    vi.mocked(fetchGuardedRedirects).mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (let index = 0; index < 26; index += 1) {
              controller.enqueue(megabyte);
            }
            controller.close();
          },
        }),
        { status: 200, headers: { "Content-Length": "10" } },
      ),
    );
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "huge.png",
        mime: "image/png",
        url: "https://example.com/huge.png",
      }),
    ).rejects.toMatchObject({ code: "ARTIFACT_TOO_LARGE" });
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects a redirect hop that downgrades to plain http", async () => {
    const response = new Response(PNG, { status: 200 });
    Object.defineProperty(response, "url", {
      value: "http://example.com/downgraded.png",
    });
    vi.mocked(fetchGuardedRedirects).mockResolvedValue(response);
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "draft.png",
        mime: "image/png",
        url: "https://example.com/redirects.png",
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
      status: 400,
    });
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("rejects private URLs without uploading", async () => {
    vi.mocked(assertSafeUrl).mockRejectedValue(
      new UnsafeUrlError("private address"),
    );
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "internal.png",
        mime: "image/png",
        url: "https://169.254.169.254/latest/meta-data",
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
      status: 400,
    });
    expect(putObject).not.toHaveBeenCalled();
  });

  itPg("reports storage as unavailable when the bucket is unconfigured", async () => {
    vi.mocked(putObject).mockRejectedValue(new StorageNotConfiguredError());
    const mission = await seedMission();

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "draft.png",
        mime: "image/png",
        base64: PNG.toString("base64"),
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_STORAGE_UNAVAILABLE",
      status: 503,
    });
    expect(putObject).toHaveBeenCalledTimes(1);
  });

  itPg("enforces the per-mission byte cap under the row lock", async () => {
    const mission = await seedMission();
    // 20 x 25 MB = the 500 MB budget, below the 50-file cap.
    for (let index = 0; index < 20; index += 1) {
      await query(
        `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id,
           name, mime, size, storage_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          `big-${index}`,
          mission.orgId,
          mission.userId,
          mission.id,
          CYCLE,
          `big-${index}.png`,
          "image/png",
          25 * 1024 * 1024,
          `missions/${mission.id}/big-${index}`,
        ],
      );
    }

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "one-more.png",
        mime: "image/png",
        base64: PNG.toString("base64"),
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_LIMIT",
      status: 409,
    });
    expect(putObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledTimes(1);
    const count = await query<{ count: string }>(
      `SELECT count(*)::int AS count FROM artifacts WHERE mission_id = $1`,
      [mission.id],
    );
    expect(Number(count.rows[0]!.count)).toBe(20);
  });

  itPg("deletes the uploaded object when the mission disappears mid-upload", async () => {
    const mission = await seedMission();
    vi.mocked(putObject).mockImplementation(async () => {
      await query(`DELETE FROM missions WHERE id = $1`, [mission.id]);
    });

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "late.png",
        mime: "image/png",
        base64: PNG.toString("base64"),
      }),
    ).rejects.toMatchObject({
      code: "ARTIFACT_INVALID",
      status: 404,
    });
    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledWith(
      vi.mocked(putObject).mock.calls[0]![0],
    );
  });

  itPg("enforces the 50-artifact cap and deletes the orphaned object", async () => {
    const mission = await seedMission();
    for (let index = 0; index < MAX_MISSION_ARTIFACTS; index += 1) {
      await query(
        `INSERT INTO artifacts (id, org_id, user_id, mission_id, cycle_id,
           name, mime, size, storage_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          `artifact-${index}`,
          mission.orgId,
          mission.userId,
          mission.id,
          CYCLE,
          `old-${index}.png`,
          "image/png",
          1,
          `missions/${mission.id}/old-${index}`,
        ],
      );
    }

    await expect(
      saveMissionArtifact(mission, CYCLE, {
        name: "extra.png",
        mime: "image/png",
        base64: PNG.toString("base64"),
      }),
    ).rejects.toBeInstanceOf(ArtifactError);

    expect(putObject).toHaveBeenCalledTimes(1);
    expect(deleteObject).toHaveBeenCalledTimes(1);
    const key = vi.mocked(putObject).mock.calls[0]![0];
    expect(deleteObject).toHaveBeenCalledWith(key);

    const count = await query<{ count: string }>(
      `SELECT count(*)::int AS count FROM artifacts WHERE mission_id = $1`,
      [mission.id],
    );
    expect(Number(count.rows[0]!.count)).toBe(MAX_MISSION_ARTIFACTS);
  });

  itPg("resolves only mission-owned report artifact ids", async () => {
    const mission = await seedMission();
    const otherMission = await seedMission();
    const saved = await saveMissionArtifact(mission, CYCLE, {
      name: "draft.png",
      mime: "image/png",
      base64: PNG.toString("base64"),
    });
    const foreign = await saveMissionArtifact(otherMission, CYCLE, {
      name: "foreign.png",
      mime: "image/png",
      base64: PNG.toString("base64"),
    });

    const refs = await resolveReportArtifactRefs(mission.id, [
      saved.artifactId,
      foreign.artifactId,
      "unknown-id",
      saved.artifactId,
    ]);

    expect(refs).toEqual([{ id: saved.artifactId, name: "draft.png" }]);
    await expect(
      resolveReportArtifactRefs(mission.id, []),
    ).resolves.toEqual([]);
  });
});
