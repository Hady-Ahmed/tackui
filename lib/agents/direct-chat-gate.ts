import { NextResponse } from "next/server";
import { z } from "zod";
import type { RequestUser } from "@/lib/auth/request-context";
import { DIRECT_CHAT_ENABLED } from "@/lib/config/agentos";
import { getCredentialDecrypted } from "@/lib/credentials/credential-store";
import { fieldForDepKey, providerForDepKey } from "@/lib/credentials/dep-keys";
import { AgentosError, fetchAgentosModels } from "./builder";
import { DIRECT_CHAT_KEY_REQUIRED, DIRECT_CHAT_MODEL_CONTEXT } from "./direct-chat";
import type { BuilderRunResolution } from "./run-gate";

const modelSelection = z.object({
  id: z.string().min(1).max(300),
  provider: z.string().min(1).max(100),
});
const runContext = z.object({
  context: z.array(z.object({ description: z.string(), value: z.string() })),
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
      { description: DIRECT_CHAT_MODEL_CONTEXT, value: JSON.stringify(model), secret: false },
      { description: depKey, value: key },
    ],
    reservedDepKeys: [DIRECT_CHAT_MODEL_CONTEXT, depKey],
  };
}
