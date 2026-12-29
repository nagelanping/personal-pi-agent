import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { importPi, piRoot } from "./pi-host.mjs";

import { buildCachedWebSocketRequestBody } from "../src/provider/websocket-continuation.ts";

test("pending tool output cannot mask a revised WebSocket request", () => {
  const user = { role: "user", content: "old" };
  const call = { type: "function_call", call_id: "call", name: "read" };
  const output = { type: "function_call_output", call_id: "call", output: "ok" };
  const cached = { lastRequestBody: { input: [user] }, lastResponseItems: [call], lastResponseId: "prev" };
  const replay = { ...call, id: "replayed" };
  const revised = { input: [{ ...user, content: "new" }, replay, output] };
  assert.deepEqual(buildCachedWebSocketRequestBody(cached, revised), {
    decision: "input_prefix_mismatch", body: revised,
  });
  assert.deepEqual(buildCachedWebSocketRequestBody(cached, { input: [user, replay, output] }), {
    decision: "delta", body: { previous_response_id: "prev", input: [output] },
  });
});

const piPackages = dirname(piRoot);
const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
const load = createJiti(import.meta.url, {
  fsCache: false,
  // Keep the provider and the canonical session reader in one Jiti module graph.
  tryNative: false,
  alias: {
    "@earendil-works/pi-ai/providers/all": join(piPackages, "pi-ai", "dist", "providers", "all.js"),
    "@earendil-works/pi-ai": join(piPackages, "pi-ai", "dist", "index.js"),
    "@earendil-works/pi-coding-agent": join(piRoot, "dist", "index.js"),
    "@earendil-works/pi-tui": join(piPackages, "pi-tui", "dist", "index.js"),
  },
});
const source = (path) => load.import(fileURLToPath(new URL(`../src/${path}.ts`, import.meta.url)));
const { createCodexTransportStream } = await source("provider/transport-recovery");
const { CodexProviderRuntime } = await source("provider/runtime");
const { resolveCodexWebSocketUrl } = await source("provider/headers");
const { canonicalCompactionRequestBody } = await source("provider/session-continuity");
const { acquireWebSocket, closeOpenAICodexWebSocketSessions } = await source("provider/websocket-session-cache");
const { parseSSE } = await source("provider/sse");
const { openAIRequestAdapter } = await source("openai-request-adapter");
const { buildRequestBody } = await source("provider/request-body");

