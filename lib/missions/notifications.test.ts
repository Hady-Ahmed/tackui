import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runMigrations } from "@/lib/db/migrate";
import { query } from "@/lib/db/pg";
import { createMission, getMission } from "./store";
import { notifyMissionTransition } from "./notifications";

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/client", () => ({ sendEmail }));

const USER = "notify-user";
const ORG = "notify-org";

function input(emailNotifications = true, userEmail: string | null = "alice@example.com") {
  return {
    orgId: ORG,
    userId: USER,
    userName: "Alice",
    userEmail,
    userRole: "user",
    model: { provider: "openai", id: "gpt-4o" }, tools: [], ownerAlerts: false,
    threadId: `thread-${Math.random().toString(36).slice(2)}`,
    title: "Mission: five drafts",
    goal: "Create five drafts.",
    successCriteria: "Five exist.",
    constraints: "Never publish.",
    maxCycles: 100,
    cycleTimeoutMinutes: 60,
    quietHours: null,
    minWakeMinutes: 5,
    emailNotifications,
  };
}

beforeEach(async () => {
  await runMigrations();
  await query("DELETE FROM missions");
  await query("DELETE FROM mission_events");
  sendEmail.mockReset();
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("notifyMissionTransition", () => {
  it("sends nothing when email is not opted in", async () => {
    const mission = await createMission(input(false));
    const sent = await notifyMissionTransition({
      mission,
      kind: "completed",
      key: "completed:c1",
    });

    expect(sent).toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends nothing when the owner has no email", async () => {
    const mission = await createMission(input(true, null));
    const sent = await notifyMissionTransition({
      mission,
      kind: "completed",
      key: "completed:c1",
    });

    expect(sent).toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends once per key and records the dedupe marker", async () => {
    vi.stubEnv("BETTER_AUTH_URL", "https://app.example");
    const mission = await createMission(input());

    expect(
      await notifyMissionTransition({
        mission,
        kind: "blocked",
        key: "blocked:b1",
      }),
    ).toBe(true);
    expect(
      await notifyMissionTransition({
        mission,
        kind: "blocked",
        key: "blocked:b1",
      }),
    ).toBe(false);

    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [to, content] = sendEmail.mock.calls[0];
    expect(to).toBe("alice@example.com");
    expect(content.subject).toBe(
      "Your mission needs you: Mission: five drafts",
    );
    expect(content.text).toContain(
      "https://app.example/app?mission=" + mission.id,
    );

    const events = await query<{ payload: { key: string } }>(
      `SELECT payload FROM mission_events
       WHERE mission_id = $1 AND type = 'notification_sent'`,
      [mission.id],
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].payload.key).toBe("blocked:b1");
    expect((await getMission(mission.id))?.lastNotifiedStatus).toBe("blocked");
  });

  it("sends once when two claims race for the same key", async () => {
    const mission = await createMission(input());

    const [first, second] = await Promise.all([
      notifyMissionTransition({
        mission,
        kind: "completed",
        key: "completed:c1",
      }),
      notifyMissionTransition({
        mission,
        kind: "completed",
        key: "completed:c1",
      }),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("sends again when a resolved mission blocks for a different reason", async () => {
    const mission = await createMission(input());

    expect(
      await notifyMissionTransition({
        mission,
        kind: "blocked",
        key: "blocked:b1",
      }),
    ).toBe(true);
    expect(
      await notifyMissionTransition({
        mission,
        kind: "blocked",
        key: "blocked:b2",
      }),
    ).toBe(true);

    expect(sendEmail).toHaveBeenCalledTimes(2);
  });

  it("includes only the human pause reason for a paused mission", async () => {
    const mission = await createMission(input());

    await notifyMissionTransition({
      mission,
      kind: "paused",
      key: "paused:c1",
      reason: "the cycle budget is exhausted",
    });

    const [, content] = sendEmail.mock.calls[0];
    expect(content.subject).toBe(
      "Your mission paused: the cycle budget is exhausted",
    );
    expect(content.text).toContain("the cycle budget is exhausted");
    // Link-only: no transcript, tool args, or credentials.
    expect(content.text).not.toContain("goal");
  });

  it("never breaks the caller when the marker write fails", async () => {
    const mission = await createMission(input());
    await query("DROP TABLE mission_events");

    expect(
      await notifyMissionTransition({
        mission,
        kind: "completed",
        key: "completed:c1",
      }),
    ).toBe(false);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
