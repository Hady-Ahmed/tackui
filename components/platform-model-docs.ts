const openAI = { url: "https://developers.openai.com/api/docs/models" };
const openRouter = { url: "https://openrouter.ai/models" };
const azure = {
  url: "https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/deploy-foundry-models",
  label: "Deployment guide",
};

export const platformModelDocs: Readonly<Partial<Record<string, { url: string; label?: string }>>> = {
  "openai-chat": openAI,
  "openai-responses": openAI,
  "anthropic-claude": { url: "https://platform.claude.com/docs/en/models/overview" },
  "google-gemini": { url: "https://aistudio.google.com/docs/models" },
  "google-gemini-interactions": { url: "https://aistudio.google.com/docs/models" },
  deepseek: { url: "https://api-docs.deepseek.com/quick_start/pricing/" },
  openrouter: openRouter,
  "openrouter-responses": openRouter,
  "azure-openai-chat": azure,
  "azure-openai-responses": azure,
  "azure-ai-foundry": azure,
  "azure-claude": azure,
  groq: { url: "https://console.groq.com/docs/models" },
  mistral: { url: "https://docs.mistral.ai/models" },
};