const model = {
  api: "openai-codex-responses", provider: "openai-codex", id: "gpt-5.4", name: "Codex test",
  reasoning: true, input: ["text"], baseUrl: "https://codex.invalid", contextWindow: 10000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const apiKey = `test.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
})).toString("base64url")}.test`;
const defaults = { apiKey, transport: "sse", maxRetries: 0 };

test("dynamic tool declarations survive transcript replay without reviving removed tools", () => {
  const tool = name => ({ name, description: name, parameters: { type: "object", properties: {} } });
  const loader = tool("computer_use_linux_tools");
  const screenshot = tool("computer_use_linux_screenshot");
  const context = { messages: [
    { role: "system", content: "", toolsAdded: [loader] },
    { role: "user", content: "inspect" },
    { role: "system", content: "", toolsAdded: [tool("subagent")] },
    { role: "system", content: "", toolsRemoved: [{ name: "subagent" }] },
    { role: "system", content: "", toolsAdded: [screenshot] },
  ] };
  for (const [capability, type] of [
    ["supportsAdditionalTools", "additional_tools"], ["supportsToolSearch", "tool_search_output"], [undefined, undefined],
  ]) {
    const compat = { supportsMidConvoSystemMessages: true, ...(capability && { [capability]: true }) };
    const { tools, input } = buildRequestBody({ ...model, compat }, context);
    assert.deepEqual(tools.map(t => t.name), type ? [loader.name] : [loader.name, screenshot.name]);
    assert.deepEqual(input.filter(item => item.tools).map(item => [item.type, item.tools.map(t => t.name)]),
      type ? [[type, [screenshot.name]]] : []);
  }
});

test("full replay preserves completed calls and distinguishes empty results from images", () => {
  const calls = [
    { type: "toolCall", name: "subagent", id: "a|fc_a", arguments: {} },
    { type: "toolCall", name: "apply_patch", id: "b|ctc_b", arguments: { input: "patch" } },
  ];
  const messages = [
    { role: "assistant", provider: model.provider, api: model.api, model: model.id, stopReason: "toolUse", content: calls },
    ...calls.map(call => ({ role: "toolResult", toolName: call.name, toolCallId: call.id, content: [] })),
  ];
  const { input } = buildRequestBody(model, { messages });
  assert.deepEqual(input.map(item => [item.type, item.status ?? item.output]), [
    ["function_call", "completed"], ["custom_tool_call", "completed"],
    ["function_call_output", "(no tool output)"], ["custom_tool_call_output", "(no tool output)"],
  ]);
});
const completed = { type: "response.done", response: { status: "completed", id: "resp_test" } };
const encode = (event) => `data: ${JSON.stringify(event)}\n\n`;
const toResponse = (...events) => new Response(events.map(encode).join(""));
const run = (options) => createCodexTransportStream(model, { messages: [] }, { ...defaults, ...options }, {
  prepareRequestBody: async () => ({ model: model.id, input: [] }),
});

test("clock tools added mid-turn use one namespace on the wire, in the stream and on replay", async () => {
  const tool = name => ({ name, description: name, parameters: { type: "object", properties: {} } });
  const messages = [
    { role: "system", content: "", toolsAdded: [tool("clock__curr_time")] },
    { role: "user", content: "wait" },
    { role: "system", content: "", toolsAdded: [tool("clock__sleep"), tool("read")] },
  ];
  const item = { type: "function_call", id: "fc_s", call_id: "c_s", namespace: "clock", name: "sleep", arguments: '{"duration_ms":5}' };
  const assistant = await run({ fetch: async () => toResponse(
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    { type: "response.output_item.done", output_index: 0, item }, completed,
  ) }).result();
  assert.equal(assistant.content[0].name, "clock__sleep");
  messages.push(assistant, { role: "toolResult", toolName: "clock__sleep", toolCallId: "c_s|fc_s", content: [{ type: "text", text: "ok" }] });
  for (const key of ["supportsAdditionalTools", "supportsToolSearch"]) {
    const compat = { [key]: true, supportsMidConvoSystemMessages: true };
    const { tools, input } = buildRequestBody({ ...model, compat }, { messages });
    assert.deepEqual(tools.map(t => [t.type, t.name]), [["namespace", "clock"]]);
    assert.deepEqual(tools[0].tools.map(t => t.name), ["curr_time", "sleep"]);
    assert.deepEqual(tools[0].tools[0].output_schema.required, ["current_time"]);
    assert.deepEqual(input.flatMap(t => t.tools?.map(tool => tool.name) ?? []), ["read"]);
    assert.deepEqual(input.find(t => t.type === "function_call"), { ...item, status: "completed" });
  }
});

test("Astra 6.3 pins effort and replays configuration updates across tool turns, but respects a route opt-out", async (t) => {
  const sent = [];
  const runtime = new CodexProviderRuntime({ getSettings: () => ({ reasoningMode: "pi" }) });
  t.after(() => runtime.shutdown());
  const fetch = async (_url, { headers, body }) => {
    sent.push(JSON.parse(headers.get("content-encoding") === "zstd" ? zstdDecompressSync(body) : body));
    return toResponse(completed);
  };
  const messages = [{ role: "user", content: "one" }];
  const astra = { ...model, id: "gpt-6.3-astra" };
  for (const [level, compat] of [["medium"], ["high"], ["low", { supportsMidConvoEffort: false }]]) {
    const result = await runtime.stream({ ...astra, compat }, { messages }, {
      ...defaults, sessionId: "effort-6.3", fetch, reasoningEffort: level,
    }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage);
    messages.push({ role: "user", content: level });
  }
  assert.deepEqual(sent.map(s => s.reasoning.effort), ["medium", "medium", "low"]);
  assert.deepEqual(sent[1].input.at(-1), { type: "configuration_update", reasoning: { effort: "high" } });
  assert.ok(!sent[2].input.some(item => item.type === "configuration_update"));
});

const collect = async (events) => {
  const collected = [];
  for await (const event of events) collected.push(event);
  return collected;
};

test("SSE cancellation still reaches the HTTP body after headers, including on non-2xx", { timeout: 2000 }, async () => {
  for (const status of [200, 400]) {
    const abort = new AbortController();
    const hooked = Promise.withResolvers();
    let requestSignal;
    const stream = run({
      signal: abort.signal,
      fetch: async (_url, { signal }) => {
        requestSignal = signal;
        return new Response(new ReadableStream({
          start(controller) {
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        }), { status });
      },
      onResponse(response) {
        assert.equal(response.status, status);
        hooked.resolve();
      },
    });
    await hooked.promise;
    await new Promise((resolve) => setImmediate(resolve));
    abort.abort();
    assert.equal(requestSignal.aborted, true);
    assert.equal((await stream.result()).stopReason, "aborted");
  }
});

test("response callback failure cancels the unread body without a resend", { timeout: 2000 }, async () => {
  let requests = 0;
  let cancelled = false;
  const output = await run({
    maxRetries: 1,
    fetch: async () => {
      requests++;
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    },
    onResponse() { throw new Error("response observer failed"); },
  }).result();
  assert.equal(output.stopReason, "error");
  assert.match(output.errorMessage, /response observer failed/);
  assert.equal(requests, 1);
  assert.equal(cancelled, true);
});

test("SSE error body idle timeout cancels the reader without retrying a 400", { timeout: 2000 }, async () => {
  let requests = 0;
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('{"error":')); },
    cancel() { cancelled = true; return new Promise(() => {}); },
  }), { status: 400 });
  const output = await run({
    timeoutMs: 10,
    maxRetries: 1,
    fetch: async () => { requests++; return response; },
  }).result();
  assert.equal(output.stopReason, "error");
  assert.match(output.errorMessage, /idle timeout after 10ms/);
  assert.equal(requests, 1);
  assert.equal(cancelled, true);
  assert.equal(response.body.locked, false);
});

