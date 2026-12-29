export const FREE_ROUTER_MODEL = { id: "openrouter/free", provider: "openrouter-free" } as const;
export const FREE_ROUTER_DEP_KEY = "direct_chat_openrouter_api_key";
export const FREE_ROUTER_LABEL = "Free via OpenRouter";
export const FREE_ROUTER_NOTE = "OpenRouter picks a free model for each reply. Rate limits apply.";
export const FREE_ROUTER_LIMIT_REACHED = "FREE_ROUTER_LIMIT_REACHED";
export const FREE_ROUTER_LIMIT_MESSAGE = "The free model rate limit was reached. Try again later or choose a model with your own API key.";

export function isFreeRouterModel(model: { id: string; provider: string } | null | undefined): boolean {
  return model?.id === FREE_ROUTER_MODEL.id && model.provider === FREE_ROUTER_MODEL.provider;
}
