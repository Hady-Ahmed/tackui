import { z } from "zod";

export const GENERATED_IMAGE_WIRE_EVENT = "tackui.generated_image_bytes";
export const GENERATED_IMAGE_ACTIVITY = "tackui.generated_image";

export const generatedImageContent = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), id: z.uuid(), name: z.string().max(160) }),
  z.object({ status: z.literal("unavailable"), message: z.string() }),
]);
