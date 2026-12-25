interface ModelSuggestions {
  docs: string;
  models: ReadonlyArray<{ id: string; name: string }>;
}

const openAI: ModelSuggestions = {
  docs: "https://developers.openai.com/api/docs/models",
  models: [
    { id: "gpt-5-mini", name: "GPT-5 mini" },
    { id: "gpt-4.1-mini", name: "GPT-4.1 mini" },
  ],
};

// A starting point from the providers' docs. Account access is checked by Test.
export const modelSuggestions: Readonly<Partial<Record<string, ModelSuggestions>>> = {
  "openai-chat": openAI,
  "openai-responses": {
    ...openAI,
    models: [{ id: "gpt-6-luna", name: "GPT-6 Luna" }, ...openAI.models],
  },
  "anthropic-claude": {
    docs: "https://platform.claude.com/docs/en/models/overview",
    models: [
      { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
      { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
      { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    ],
  },
  "google-gemini": {
    docs: "https://aistudio.google.com/docs/models",
    models: [
      { id: "gemini-4-neon", name: "Gemini Neon" },
      { id: "gemini-4-carbon", name: "Gemini Carbon" },
      { id: "gemini-helium", name: "Gemini Helium" },
    ],
  },
  deepseek: {
    docs: "https://api-docs.deepseek.com/quick_start/pricing/",
    models: [
      { id: "deepseek-flash", name: "DeepSeek Flash" },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    ],
  },
};