test("cancellation ends the stream without waiting for pending callbacks", { timeout: 2000 }, async () => {
  for (const hook of ["onPayload", "onResponse", "onProviderStreamEvent"]) {
    const runtime = new CodexProviderRuntime({ getSettings: () => ({}) });
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const controller = new AbortController();
    let requests = 0;
    let cancelled = false;
    try {
      const stream = runtime.stream(model, { messages: [] }, {
        ...defaults,
        signal: controller.signal,
        async fetch() {
          requests++;
          return new Response(new ReadableStream({
            start(body) { body.enqueue(new TextEncoder().encode(encode(completed))); },
            cancel() { cancelled = true; },
          }));
        },
        [hook]() { entered.resolve(); return pending.promise; },
      });
      await entered.promise;
      controller.abort();
      assert.equal((await stream.result()).stopReason, "aborted", hook);
      assert.equal(requests, hook === "onPayload" ? 0 : 1, hook);
      assert.equal(cancelled, hook !== "onPayload", hook);
    } finally {
      pending.reject(new Error("late callback failure"));
      runtime.shutdown();
    }
  }
});

test("raw SSE observer is awaited before normalization and also sees failures", { timeout: 2000 }, async () => {
  const observed = [];
  const pending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const stream = run({
    fetch: async () => toResponse(completed),
    async onProviderStreamEvent(event, eventModel) {
      assert.equal(eventModel, model);
      observed.push(event.type);
      pending.resolve();
      await release.promise;
    },
  });
  const iterator = stream[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.type, "start");
  await pending.promise;
  assert.deepEqual(observed, ["response.done"]);
  release.resolve();
  assert.equal((await iterator.next()).value.type, "done");
  assert.equal((await iterator.next()).done, true);

  const output = await run({
    fetch: async () => toResponse({ type: "response.failed", response: { error: { code: "invalid_request", message: "test failure" } } }),
    onProviderStreamEvent(event) { observed.push(event.type); },
  }).result();
  assert.equal(output.stopReason, "error");
  assert.match(output.errorMessage, /test failure/);
  assert.deepEqual(observed, ["response.done", "response.failed"]);
});

