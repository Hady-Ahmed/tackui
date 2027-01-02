import { NextResponse } from "next/server";
import { z } from "zod";
import type { RequestUser } from "@/lib/auth/request-context";
import { DIRECT_CHAT_ENABLED, DIRECT_CHAT_OPENROUTER_API_KEY } from "@/lib/config/agentos";
import { FREE_ROUTER_DEP_KEY } from "./free-router";
import { getCredentialDecrypted } from "@/lib/credentials/credential-store";
import { fieldForDepKey, providerForDepKey } from "@/lib/credentials/dep-keys";
import { modelSupportsImageInput } from "@/lib/attachments/model-vision";
import { AgentosError, fetchAgentosModels } from "./builder";
import {
  DIRECT_CHAT_FREE_MODEL, DIRECT_CHAT_FREE_UNAVAILABLE, DIRECT_CHAT_KEY_REQUIRED, DIRECT_CHAT_MODEL_CONTEXT, DIRECT_CHAT_WEB_SEARCH_CONTEXT,
} from "./direct-chat";
import type { BuilderRunResolution } from "./run-gate";

const modelSelection = z.object({
  id: z.string().min(1).max(300),
  provider: z.string().min(1).max(100),
});
const runContext = z.object({
  context: z.array(z.object({ description: z.string(), value: z.string() })),
  messages: z.array(z.object({ role: z.string(), content: z.unknown().optional() })).optional(),
});

export async function checkDirectChatRun(
  user: RequestUser,
  request: Request,
): Promise<BuilderRunResolution> {
  const result: BuilderRunResolution = {
    response: null, contextItems: [], platformKeyRun: false, reservedDepKeys: [], blockers: [],
  };
  const fail = (status: number, error: string, code?: string): BuilderRunResolution => ({
    ...result, response: NextResponse.json({ error, ...(code && { code }) }, { status }),
  });
  if (!DIRECT_CHAT_ENABLED) return fail(503, "Direct chat is unavailable on this deployment.");

  const body = runContext.safeParse(await request.clone().json().catch(() => null));
  const selections = body.success
    ? body.data.context.filter(({ description }) => description === DIRECT_CHAT_MODEL_CONTEXT)
    : [];
  let model: z.infer<typeof modelSelection>;
  try {
    if (selections.length !== 1) return fail(400, "Choose a model to continue.");
    model = modelSelection.parse(JSON.parse(selections[0].value));
  } catch {
    return fail(400, "Choose a model to continue.");
  }
  const searchSettings = body.success
    ? body.data.context.filter(({ description }) => description === DIRECT_CHAT_WEB_SEARCH_CONTEXT)
    : [];
  if (searchSettings.length > 1 || searchSettings.some(({ value }) => value !== "true" && value !== "false")) {
    return fail(400, "Invalid automatic web search setting.");
  }
  const webSearch = { description: DIRECT_CHAT_WEB_SEARCH_CONTEXT, value: searchSettings[0]?.value ?? "true", secret: false };
  const latest = body.success ? body.data.messages?.findLast(({ role }) => role === "user") : undefined;
  if (Array.isArray(latest?.content) && latest.content.some((part: unknown) =>
    !!part && typeof part === "object" && "type" in part && part.type === "image") && !modelSupportsImageInput(model)) {
    return fail(422, "Choose a model that accepts images or remove the image to continue.");
  }
  if (model.provider === DIRECT_CHAT_FREE_MODEL.provider) {
    if (model.id !== DIRECT_CHAT_FREE_MODEL.id) {
      return fail(404, "That model is unavailable. Choose another model.");
    }
    if (!DIRECT_CHAT_OPENROUTER_API_KEY) {
      return fail(503, "Free chat is unavailable. Choose another model or add an API key.", DIRECT_CHAT_FREE_UNAVAILABLE);
    }
    return {
      ...result,
      freeRouterRun: true,
      contextItems: [
        webSearch,
        { description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify(DIRECT_CHAT_FREE_MODEL), secret: false },
        { description: FREE_ROUTER_DEP_KEY, value: DIRECT_CHAT_OPENROUTER_API_KEY },
      ],
      reservedDepKeys: [DIRECT_CHAT_WEB_SEARCH_CONTEXT, DIRECT_CHAT_MODEL_CONTEXT, FREE_ROUTER_DEP_KEY],
    };
  }
  const models = await fetchAgentosModels().catch((error: unknown) => {
    if (error instanceof AgentosError) return null;
    throw error;
  });
  if (!models) return fail(503, "Couldn’t load models. Try again shortly.");
  const selected = models.find(({ id, provider }) => id === model.id && provider === model.provider);
  const depKey = selected?.dep_key;
  if (!selected?.requires_key || !depKey) return fail(404, "That model is unavailable. Choose another model.");
  const provider = providerForDepKey(depKey);
  const credentials = await getCredentialDecrypted(user.id, provider);
  const key = credentials?.[fieldForDepKey(provider, depKey)];
  if (!key?.trim()) return fail(402, "Add an API key for this model to send your message.", DIRECT_CHAT_KEY_REQUIRED);
  return {
    ...result,
    contextItems: [
      webSearch,
      { description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify(model), secret: false },
      { description: depKey, value: key },
    ],
    reservedDepKeys: [DIRECT_CHAT_WEB_SEARCH_CONTEXT, DIRECT_CHAT_MODEL_CONTEXT, depKey],
  };
}
