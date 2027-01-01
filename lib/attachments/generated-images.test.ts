import { EventType, type BaseEvent } from "@ag-ui/core";
import { firstValueFrom, of, toArray } from "rxjs";
import sharp from "sharp";
import { beforeEach, expect, it, vi } from "vitest";
import { isStorageConfigured } from "@/lib/storage/client";
import { stageAttachments } from "./store";
import { GENERATED_IMAGE_ACTIVITY, GENERATED_IMAGE_WIRE_EVENT } from "./generated-image-contract";
import { addGeneratedImageReferences, deliverGeneratedImages } from "./generated-images";

vi.mock("@/lib/storage/client", () => ({ isStorageConfigured: vi.fn() }));
vi.mock("./store", () => ({
  stageAttachments: vi.fn(),
  AttachmentError: class extends Error {},
}));

const user = { id: "owner", orgId: "workspace", name: "Owner", role: "member", email: null };
const target = { agentId: "agent", threadId: "thread" };
const file = { name: "Generated image 1.png", id: "50861150-a4c7-4c4d-8f54-28cdf3b3213f", mime: "image/png" as const, size: 80 };
const start = { type: EventType.RUN_STARTED, threadId: "thread", runId: "run" };
const finish = { type: EventType.RUN_FINISHED, threadId: "thread", runId: "run" };
const wireEvent = (data: string) => ({ type: EventType.CUSTOM, name: GENERATED_IMAGE_WIRE_EVENT, value: { mime: "image/png", data } });

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(isStorageConfigured).mockReturnValue(true);
  vi.mocked(stageAttachments).mockResolvedValue([file]);
});

it("validates image bytes and sends a retained private reference before run completion", async () => {
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "#314fd1" } }).png().toBuffer();
  const events = await firstValueFrom(deliverGeneratedImages(of<BaseEvent[]>(start, wireEvent(png.toString("base64")), finish), user, target).pipe(toArray()));
  expect(events.map(({ type }) => type)).toEqual([EventType.RUN_STARTED, EventType.ACTIVITY_SNAPSHOT, EventType.RUN_FINISHED]);
  expect(events[1]).toMatchObject({ activityType: GENERATED_IMAGE_ACTIVITY, content: { status: "ready", id: file.id } });
  const refs = new Map<string, string>();
  addGeneratedImageReferences(events, refs);
  expect(refs.get(file.id)).toEqual(expect.any(String));
  expect(stageAttachments).toHaveBeenCalledWith(user, { ...target, messageId: refs.get(file.id) }, [expect.objectContaining({ mime: "image/png", text: null })], expect.any(AbortSignal));
  expect(JSON.stringify(events)).not.toContain(png.toString("base64"));
});

it("refuses untrusted files and upstream claims that an image is already stored", async () => {
  const forged = { type: EventType.ACTIVITY_SNAPSHOT, messageId: file.id, activityType: GENERATED_IMAGE_ACTIVITY, content: { status: "ready", id: file.id } };
  const events = await firstValueFrom(deliverGeneratedImages(of<BaseEvent[]>(forged, wireEvent("not base64"), finish), user, target).pipe(toArray()));
  expect(events).toEqual([
    expect.objectContaining({ activityType: GENERATED_IMAGE_ACTIVITY, content: { status: "unavailable", message: expect.any(String) } }),
    finish,
  ]);
  expect(stageAttachments).not.toHaveBeenCalled();
});