test("SSE skips malformed frames and reads the final CR-delimited event at EOF", async () => {
  const chunks = ["data: null\r\n\r", "\ndata: [1]\r\rdata: not json\r\r", 'data: {"type":"response.done"}\r', "\r"];
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  }));
  assert.deepEqual(await collect(parseSSE(response)), [{ type: "response.done" }]);
  assert.equal(response.body.locked, false);
});

test("completed tool args use the final item; unfinished tool calls do not set toolUse", async () => {
  const call = { type: "function_call", id: "fc_test", call_id: "call_test", name: "read", arguments: "" };
  const added = { type: "response.output_item.added", output_index: 0, item: call };
  const delta = { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"value":1}' };
  const done = { type: "response.output_item.done", output_index: 0, item: { ...call, arguments: '{"value":2}' } };
  const full = await run({ fetch: async () => toResponse(added, delta, done, completed) }).result();
  assert.equal(full.stopReason, "toolUse");
  assert.deepEqual(full.content[0].arguments, { value: 2 });
  const unfinished = await run({ fetch: async () => toResponse(added, delta, completed) }).result();
  assert.equal(unfinished.stopReason, "stop");
  assert.deepEqual(unfinished.content, []);
});

for (const [reasoningMode, effort] of [["pi", "high"], ["persistent", "disabled"], ["ultra", "xhigh"]])
test(`native compaction and prewarm use the effective ${reasoningMode} effort`, async (t) => {
  const { default: registerNativeCompaction } = await source("compaction/extension");
  const selected = reasoningMode === "ultra" ? { ...model, id: "gpt-6.3-astra" } : model;
  const sessionId = `provider-review-compaction-${reasoningMode}`;
  const settings = id => ({ reasoningMode: id === sessionId ? reasoningMode : "pi" });
  const runtime = new CodexProviderRuntime({ getSettings: settings });
  const userMessage = { role: "user", content: "Test compaction", timestamp: Date.now() };
  const branch = [{
    type: "message", id: "user", parentId: null, timestamp: new Date(userMessage.timestamp).toISOString(),
    message: userMessage,
  }];
  const compactionItem = { type: "compaction", encrypted_content: "test-checkpoint" };
  const sent = [];
  const fetch = async (_url, { headers, body }) => {
    const payload = JSON.parse(headers.get("content-encoding") === "zstd" ? zstdDecompressSync(body) : body);
    sent.push(payload);
    return payload.input.at(-1)?.type === "compaction_trigger"
      ? toResponse({ type: "response.output_item.done", item: compactionItem }, completed)
      : toResponse(completed);
  };
  const ctx = {
    model: selected,
    cwd: process.cwd(),
    hasUI: true,
    ui: { notify: (message) => assert.fail(message) },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
      getEntries: () => branch,
      getLeafId: () => "user",
    },
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey }),
      getRegisteredNativeProvider: () => ({
        streamSimple: (model, context, options) => runtime.streamSimple(model, context, { ...options, transport: "sse", fetch }),
      }),
    },
    getSystemPrompt: () => "Test instructions",
    getContextUsage: () => ({ tokens: 10 }),
  };
  const handlers = new Map();
  const prewarmed = [];
  registerNativeCompaction({
    on: (name, handler) => handlers.set(name, handler),
    events: { emit() {} },
    getThinkingLevel: () => "high",
    getActiveTools: () => [],
    getAllTools: () => [],
  }, { startCompactionPrewarm: ({ body }) => prewarmed.push(body) }, settings);
  t.after(() => {
    handlers.get("session_shutdown")({}, ctx);
    runtime.shutdownSession(ctx);
  });

  // A regular Pi request can add context through before_provider_request via onPayload.
  const prior = await runtime.streamSimple(selected, { messages: [userMessage] }, {
    ...defaults, sessionId, fetch,
    onPayload: (body) => ({ ...body, reasoning: { effort: "low", summary: "detailed", context: "all_turns" } }),
  }).result();
  assert.equal(prior.stopReason, "stop", prior.errorMessage);
  const result = await handlers.get("session_before_compact")({ signal: new AbortController().signal }, ctx);
  assert.deepEqual(result.compaction.details.compactedWindow.at(-1), compactionItem);
  assert.deepEqual(result.compaction.details.promptLock, { version: 1, instructions: "Test instructions", leadingInput: [] });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].input.at(-1), { type: "compaction_trigger" });
  assert.equal(sent[0].reasoning.effort, reasoningMode === "pi" ? "low" : effort);
  assert.deepEqual(sent[1].reasoning, { effort, summary: "auto", context: "all_turns" });
  assert.deepEqual(prewarmed[0].reasoning, sent[1].reasoning);
});

