export function modelSupportsImageInput(model: { id: string; provider: string } | undefined): boolean {
  if (!model) return false;
  const { id, provider } = model;
  if (provider.startsWith("google-") || provider === "gemini" || provider === "openrouter" && id.startsWith("google/")) {
    return /^(?:google\/)?gemini-(?:[2-9][.-]|nano-banana)/.test(id) && !/(?:embed|tts|robotics)/.test(id);
  }
  if (provider.startsWith("openai-") || provider.startsWith("azure-openai-") || provider === "openrouter" && id.startsWith("openai/")) {
    return /^(?:openai\/)?(?:gpt-4o|gpt-4\.1|gpt-[5-9]|o[34])(?:[.:-]|$)/.test(id) && !/(?:audio|transcribe|tts|realtime)/.test(id);
  }
  if (provider.startsWith("anthropic-") || provider === "openrouter" && id.startsWith("anthropic/")) {
    return /^(?:anthropic\/)?claude-(?:3|4|(?:opus|sonnet|haiku)-[4-9])(?:[.:-]|$)/.test(id);
  }
  return false;
}
