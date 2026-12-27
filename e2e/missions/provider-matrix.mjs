import {
  MODEL_KEY, PRIVATE_PROVIDER_ERROR, REJECTED_MODEL_KEY,
} from "./scenario.mjs";

const AZURE_OPENAI_KEY = "fixture-azure-openai-resource-key";
const AZURE_FOUNDRY_CLAUDE_KEY = "fixture-azure-foundry-claude-resource-key";

export const PROVIDERS = [
  { slug: "anthropic-claude", keyProvider: "anthropic", label: "Anthropic", id: "claude-sonnet-matrix", protocol: "claude" },
  { slug: "openai-responses", keyProvider: "openai", label: "OpenAI", id: "gpt-e2e-responses", protocol: "responses" },
  { slug: "google-gemini", keyProvider: "google", label: "Google", id: "gemini-e2e", protocol: "gemini" },
  {
    slug: "azure-openai-responses", keyProvider: "azure_openai", label: "Azure OpenAI",
    id: "azure-e2e-responses", protocol: "responses", acceptedKey: AZURE_OPENAI_KEY, rejectedKey: AZURE_FOUNDRY_CLAUDE_KEY,
  },
  {
    slug: "azure-claude", keyProvider: "azure_foundry_claude", label: "Claude on Microsoft Foundry",
    id: "claude-foundry-e2e", protocol: "claude", acceptedKey: AZURE_FOUNDRY_CLAUDE_KEY, rejectedKey: AZURE_OPENAI_KEY,
  },
  { slug: "openrouter-responses", keyProvider: "openrouter", label: "Openrouter", id: "openrouter/e2e-responses", protocol: "responses" },
  { slug: "groq", keyProvider: "groq", label: "Groq", id: "groq-e2e-model", protocol: "chat" },
  { slug: "deepseek", keyProvider: "deepseek", label: "Deepseek", id: "deepseek-e2e-model", protocol: "chat" },
].map((provider) => ({ acceptedKey: MODEL_KEY, rejectedKey: REJECTED_MODEL_KEY, ...provider }));

export const CHAT_PROMPT = "Fixture provider matrix private chat prompt.";
export const FAILED_PROMPT = "Fixture provider matrix private failure prompt.";
export const TEXT_PARTS = ["The replacement key ", "worked."];
export const REPORT_SUMMARY = "The provider matrix report tool completed.";
const REPORT = { status: "done", summary: REPORT_SUMMARY, plan: [], state: {} };
const CALL_ID = "call_matrix_report";

const paths = {
  "/v1/messages": "anthropic-claude",
  "/v1/responses": "openai-responses",
  "/foundry/v1/messages": "azure-claude",
  "/azure/openai/responses": "azure-openai-responses",
  "/openrouter/api/v1/responses": "openrouter-responses",
  "/groq/openai/v1/chat/completions": "groq",
  "/deepseek/chat/completions": "deepseek",
};

function stream(response) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  return (data, event) => {
    if (event) response.write(`event: ${event}\n`);
    response.write(`data: ${JSON.stringify(data)}\n\n`);
  };
}

function sendResponses(response, model, result, sequence) {
  const send = stream(response);
  const id = `resp_matrix_${sequence}`;
  const summary = { id, object: "response", model, output: [], usage: null };
  let eventSequence = 0;
  const event = (type, fields) => send({ type, sequence_number: eventSequence++, ...fields }, type);
  event("response.created", { response: { ...summary, status: "in_progress" } });
  if (result === "call") {
    const item = { type: "function_call", name: "mission_report", call_id: CALL_ID, id: "fc_matrix" };
    event("response.output_item.added", { output_index: 0, item: { ...item, arguments: "", status: "in_progress" } });
    event("response.function_call_arguments.delta", { output_index: 0, item_id: item.id, delta: JSON.stringify(REPORT) });
    event("response.output_item.done", { output_index: 0, item: { ...item, arguments: JSON.stringify(REPORT), status: "completed" } });
  } else {
    for (const delta of TEXT_PARTS) {
      event("response.output_text.delta", { output_index: 0, content_index: 0, item_id: "msg_matrix", delta, logprobs: [] });
    }
  }
  event("response.completed", { response: { ...summary, status: "completed" } });
  response.end();
}