test("session shutdown aborts an in-flight request before it can send after onPayload", { timeout: 2000 }, async () => {
  const runtime = new CodexProviderRuntime();
  const requested = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const sessionId = "provider-review-shutdown";
  const stream = runtime.stream(model, { messages: [] }, {
    ...defaults, sessionId,
    async onPayload() { requested.resolve(); await resume.promise; },
    fetch: async () => assert.fail("closed session must not send a request"),
  });
  await requested.promise;
  runtime.shutdownSession({ sessionManager: { getSessionId: () => sessionId } });
  resume.resolve();
  assert.equal((await stream.result()).stopReason, "aborted");
  assert.equal(runtime.getRuntimeState(sessionId), undefined);
});

test("the first response in a recovery window becomes canonical and survives an older result", { timeout: 2000 }, async (t) => {
  const runtime = new CodexProviderRuntime({ getSettings: () => ({}) });
  const sessionId = "provider-review-recovery-baseline";
  const registryKey = Symbol.for("pi-context/window/v1");
  const originalRegistry = globalThis[registryKey];
  let window;
  globalThis[registryKey] = { protocol: "pi-context/window/v1", version: 1, entries: () => [], snapshot: () => window };
  const oldRequest = Promise.withResolvers();
  const releaseOld = Promise.withResolvers();
  t.after(() => {
    releaseOld.resolve();
    runtime.shutdown();
    if (originalRegistry === undefined) delete globalThis[registryKey];
    else globalThis[registryKey] = originalRegistry;
  });
  const send = (instructions, fetch) => runtime.stream(model, { messages: [] }, {
    ...defaults, sessionId, fetch, onPayload: (body) => ({ ...body, instructions }),
  }).result();
  const baseline = () => canonicalCompactionRequestBody(sessionId, model.id, {
    url: resolveCodexWebSocketUrl(model.baseUrl), accountId: "test-account",
  });

  const oldResult = send("old window", async () => {
    oldRequest.resolve();
    await releaseOld.promise;
    return toResponse(completed);
  });
  await oldRequest.promise;
  window = { id: "new-window", boundaryEntryId: "entry", checkpoint: "checkpoint" };
  assert.equal((await send("new window", async () => toResponse(completed))).stopReason, "stop");
  assert.equal(baseline()?.instructions, "new window");
  releaseOld.resolve();
  assert.equal((await oldResult).stopReason, "stop");
  assert.equal(baseline()?.instructions, "new window");
});

test("simultaneous WebSocket handshakes retain only one socket for the route", { timeout: 2000 }, async (t) => {
  const sockets = [];
  const created = Promise.withResolvers();
  class FakeSocket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      sockets.push(this);
      if (sockets.length === 2) created.resolve();
    }
    open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
    close() { this.readyState = 3; }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const sessionId = "provider-review-handshake";
  t.after(() => closeOpenAICodexWebSocketSessions(sessionId));
  const acquire = () => acquireWebSocket("wss://codex.invalid", new Headers(), sessionId, "test", undefined, 1000, { NO_PROXY: "*" });
  const first = acquire();
  const second = acquire();
  await created.promise;
  for (const socket of sockets) socket.open();
  const acquisitions = await Promise.all([first, second]);
  assert.equal(acquisitions.filter((value) => value.entry).length, 1);
  for (const value of acquisitions) value.release({ keep: true });
  assert.equal(sockets.filter((socket) => socket.readyState === 1).length, 1);
  const reused = await acquire();
  assert.equal(reused.reused, true);
  reused.release();
});

