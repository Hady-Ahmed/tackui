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
  const server = createServer(async (request, response) => {
    try {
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
          return toolCall(response, "call_e2e_update", "update_listing", {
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