function sendGemini(response, result) {
  const send = stream(response);
  const candidate = (part, finishReason) => send({
    candidates: [{ index: 0, content: { role: "model", parts: [part] }, finishReason }],
  });
  if (result === "call") {
    candidate({ functionCall: { id: CALL_ID, name: "mission_report", args: REPORT } }, "STOP");
  } else {
    TEXT_PARTS.forEach((text, index) => candidate({ text }, index === TEXT_PARTS.length - 1 ? "STOP" : undefined));
  }
  response.end();
}

function classify(body, protocol) {
  if (protocol === "responses") {
    return {
      offered: body.tools?.some((tool) => tool.name === "mission_report"),
      callback: body.input?.at(-1)?.type === "function_call_output" && body.input.at(-1).call_id === CALL_ID,
    };
  }
  if (protocol === "gemini") {
    return {
      offered: body.tools?.some((tool) => tool.functionDeclarations?.some(({ name }) => name === "mission_report")),
      callback: body.contents.at(-1)?.parts?.some((part) => part.functionResponse?.name === "mission_report"),
    };
  }
  const last = body.messages.at(-1);
  if (protocol === "claude") {
    return {
      offered: body.tools?.some((tool) => tool.name === "mission_report"),
      callback: Array.isArray(last?.content) && last.content.some((part) => part.tool_use_id === CALL_ID),
    };
  }
  return {
    offered: body.tools?.some((tool) => tool.function?.name === "mission_report"),
    callback: last?.role === "tool" && last.tool_call_id === CALL_ID,
  };
}

export function handleProviderMatrix({ request, response, raw, senders, history, json }) {
  const path = new URL(request.url, "http://localhost").pathname;
  const geminiId = /^\/gemini\/v1\/models\/([^:]+):streamGenerateContent$/.exec(path)?.[1];
  const slug = geminiId ? "google-gemini" : paths[path];
  const body = JSON.parse(raw);
  const provider = PROVIDERS.find((entry) => entry.slug === slug && entry.id === (geminiId ?? body.model));
  if (!provider) return false;
  if (provider.protocol !== "gemini" && body.stream !== true) throw new Error(`Expected streaming for ${slug}`);
  const key = request.headers["x-goog-api-key"] ?? request.headers["api-key"] ??
    request.headers["x-api-key"] ?? request.headers.authorization?.replace(/^Bearer /, "");
  const message = `${PRIVATE_PROVIDER_ERROR}: ${key}`;
  if (key === provider.rejectedKey) {
    history.push({ slug, outcome: "rejected" });
    if (provider.protocol === "gemini") {
      json(response, 400, { error: { code: 400, status: "INVALID_ARGUMENT", message, details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "API_KEY_INVALID" },
      ] } });
    } else if (provider.protocol === "claude") {
      json(response, 401, { type: "error", error: { type: "authentication_error", message } });
    } else {
      json(response, 401, { error: { type: "invalid_request_error", code: "invalid_api_key", message } });
    }
    return true;
  }
  if (key !== provider.acceptedKey) throw new Error(`Wrong saved fixture key for ${slug}`);
  if (raw.includes(FAILED_PROMPT)) {
    history.push({ slug, outcome: "upstream-failure" });
    if (provider.protocol === "gemini") {
      json(response, 500, { error: { code: 500, status: "INTERNAL", message } });
    } else if (provider.protocol === "claude") {
      json(response, 500, { type: "error", error: { type: "api_error", message } });
    } else {
      json(response, 500, { error: { message } });
    }
    return true;
  }
  const { offered, callback } = classify(body, provider.protocol);
  if (!offered && !callback && !raw.includes(CHAT_PROMPT)) throw new Error(`Unexpected model input for ${slug}`);
  const outcome = callback ? "tool-result" : offered ? "call" : "chat";
  history.push({ slug, outcome });
  if (provider.protocol === "responses") sendResponses(response, provider.id, outcome, history.length);
  else if (provider.protocol === "gemini") sendGemini(response, outcome);
  else senders[provider.protocol](response, provider.id, outcome === "call" ? { id: CALL_ID, args: REPORT } : TEXT_PARTS);
  return true;
}
