import { randomUUID } from "node:crypto";
import { EventType, type ActivitySnapshotEvent, type BaseEvent, type CustomEvent } from "@ag-ui/core";
import { concatMap, filter, finalize, map, type Observable } from "rxjs";
import { z } from "zod";
import type { RequestUser } from "@/lib/auth/request-context";
import { logWarn } from "@/lib/log/error";
import { isStorageConfigured } from "@/lib/storage/client";
import { GENERATED_IMAGE_ACTIVITY, GENERATED_IMAGE_WIRE_EVENT, generatedImageContent } from "./generated-image-contract";
import { AttachmentError, stageAttachments } from "./store";
import { validateAttachment } from "./validate";

const maxImageBytes = 10 * 1024 * 1024;
const maxRunBytes = 20 * 1024 * 1024;
const names = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" } as const;
const wireImage = z.object({ mime: z.enum(["image/png", "image/jpeg", "image/webp"]), data: z.string().max(Math.ceil(maxImageBytes / 3) * 4) });

function isImageEvent(event: BaseEvent): event is CustomEvent {
  return event.type === EventType.CUSTOM && (event as CustomEvent).name === GENERATED_IMAGE_WIRE_EVENT;
}

export function deliverGeneratedImages(
  events: Observable<BaseEvent>, user: RequestUser, target: { agentId: string; threadId: string },
) {
  const controller = new AbortController();
  let queued = 0;
  let processed = 0;
  let totalBytes = 0;

  async function save(event: CustomEvent, index: number): Promise<ActivitySnapshotEvent> {
    const messageId = randomUUID();
    const activity = { type: EventType.ACTIVITY_SNAPSHOT, activityType: GENERATED_IMAGE_ACTIVITY, messageId } as const;
    try {
      if ((event.value as { unavailable?: unknown } | null)?.unavailable === true) {
        throw new AttachmentError("Some image output exceeded Chat’s limits or used an unsupported format.");
      }
      if (!isStorageConfigured()) throw new AttachmentError("Generated images require chat file storage.");
      const parsed = wireImage.safeParse(event.value);
      if (!parsed.success) throw new AttachmentError("The generated image could not be read.");
      const { mime, data } = parsed.data;
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length || bytes.length > maxImageBytes || bytes.toString("base64") !== data) {
        throw new AttachmentError("The generated image could not be read.");
      }
      totalBytes += bytes.length;
      if (index > 4 || totalBytes > maxRunBytes) throw new AttachmentError("This reply exceeded the generated image limit.");
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
      const name = `Generated image ${index}.${names[mime]}`;
      const file = await validateAttachment(new File([bytes], name, { type: mime }), maxImageBytes, signal);
      const [stored] = await stageAttachments(user, { ...target, messageId }, [{ ...file, name }], signal);
      return { ...activity, content: { status: "ready", id: stored.id, name: stored.name } };
    } catch (error) {
      // Provider payloads can contain data, including image bytes. Keep them out of logs.
      if (!(error instanceof AttachmentError) && !controller.signal.aborted) {
        logWarn("[chat images] generated image could not be saved", "Image processing or storage failed");
      }
      return { ...activity, content: { status: "unavailable", message: error instanceof AttachmentError
        ? error.message : "Couldn’t save the generated image. Try again." } };
    }
  }

  return events.pipe(
    filter((event) => {
      if (isImageEvent(event)) return ++queued <= 5;
      return event.type !== EventType.ACTIVITY_SNAPSHOT || (event as ActivitySnapshotEvent).activityType !== GENERATED_IMAGE_ACTIVITY;
    }),
    // Reject oversized provider payloads before they can wait behind a bucket write.
    map((event) => isImageEvent(event) && !wireImage.safeParse(event.value).success
      ? { type: EventType.CUSTOM, name: GENERATED_IMAGE_WIRE_EVENT, value: { unavailable: true } } satisfies CustomEvent
      : event),
    concatMap((event) => isImageEvent(event) ? save(event, ++processed) : [event]),
    finalize(() => controller.abort()),
  );
}

export function addGeneratedImageReferences(events: readonly BaseEvent[], refs: Map<string, string>): void {
  for (const event of events) {
    if (event.type !== EventType.ACTIVITY_SNAPSHOT) continue;
    const activity = event as ActivitySnapshotEvent;
    if (activity.activityType !== GENERATED_IMAGE_ACTIVITY || !z.uuid().safeParse(activity.messageId).success) continue;
    const content = generatedImageContent.safeParse(activity.content);
    if (content.success && content.data.status === "ready") refs.set(content.data.id, activity.messageId);
  }
}