test("WebSocket listens before sending and observes the raw terminal frame", { timeout: 2000 }, async (t) => {
  class FakeSocket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(data) {
      assert.equal(JSON.parse(data).type, "response.create");
      this.dispatchEvent(new MessageEvent("message", { data: "null" }));
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(completed) }));
    }
    close() { this.readyState = 3; }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = originalWebSocket; });
  const options = {
    transport: "websocket", timeoutMs: 100, env: { NO_PROXY: "*" },
    fetch: async () => assert.fail("unexpected SSE fallback"),
  };
  const observed = [];
  const events = await collect(run({
    ...options,
    onProviderStreamEvent(event) { observed.push(event); },
  }));
  assert.deepEqual(observed, [completed]);
  assert.deepEqual(events.map((event) => event.type), ["start", "done"]);

  let calls = 0;
  const failure = await run({
    ...options, maxRetries: 1,
    onProviderStreamEvent() { calls++; throw new Error("stream observer failed"); },
  }).result();
  assert.equal(calls, 1);
  assert.equal(failure.stopReason, "error");
  assert.match(failure.errorMessage, /stream observer failed/);
});

test("WebSocket prewarm publishes only successful turn state and only for its own turn", { timeout: 2000 }, async (t) => {
  const requests = [];
  let prewarms = 0;
  class FakeSocket extends EventTarget {
    readyState = 0;
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(data) {
      const body = JSON.parse(data);
      const prewarm = body.generate === false;
      requests.push({ prewarm, token: body.client_metadata?.["x-codex-turn-state"] });
      const emit = (event) => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
      if (prewarm) {
        prewarms++;
        emit({ type: "response.metadata", headers: { "x-codex-turn-state": `prewarm-${prewarms}` } });
        if (prewarms === 1) {
          emit({ type: "response.failed", response: { error: { code: "invalid_request" } } });
          return;
        }
      }
      emit(completed);
    }
    close() { this.readyState = 3; }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  const runtime = new CodexProviderRuntime({ getSettings: () => ({}) });
  t.after(() => {
    runtime.shutdown();
    globalThis.WebSocket = originalWebSocket;
  });
  for (const content of ["one", "two", "three"]) {
    const output = await runtime.stream(model, { messages: [{ role: "user", content, timestamp: 0 }] }, {
      ...defaults,
      sessionId: "provider-review-prewarm",
      transport: "websocket-cached",
      timeoutMs: 100,
      env: { NO_PROXY: "*" },
      fetch: async () => assert.fail("unexpected SSE fallback"),
    }).result();
    assert.equal(output.stopReason, "stop", output.errorMessage);
  }
  assert.deepEqual(requests, [
    { prewarm: true, token: undefined },
    { prewarm: false, token: undefined },
    { prewarm: true, token: undefined },
    { prewarm: false, token: "prewarm-2" },
    { prewarm: true, token: undefined },
    { prewarm: false, token: "prewarm-3" },
  ]);
});

test("verbosity merges only in its API layout without replacing another hook's text value", () => {
  const responses = openAIRequestAdapter(model);
  const payload = { text: { format: { type: "json_schema" } } };
  assert.deepEqual(responses.applyVerbosity(payload, "high"), { text: { ...payload.text, verbosity: "high" } });
  assert.equal(payload.text.verbosity, undefined);
  const altered = { text: null };
  assert.equal(responses.applyVerbosity(altered, "high"), altered);
  const completions = openAIRequestAdapter({ api: "openai-completions" });
  assert.deepEqual(completions.applyVerbosity({ temperature: 1 }, "medium"), { temperature: 1, verbosity: "medium" });
});

test("compaction retains trailing query slashes in canonical history", async () => {
  const { resolveNativeCompactionEnvironment } = await source("compaction/runtime");
  const baseUrl = "https://codex.invalid/api//?route=/team/";
  const { runtime } = await resolveNativeCompactionEnvironment({
    model: { ...model, baseUrl }, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey }) },
  });
  assert.equal(resolveCodexWebSocketUrl(runtime.baseUrl), resolveCodexWebSocketUrl(baseUrl));
});

