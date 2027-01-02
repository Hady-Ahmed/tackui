import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { gunzipSync } from "node:zlib";
import { handleProviderMatrix } from "./provider-matrix.mjs";
import {
  CLAUDE_MODEL_ID, DRAFT_TITLE, ETSY_ACCESS_TOKEN, HANDOFF_NOTE, LISTING_ID, MODEL_ID,
  MODEL_KEY, PRIVATE_PROVIDER_ERROR, PROVIDER_PORT, REJECTED_MODEL_KEY, RESULT, REVIEW_NOTE, SHOP_ID,
} from "./scenario.mjs";

function json(response, code, value) {
  response.writeHead(code, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function readBytes(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function readBody(request) {
  return (await readBytes(request)).toString("utf8");
}

function startCompletion(response, model = MODEL_ID) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  return (delta, finishReason = null) => {
    response.write(`data: ${JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
  };
}

function toolCall(response, id, name, args, model) {
  const send = startCompletion(response, model);
  send({
    role: "assistant",
    tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  });
  send({}, "tool_calls");
  response.end("data: [DONE]\n\n");
}

function claudeCompletion(response, block, deltas, stopReason, model = CLAUDE_MODEL_ID) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  const send = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message: {
    id: "msg_e2e", type: "message", role: "assistant", model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
  } });
  send("content_block_start", { index: 0, content_block: block });
  for (const delta of deltas) send("content_block_delta", { index: 0, delta });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 2 } });
  send("message_stop", {});
  response.end();
}

const matrixSenders = {
  claude(response, model, output) {
    if (Array.isArray(output)) {
      return claudeCompletion(response, { type: "text", text: "" },
        output.map((text) => ({ type: "text_delta", text })), "end_turn", model);
    }
    return claudeCompletion(response, { type: "tool_use", id: output.id, name: "mission_report", input: {} },
      [{ type: "input_json_delta", partial_json: JSON.stringify(output.args) }], "tool_use", model);
  },
  chat(response, model, output) {
    if (!Array.isArray(output)) return toolCall(response, output.id, "mission_report", output.args, model);
    const send = startCompletion(response, model);
    for (const content of output) send({ role: "assistant", content });
    send({}, "stop");
    response.end("data: [DONE]\n\n");
  },
};

function citationReply(request, response, body) {
  const latest = body.messages?.findLast((message) => message.role === "user" &&
    (typeof message.content === "string" || Array.isArray(message.content) && message.content.some((part) => part.type === "text")));
  const prompt = typeof latest?.content === "string" ? latest.content : latest?.content.find((part) => part.type === "text")?.text;
  if (!prompt?.startsWith("Citation fixture:")) return false;

  const last = body.messages.at(-1);
  const claude = request.url.startsWith("/v1/messages");
  const free = request.url.startsWith("/openrouter/");
  const credential = request.headers["x-api-key"] ?? request.headers.authorization?.replace(/^Bearer /, "");
  if (credential !== (free ? "e2e-openrouter-free-key" : MODEL_KEY)) throw new Error("Invalid citation fixture credential");
  const offered = (body.tools ?? []).map((tool) => tool.name ?? tool.function?.name);
  const knowledge = prompt.includes("knowledge");
  const tool = knowledge ? "search_knowledge_base" : "search_direct_chat_web";
  const toolResult = claude ? last?.content?.find((part) => part.type === "tool_result")?.content
    : last?.role === "tool" ? last.content : undefined;
  if (prompt.includes("reject") && offered.includes(tool)) {
    json(response, 400, { error: { message: "This model does not support tool calling", type: "invalid_request_error" } });
    return true;
  }
  if (!toolResult && offered.includes(tool) && !prompt.includes("ordinary")) {
    const args = { query: knowledge ? "shipping cutoff" : prompt.includes("failure") ? "fixture failure" : "fixture release" };
    const toolCallId = `cite_${randomUUID()}`;
    if (claude) {
      claudeCompletion(response, { type: "tool_use", id: toolCallId, name: tool, input: {} }, [
        { type: "input_json_delta", partial_json: JSON.stringify(args) },
      ], "tool_use", body.model);
    } else {
      toolCall(response, toolCallId, tool, args, body.model);
    }
    return true;
  }

  const id = JSON.stringify(toolResult ?? "").match(/[a-f0-9]{16}/)?.[0];
  const answer = toolResult
    ? id
      ? `${knowledge ? "The shipping cutoff is 2 p.m." : "The release has a new feature."} [Source](#tackui-source-${id}) [Invented source](#tackui-source-0000000000000000)`
      : "The search did not provide sources."
    : offered.includes(tool) ? "An ordinary reply." : "A reply without web search.";
  if (claude) {
    claudeCompletion(response, { type: "text", text: "" }, [{ type: "text_delta", text: answer }], "end_turn", body.model);
  } else {
    const send = startCompletion(response, body.model);
    send({ role: "assistant", content: answer });
    send({}, "stop");
    response.end("data: [DONE]\n\n");
  }
  return true;
}

const REPORT_CALL_ID = "call_e2e_report";

/** Test doubles at the provider HTTP boundary. The worker and dispatcher
 * must drive the actual model SDK, permission, tool and callback paths. */
export async function startProviderFixture() {
  const state = { modelRequests: [], writes: [], unexpected: [] };
  const connectorCalls = [];
  const providerMatrix = [];
  const sentryEvents = [];
  let connectorTool = true;
  const server = createServer(async (request, response) => {
    try {
      const sentryProject = /^\/api\/([789])\/envelope\/$/.exec(request.url?.split("?")[0])?.[1];
      if (request.method === "POST" && sentryProject) {
        const bytes = await readBytes(request);
        const payload = (request.headers["content-encoding"] === "gzip" ? gunzipSync(bytes) : bytes).toString("utf8");
        const lines = payload.split("\n");
        for (let index = 1; index < lines.length - 1; index += 2) {
          if (JSON.parse(lines[index]).type === "event") sentryEvents.push({ ...JSON.parse(lines[index + 1]), fixtureProject: sentryProject });
        }
        return json(response, 200, {});
      }
      if (request.method === "GET" && request.url === "/sentry-events") {
        return json(response, 200, sentryEvents);
      }
      if (request.url === "/connector-state") {
        if (request.method === "PUT") connectorTool = (await readBody(request)) === "available";
        return json(response, 200, { calls: connectorCalls, available: connectorTool });
      }
      if (request.url === "/mcp") {
        if (request.method === "DELETE") return response.writeHead(204).end();
        if (request.method !== "POST") return response.writeHead(405).end();
        if (request.headers.authorization !== "Bearer fixture-connector-token") return response.writeHead(401).end();
        const rpc = JSON.parse(await readBody(request));
        const reply = (result) => json(response, 200, { jsonrpc: "2.0", id: rpc.id, result });
        if (rpc.method === "initialize") return reply({
          protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "Mission fixture", version: "1" },
        });
        if (rpc.method === "notifications/initialized") return response.writeHead(202).end();
        if (rpc.method === "ping") return reply({});
        const names = connectorTool ? ["write_order", "read_order"] : ["read_order", "new_tool"];
        if (rpc.method === "tools/list") return reply({ tools: names.map((name) => ({
          name, description: name, inputSchema: { type: "object", properties: {} },
        })) });
        if (rpc.method === "tools/call" && names.includes(rpc.params.name)) {
          connectorCalls.push(rpc.params.name);
          return reply({ content: [{ type: "text", text: "Local connector call completed." }] });
        }
        return json(response, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown tool or method" } });
      }
      if (request.method === "POST" && request.url === "/duckduckgo") {
        const query = new URLSearchParams(await readBody(request)).get("q");
        await new Promise((resolve) => setTimeout(resolve, 650));
        if (query === "fixture failure") return response.writeHead(503).end();
        response.writeHead(200, { "Content-Type": "text/html" });
        return response.end('<div class="body"><h2>Release Notes</h2><a href="https://docs.example.com/releases">This release adds a new feature.</a></div>');
      }
      if (request.method === "POST" && request.url === "/v1/embeddings") {
        if (request.headers.authorization !== `Bearer ${MODEL_KEY}`) return json(response, 401, {});
        const { input, model } = JSON.parse(await readBody(request));
        if (model !== "text-embedding-3-small") throw new Error("Expected the fixture embedding model");
        const count = Array.isArray(input) && typeof input[0] === "string" ? input.length : 1;
        const embedding = Array.from({ length: 1536 }, (_, index) => index === 0 ? 1 : 0);
        return json(response, 200, {
          object: "list", model, usage: { prompt_tokens: 1, total_tokens: 1 },
          data: Array.from({ length: count }, (_, index) => ({ object: "embedding", index, embedding })),
        });
      }
      if (request.method === "GET" && request.url === "/provider-matrix") {
        return json(response, 200, providerMatrix);
      }
      if (request.method === "GET" && request.url === "/scenario") {
        return json(response, 200, state);
      }

      if (request.method === "PATCH" && request.url === `/shops/${SHOP_ID}/listings/${LISTING_ID}`) {
        if (request.headers.authorization !== `Bearer ${ETSY_ACCESS_TOKEN}`) throw new Error("Missing seeded Etsy credential");
        const fields = new URLSearchParams(await readBody(request));
        // Simulate a committed write whose caller never receives the result.
        state.writes.push({ listingId: LISTING_ID, title: fields.get("title") });
        return json(response, 502, { error: "E2E write response lost" });
      }

      const modelPost = request.method === "POST" &&
        /^\/(v1\/|azure\/|foundry\/|openrouter\/|gemini\/|groq\/|deepseek\/)/.test(request.url);
      const modelBody = modelPost ? await readBody(request) : "";
      if (modelBody && citationReply(request, response, JSON.parse(modelBody))) return;
      if (modelPost && handleProviderMatrix({
        request, response, raw: modelBody, senders: matrixSenders, history: providerMatrix, json,
      })) return;

      if (request.method === "POST" && request.url?.split("?")[0] === "/v1/messages") {
        const body = JSON.parse(modelBody);
        const key = request.headers.authorization?.replace(/^Bearer /, "") ?? request.headers["x-api-key"];
        if (key === REJECTED_MODEL_KEY) {
          return json(response, 401, { type: "error", error: {
            type: "authentication_error", message: `${PRIVATE_PROVIDER_ERROR}: ${REJECTED_MODEL_KEY}`,
          } });
        }
        if (key !== MODEL_KEY || body.model !== CLAUDE_MODEL_ID || !body.stream) {
          throw new Error("Expected the seeded key and streamed Claude model");
        }
        const last = body.messages.at(-1);
        const hasToolResult = Array.isArray(last?.content) && last.content.some((part) => part.type === "tool_result");
        if (body.tools?.some((tool) => tool.name === "mission_report") && !hasToolResult) {
          return claudeCompletion(response, { type: "tool_use", id: REPORT_CALL_ID, name: "mission_report", input: {} }, [{
            type: "input_json_delta",
            partial_json: JSON.stringify({ status: "done", summary: "Mission fixture finished successfully.", plan: [], state: {} }),
          }], "tool_use");
        }
        return claudeCompletion(response, { type: "text", text: "" },
          [{ type: "text_delta", text: "The replacement key worked." }], "end_turn");
      }
      if (request.method === "POST" && request.url === "/v1/chat/completions") {
        if (request.headers.authorization === `Bearer ${REJECTED_MODEL_KEY}`) {
          return json(response, 401, { error: {
            type: "invalid_request_error", code: "invalid_api_key",
            message: `${PRIVATE_PROVIDER_ERROR}: ${REJECTED_MODEL_KEY}`,
          } });
        }
        if (request.headers.authorization !== `Bearer ${MODEL_KEY}`) throw new Error("Missing seeded model credential");
        const body = JSON.parse(modelBody);
        if (body.model !== MODEL_ID || !body.stream) throw new Error("Expected the streamed E2E model");
        const userMessage = body.messages.findLast((message) => message.role === "user");
        const prompt = typeof userMessage?.content === "string"
          ? userMessage.content
          : userMessage?.content?.map((part) => part.text ?? "").join("") ?? "";

        const lastMessage = body.messages.at(-1);
        const offered = body.tools?.map((tool) => tool.function?.name) ?? [];
        if (prompt === "Fixture Chat unexpected failure.") {
          return json(response, 500, { error: { message: PRIVATE_PROVIDER_ERROR } });
        }
        if (prompt === "Fixture Chat rejected key.") {
          const send = startCompletion(response);
          send({ role: "assistant", content: "The replacement key worked." });
          send({}, "stop");
          return response.end("data: [DONE]\n\n");
        }
        if (/Fixture (model-only|connector approval)/.test(prompt)) {
          const report = () => toolCall(response, REPORT_CALL_ID, "mission_report", {
            status: "done", summary: "Mission fixture finished successfully.", plan: [], state: {},
          });
          if (lastMessage?.tool_call_id === REPORT_CALL_ID) {
            const send = startCompletion(response);
            send({ role: "assistant", content: "Mission fixture finished successfully." });
            send({}, "stop");
            return response.end("data: [DONE]\n\n");
          }
          if (prompt.includes("Fixture model-only")) {
            if (offered.some((name) => name.includes("__"))) throw new Error("Model-only run exposed an external tool");
            return report();
          }
          if (offered.some((name) => name.startsWith("read_order__") || name.startsWith("new_tool__"))) {
            throw new Error("Unselected connector function was offered");
          }
          if (lastMessage?.role === "tool") return report();
          const write = offered.find((name) => name.startsWith("write_order__"));
          return write ? toolCall(response, "call_connector_write", write, {}) : report();
        }
        if (prompt.includes(HANDOFF_NOTE) && prompt.includes("Owner handoff")) {
          if (lastMessage?.role === "tool") {
            if (lastMessage.tool_call_id !== REPORT_CALL_ID) {
              throw new Error("Expected the handoff report tool response");
            }
            state.modelRequests.push("report-acknowledged");
            const send = startCompletion(response);
            send({ role: "assistant", content: RESULT });
            send({}, "stop");
            return response.end("data: [DONE]\n\n");
          }
          state.modelRequests.push("handoff");
          return toolCall(response, REPORT_CALL_ID, "mission_report", {
            status: "done", summary: RESULT, result: RESULT, plan: [], state: {},
          });
        }
        if (prompt.includes(REVIEW_NOTE) && prompt.includes("Owner recovery review")) {
          state.modelRequests.push("recovery");
          // Keep the run in flight for the UI's Take over action. The real
          // dispatcher cancels this request when the worker stops the run.
          const send = startCompletion(response);
          send({ role: "assistant", content: "Verifying the reviewed draft…" });
          return;
        }
        if (lastMessage?.role !== "tool" && prompt.includes('"type":"listing.review_requested"')) {
          state.modelRequests.push("event");
          const update = offered.find((name) => name.startsWith("update_listing__"));
          if (!update) throw new Error("Mission did not expose its selected Etsy function");
          return toolCall(response, "call_e2e_update", update, {
            listing_id: LISTING_ID, title: DRAFT_TITLE,
          });
        }
        throw new Error("Unexpected model input for the Mission journey");
      }

      throw new Error(`Unexpected fixture request ${request.method} ${request.url}`);
    } catch (err) {
      state.unexpected.push(err instanceof Error ? err.message : String(err));
      json(response, 400, { error: "Unexpected Mission fixture request" });
    }
  });
  server.listen(PROVIDER_PORT, "127.0.0.1");
  await once(server, "listening");
  return server;
}
