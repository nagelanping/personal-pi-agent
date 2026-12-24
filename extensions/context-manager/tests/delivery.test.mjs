import assert from "node:assert/strict";
import test from "node:test";
import { hostModuleURL } from "./pi-test-host.mjs";
import { registerDelivery } from "../delivery.ts";
const { buildSessionProjection } = await import(
  hostModuleURL("core/session-manager.js")
);

function host(finalHandler = true) {
  const hooks = new Map();
  const delivered = registerDelivery(
    { on: (name, fn) => hooks.set(name, fn) },
    finalHandler,
  );
  const model = {
    id: "gpt-5",
    provider: "openai",
    api: "openai-responses",
    input: ["text", "image"],
  };
  const assistant = {
    role: "assistant",
    api: model.api,
    model: model.id,
    provider: model.provider,
    content: [],
    stopReason: "stop",
  };
  const branch = [];
  function add(message) {
    const id = `e${branch.length}`;
    branch.push({
      id,
      type: "message",
      message,
      parentId: branch.at(-1)?.id ?? null,
    });
    return id;
  }
  const call = {
    type: "toolCall",
    id: "call_a|fc_a",
    name: "recall_context",
    arguments: {},
  };
  add({ ...assistant, stopReason: "toolUse", content: [call] });
  const id = add({
    role: "toolResult",
    toolName: call.name,
    toolCallId: call.id,
    isError: false,
    details: { retention: "once" },
    content: [
      { type: "text", text: "caption" },
      { type: "image", mimeType: "image/png", data: "AQID" },
    ],
  });
  const ctx = {
    model,
    sessionManager: {
      getSessionId: () => "s",
      getBranch: () => branch,
      buildSessionProjection: () => buildSessionProjection(branch),
    },
  };
  const payload = {
    model: model.id,
    stream: true,
    input: [
      {
        type: "function_call",
        name: call.name,
        call_id: "call_a",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        call_id: "call_a",
        output: [
          { type: "input_text", text: "caption" },
          {
            type: "input_image",
            detail: "auto",
            image_url: "data:image/png;base64,AQID",
          },
        ],
      },
    ],
  };
  const emit = (name, event = {}) => hooks.get(name)?.(event, ctx);
  const start = () => emit("turn_start", { turnIndex: 0 });
  const prepare = () => emit("before_provider_request", { payload }) ?? payload;
  const send = () =>
    assert.equal(JSON.stringify(prepare()), JSON.stringify(payload));
  function end(outcome = "completed", message = assistant) {
    const event = {
      outcome,
      message,
      turnIndex: 0,
      messageEntryId: add(message),
      toolResultEntryIds: [],
      entries: [],
    };
    const ids = delivered(event, ctx);
    assert.equal(delivered(event, ctx).size, 0);
    return [...ids];
  }
  return {
    branch,
    id,
    ctx,
    assistant,
    start,
    prepare,
    send,
    end,
    emit,
    payload,
  };
}

test("T6: interrupted image request, ambiguous retry, then one successful response", () => {
  const h = host();
  h.start();
  h.send();
  h.emit("after_provider_response", { status: 200 });
  assert.deepEqual(h.end("aborted"), []);
  h.start();
  h.send();
  h.send();
  assert.deepEqual(h.end(), []);
  h.start();
  h.send();
  assert.deepEqual(h.end(), [h.id]);
});

test("T6: full result, normal request and matching completed response required", () => {
  for (const change of [
    (h) => h.payload.input[1].output.pop(),
    (h) => (h.payload.input[1].output[1].image_url += "x"),
    (h) => (h.payload.input[1].output[0].text = "cap"),
    (h) => h.payload.input.push(h.payload.input[1]),
    (h) => (h.payload.max_output_tokens = 1),
    (h) =>
      (h.payload.instructions = "You are a context summarization assistant"),
    (h) => (h.payload.previous_response_id = "old"),
    (h) => (h.payload.truncation = "auto"),
    (h) => (h.ctx.model.api = "openai-codex-responses"),
    (h) => (h.assistant.stopReason = "length"),
    (h) => (h.assistant.model = "other"),
  ]) {
    const h = host();
    change(h);
    h.start();
    h.send();
    assert.deepEqual(h.end(), [], String(change));
  }
});

test("T6: late edits, abandoned request, switched branch and missing transport", () => {
  for (const change of [
    (p) => {
      p.input.pop();
      JSON.stringify(p);
    },
    (p, h) => {
      JSON.stringify(p);
      h.emit("session_tree");
    },
    (p, h) => h.emit("agent_end"),
  ]) {
    const h = host();
    h.start();
    change(h.prepare(), h);
    assert.deepEqual(h.end(), []);
  }
});

test("T6: Pi 1.11 Responses adapter serializes a complete result (offline fetch)", async () => {
  const { stream } = await import(
    hostModuleURL("../../pi-ai/dist/api/openai-responses.js")
  );
  const h = host();
  const model = {
    ...h.ctx.model,
    baseUrl: "https://example.invalid/v1",
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  h.start();
  let body;
  const message = await stream(
    model,
    { messages: buildSessionProjection(h.branch).messages },
    {
      apiKey: "test",
      maxRetries: 0,
      onPayload: (payload) => h.emit("before_provider_request", { payload }),
      fetch: async (_url, options) => {
        body = JSON.parse(options.body);
        const data = {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            usage: { input_tokens: 100, output_tokens: 1, total_tokens: 101 },
          },
        };
        return new Response(`data: ${JSON.stringify(data)}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    },
  ).result();
  assert.equal(message.stopReason, "stop", message.errorMessage);
  assert.deepEqual(body.input.at(-1), h.payload.input.at(-1));
  assert.deepEqual(h.end("completed", message), [h.id]);
});

test("T6: no credit unless configured last, even when a logger serializes the body", () => {
  const h = host(false);
  h.start();
  h.send();
  assert.deepEqual(h.end(), []);
  const enabled = host();
  enabled.start();
  assert.equal(enabled.prepare(), enabled.payload);
  assert.deepEqual(enabled.end(), [enabled.id]);
});

test("T6: auxiliary request in the same turn does not discard normal delivery, and image key order is ignored", () => {
  const h = host();
  h.start();
  // Warmup/auxiliary request before the main request must be ignored without clearing turn state.
  h.emit("before_provider_request", {
    payload: { model: h.ctx.model.id, stream: true, max_output_tokens: 1, input: [] },
  });
  // Reorder keys on input_image block before sending to verify structural comparison.
  const out = h.payload.input.at(-1).output;
  if (Array.isArray(out)) {
    h.payload.input.at(-1).output = out.map((b) =>
      b.type === "input_image" ? { image_url: b.image_url, type: b.type, detail: b.detail } : b,
    );
  }
  h.prepare();
  // Auxiliary request after the main request must not clear captured request either.
  h.emit("before_provider_request", {
    payload: { model: "other-model", stream: true, input: [] },
  });
  assert.deepEqual(h.end(), [h.id]);

  // A same-model non-normal retry (e.g. truncation: "auto") after a normal request must clear turn state.
  const h2 = host();
  h2.start();
  h2.prepare();
  h2.emit("before_provider_request", {
    payload: { model: h2.ctx.model.id, stream: true, truncation: "auto", input: [] },
  });
  assert.deepEqual(h2.end(), []);
});
