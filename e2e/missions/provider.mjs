import { createServer } from "node:http";
import { once } from "node:events";
import {
  DRAFT_TITLE, ETSY_ACCESS_TOKEN, HANDOFF_NOTE, LISTING_ID, MODEL_ID,
  MODEL_KEY, PROVIDER_PORT, RESULT, REVIEW_NOTE, SHOP_ID,
} from "./scenario.mjs";

function json(response, code, value) {
  response.writeHead(code, { "Content-Type": "application/json" });
  response.end(JSON.stringify(value));
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function startCompletion(response) {
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  return (delta, finishReason = null) => {
    response.write(`data: ${JSON.stringify({
      id: "chatcmpl-e2e",
      object: "chat.completion.chunk",
      created: 1,
      model: MODEL_ID,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`);
  };
}

function toolCall(response, id, name, args) {
  const send = startCompletion(response);
  send({
    role: "assistant",
    tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
  });
  send({}, "tool_calls");
  response.end("data: [DONE]\n\n");
}

const REPORT_CALL_ID = "call_e2e_report";

/** Test doubles at the provider HTTP boundary. The worker and dispatcher
 * must drive the actual model SDK, permission, tool and callback paths. */
export async function startProviderFixture() {
  const state = { modelRequests: [], writes: [], unexpected: [] };
  const connectorCalls = [];
  let connectorTool = true;
  const server = createServer(async (request, response) => {
    try {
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

      if (request.method === "POST" && request.url === "/v1/chat/completions") {
        if (request.headers.authorization !== `Bearer ${MODEL_KEY}`) throw new Error("Missing seeded model credential");
        const body = JSON.parse(await readBody(request));
        if (body.model !== MODEL_ID || !body.stream) throw new Error("Expected the streamed E2E model");
        const userMessage = body.messages.findLast((message) => message.role === "user");
        const prompt = typeof userMessage?.content === "string"
          ? userMessage.content
          : userMessage?.content?.map((part) => part.text ?? "").join("") ?? "";

        const lastMessage = body.messages.at(-1);
        const offered = body.tools?.map((tool) => tool.function?.name) ?? [];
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
