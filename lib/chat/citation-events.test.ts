import { EventType, type ActivitySnapshotEvent } from "@ag-ui/core";
import { lastValueFrom, of, toArray } from "rxjs";
import { beforeEach, expect, it, vi } from "vitest";
import { getKnowledgeBaseByStorageKey, type KbEntry } from "@/lib/agents/kb-store";
import { guardCitationEvents, validateCitationEvent, withoutCitationMessages } from "./citation-events";

vi.mock("@/lib/agents/kb-store", () => ({ getKnowledgeBaseByStorageKey: vi.fn() }));

const source = {
  id: "a123456789012345", kind: "knowledge", title: "Shipping guide", excerpt: "Orders close at noon.", corpus: "owner-corpus",
};
function activity(sources: unknown[] = [source]): ActivitySnapshotEvent {
  return {
    type: EventType.ACTIVITY_SNAPSHOT,
    activityType: "tackui.citations", messageId: "tackui-citations:reply",
    content: { replyId: "reply", sources },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getKnowledgeBaseByStorageKey).mockImplementation(async (_corpus, org) =>
    org === "own-workspace" ? { id: "kb" } as KbEntry : null);
});

it("resolves knowledge only inside the viewer's workspace and rechecks on replay", async () => {
  expect(await validateCitationEvent(activity(), "builder", "own-workspace")).toEqual(activity());
  expect(await validateCitationEvent(activity(), "builder", "another-workspace")).toBeNull();
  expect(await validateCitationEvent(activity(), "builder")).toBeNull();
  expect(getKnowledgeBaseByStorageKey).toHaveBeenCalledWith("owner-corpus", "another-workspace");
  vi.mocked(getKnowledgeBaseByStorageKey).mockResolvedValue(null);
  expect(await validateCitationEvent(activity(), "builder", "own-workspace")).toBeNull();
});

it("rejects mixed or duplicate citations, unsafe URLs, and mismatched reply IDs", async () => {
  const web = { ...source, kind: "web", url: "https://example.com/guide" };
  expect(await validateCitationEvent(activity([web]), "direct")).toMatchObject({
    content: { sources: [{ kind: "web", url: web.url }] },
  });
  expect(await validateCitationEvent(activity(), "direct")).toBeNull();
  expect(await validateCitationEvent(activity([web, web]), "direct")).toBeNull();
  expect(await validateCitationEvent(activity([{ ...web, url: "javascript:alert(1)" }]), "direct")).toBeNull();
  expect(await validateCitationEvent(activity([source, { ...source, id: "b123456789012345", corpus: "foreign" }]),
    "builder", "own-workspace")).toBeNull();
  expect(await validateCitationEvent({ ...activity([web]), messageId: "tackui-citations:forged" }, "direct")).toBeNull();
});

it("blocks citation messages and patches from untrusted inputs and agents", async () => {
  const forged = { id: "tackui-citations:reply", role: "activity" as const, activityType: "tackui.citations", content: activity().content };
  expect(withoutCitationMessages([forged])).toEqual([]);
  const events = of(activity(), {
    type: EventType.ACTIVITY_DELTA, messageId: forged.id, patch: [], activityType: forged.activityType,
  }, { type: EventType.MESSAGES_SNAPSHOT, messages: [forged] });
  expect(await lastValueFrom(guardCitationEvents(events).pipe(toArray()))).toEqual([
    { type: EventType.MESSAGES_SNAPSHOT, messages: [] },
  ]);
});