test("checkpoint replay distinguishes trailing query slashes", async () => {
  const { replayWindowCheckpoint } = await source("compaction/window-checkpoint");
  const { createNativeCompactionDetails } = await source("compaction/types");
  const baseUrl = "https://codex.invalid/api?route=/team";
  const checkpoint = JSON.stringify(createNativeCompactionDetails({
    ...model, model: model.id, baseUrl, compactedWindow: [{ type: "compaction", encrypted_content: "test" }],
  }));
  assert.throws(() => replayWindowCheckpoint(checkpoint, { ...model, baseUrl: `${baseUrl}/` }, []), /different provider endpoint/);
});

test("SSE DONE without completion retries even when the connection stays open", async () => {
  let requests = 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const result = await run({ maxRetries: 1, timeoutMs: 0, signal: controller.signal,
      fetch: async () => ++requests === 1 ? new Response(new ReadableStream({
        start(body) { body.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); },
      })) : toResponse(completed),
    }).result();
    assert.equal(result.stopReason, "stop");
    assert.equal(requests, 2);
  } finally { clearTimeout(timer); }
});

test("SSE header failures and interrupted streams share Pi's retry budget", async () => {
  for (const failure of [() => { throw new Error("offline"); }, () => new Response("busy", { status: 503 })]) {
    for (const maxRetries of [0, 1]) {
      let sends = 0;
      const result = await run({ maxRetries, fetch: async () => {
        if (++sends === 1) return failure();
        return sends === 2 ? new Response("") : toResponse(completed);
      } }).result();
      assert.equal(sends, maxRetries + 1);
      assert.equal(result.stopReason, "error");
    }
  }
});

test("SSE does not resend permanent 4xx failures", async () => {
  for (const status of [403, 404, 413, 422]) {
    let sends = 0;
    const result = await run({ maxRetries: 1, fetch: async () => {
      sends++;
      return new Response("rejected", { status });
    } }).result();
    assert.equal(sends, 1);
    assert.match(result.errorMessage, /rejected/);
  }
});

test("WebSocket replay keeps updates before pending tool outputs and rejects changed calls", () => {
  const call = { type: "function_call", call_id: "a", name: "read", arguments: '{"path": "a"}' };
  const replay = { ...call, id: "fc_a", arguments: '{"path":"a"}' };
  const notice = { role: "developer", content: "new context" };
  const output = { type: "function_call_output", call_id: "a", output: "ok" };
  const cached = { lastRequestBody: { input: [] }, lastResponseItems: [call], lastResponseId: "prev" };
  assert.deepEqual(buildCachedWebSocketRequestBody(cached, { input: [replay, notice, output] }), {
    decision: "delta", body: { previous_response_id: "prev", input: [notice, output] },
  });
  for (const input of [[notice, replay, output], [{ ...replay, arguments: '{}' }, output]]) {
    assert.deepEqual(buildCachedWebSocketRequestBody(cached, { input }), {
      decision: "input_prefix_mismatch", body: { input },
    });
  }
});

test("a repeated tool call ID never produces an executable batch or a resend", async () => {
  for (const type of ["function_call", "custom_tool_call"]) {
    const item = { type, id: "item", call_id: "a", name: "write", arguments: "{}", input: "fixture" };
    const done = { type: "response.output_item.done", output_index: 0, item };
    let sends = 0;
    const result = await run({ maxRetries: 1, fetch: async () => {
      sends++;
      return toResponse(done, { ...done, output_index: 1 }, completed);
    } }).result();
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage, /duplicate tool call/i);
    assert.equal(sends, 1);
  }
});
