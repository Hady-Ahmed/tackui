import { z } from "zod";

export const CITATION_ACTIVITY = "tackui.citations";
export const CITATION_LINK_PREFIX = "#tackui-source-";

const fields = {
  id: z.string().regex(/^[a-f0-9]{16}$/),
  title: z.string().trim().min(1).max(300),
  excerpt: z.string().trim().min(1).max(600),
};

const originalUrl = z.string().max(2048).refine((value) => {
  if (/[\\\s]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
  } catch {
    return false;
  }
});

const citation = z.discriminatedUnion("kind", [
  z.object({ ...fields, kind: z.literal("web"), url: originalUrl }),
  z.object({
    ...fields,
    kind: z.literal("knowledge"),
    corpus: z.string().min(1).max(300),
    page: z.number().int().min(1).max(100_000).optional(),
    section: z.string().trim().min(1).max(160).optional(),
  }),
]);

const replyCitations = z.object({
  replyId: z.string().min(1).max(300),
  sources: z.array(citation).min(1).max(20),
}).refine(({ sources }) => new Set(sources.map(({ id }) => id)).size === sources.length);

export type Citation = z.infer<typeof citation>;

export function parseReplyCitations(content: unknown) {
  const parsed = replyCitations.safeParse(content);
  return parsed.success ? parsed.data : null;
}
