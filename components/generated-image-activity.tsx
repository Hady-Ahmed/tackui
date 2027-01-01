"use client";

import { GENERATED_IMAGE_ACTIVITY, generatedImageContent } from "@/lib/attachments/generated-image-contract";
import { ATTACHMENT_PATH } from "@/lib/attachments/policy";
import { ImagePreview } from "./image-preview";
import type { z } from "zod";

function GeneratedImage({ content }: { content: z.infer<typeof generatedImageContent> }) {
  if (content.status === "unavailable") {
    return <p role="status" className="py-2 text-sm text-zinc-600 dark:text-zinc-300">{content.message}</p>;
  }
  return (
    <figure className="my-2 w-full max-w-sm overflow-hidden rounded-2xl border border-zinc-200 dark:border-zinc-800">
      <ImagePreview url={ATTACHMENT_PATH + content.id} name={content.name} wide square />
    </figure>
  );
}

export const generatedImageRenderer = {
  activityType: GENERATED_IMAGE_ACTIVITY,
  content: generatedImageContent,
  render: GeneratedImage,
};
