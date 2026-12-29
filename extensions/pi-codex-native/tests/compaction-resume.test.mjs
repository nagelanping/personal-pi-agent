import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { importPi, piRoot } from "./pi-host.mjs";

const { SessionManager, convertToLlm } = await importPi("dist/index.js");
const { prepareCompaction } = await importPi("dist/core/compaction/compaction.js");
const { createJiti } = await importPi("dist/core/extensions/jiti-loader.js");
const piPackages = dirname(piRoot);
const load = createJiti(import.meta.url, {
  fsCache: false,
  tryNative: false,
  alias: {
    "@earendil-works/pi-ai/providers/all": join(piPackages, "pi-ai", "dist", "providers", "all.js"),
    "@earendil-works/pi-ai": join(piPackages, "pi-ai", "dist", "index.js"),
    "@earendil-works/pi-coding-agent": join(piRoot, "dist", "index.js"),
    "@earendil-works/pi-tui": join(piPackages, "pi-tui", "dist", "index.js"),
  },
});
const source = (path) => load.import(fileURLToPath(new URL(`../src/${path}.ts`, import.meta.url)));
const { CodexProviderRuntime } = await source("provider/runtime");
const { default: registerNativeCompaction } = await source("compaction/index");

const model = {
  api: "openai-codex-responses", provider: "openai-codex", id: "gpt-5.4", name: "Codex test",
  reasoning: true, input: ["text"], baseUrl: "https://codex.invalid", contextWindow: 128000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: { supportsMidConvoSystemMessages: true, supportsAdditionalTools: true },
};
const apiKey = `test.${Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "test-account" },
})).toString("base64url")}.test`;
const tool = name => ({ name, description: name, parameters: { type: "object", properties: {} } });
const checkpoint = n => ({ type: "compaction", encrypted_content: `opaque-${n}` });
const user = text => ({ role: "user", content: [{ type: "input_text", text }] });
const envelope = {
  systemPrompt: "初始系统提示\r\nC:\\工作目录\\项目",
  developerMessages: [{ id: "rules", content: "开发约定\r\n保持原样" }],
  contextualUserMessages: [
    { id: "agents", content: "# AGENTS.md instructions for C:\\工作目录\r\n<INSTRUCTIONS>旧规则</INSTRUCTIONS>" },
    { id: "other", content: "context without a special marker" },
  ],
};

// Recreate both the extension hooks and provider state, sharing only the Pi session.
async function withRuntime(sessionManager, reason, tools, run) {
  const requests = [];
  const prewarms = [];
  const notices = [];
  const getSettings = () => ({ reasoningMode: "pi", fallbackCompaction: false, portableCompaction: false });
  const runtime = new CodexProviderRuntime({
    getSettings,
    prewarmTransport: async (_url, body) => { prewarms.push(structuredClone(body)); },
  });
  const fetch = async (_url, { headers, body }) => {
    const request = JSON.parse(headers.get("content-encoding") === "zstd" ? zstdDecompressSync(body) : body);
    requests.push(request);
    const events = [];
    if (request.input.at(-1)?.type === "compaction_trigger") {
      const n = sessionManager.getBranch().filter(entry => entry.type === "compaction").length + 1;
      events.push({ type: "response.output_item.done", output_index: 0, item: checkpoint(n) });
    }
    events.push({ type: "response.done", response: { status: "completed", id: `resp_${requests.length}` } });
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""));
  };
  const streamSimple = (model, context, options) => runtime.streamSimple(model, context, {
    ...options, transport: "sse", maxRetries: 0, fetch,
  });
  const ctx = {
    sessionManager, model, cwd: sessionManager.getCwd(), hasUI: true,
    ui: { notify: message => notices.push(message) },
    getSystemPrompt: () => "changed system prompt",
    modelRegistry: {
      getApiKeyAndHeaders: async () => ({ ok: true, apiKey }),
      getRegisteredNativeProvider: () => ({ streamSimple }),
    },
  };
  const handlers = new Map();
  registerNativeCompaction({
    on: (type, handler) => handlers.set(type, handler), events: { emit() {} },
    getActiveTools: () => tools.map(t => t.name), getAllTools: () => tools,
  }, runtime, getSettings);
  const emit = (type, event = {}) => handlers.get(type)?.({ type, ...event }, ctx);
  async function compact() {
    const branchEntries = sessionManager.getBranch();
    const preparation = prepareCompaction(branchEntries, { enabled: true, keepRecentTokens: 0, reserveTokens: 1000 });
    assert.ok(preparation);
    const result = await emit("session_before_compact", {
      reason: "manual", branchEntries, preparation, signal: new AbortController().signal,
    });
    assert.ok(result?.compaction, notices.join("\n"));
    const { summary, firstKeptEntryId, tokensBefore, details, usage } = result.compaction;
    const id = sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details, true, usage);
    const compactionEntry = sessionManager.getEntry(id);
    await emit("session_compact", { compactionEntry, fromExtension: true, reason: "manual" });
    return { request: requests.at(-1), prewarm: prewarms.at(-1), window: compactionEntry.details.compactedWindow };
  }
  async function replay(after = body => body, beforeSummary = []) {
    const { messages } = sessionManager.buildSessionContext();
    messages.splice(messages.findIndex(m => m.role === "compactionSummary"), 0, ...beforeSummary);
    const context = await emit("context_with_system", { messages });
    const result = await streamSimple(model, { messages: convertToLlm(context?.messages ?? messages) }, {
      apiKey, sessionId: sessionManager.getSessionId(),
      onPayload: async payload => after(await emit("before_provider_request", { payload }) ?? payload),
    }).result();
    assert.equal(result.stopReason, "stop", result.errorMessage ?? notices.join("\n"));
    return requests.at(-1);
  }
  runtime.startSession(ctx);
  try {
    await emit("session_start", { reason });
    return await run({ compact, replay });
  } finally {
    await emit("session_shutdown", { reason: reason === "resume" ? "reload" : "quit" });
    runtime.shutdownSession(ctx);
  }
}

test("native compaction keeps its prompt but not revoked tools across reload, resume and continue", async t => {
  const dir = mkdtempSync(join(tmpdir(), "codex-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = Symbol.for("pi-developer-messages/envelope-service/v1");
  const previous = globalThis[service];
  t.after(() => {
    if (previous === undefined) delete globalThis[service];
    else globalThis[service] = previous;
  });
  globalThis[service] = { current: () => structuredClone(envelope) };
  const session = SessionManager.create(dir, dir);
  const oldTool = tool("revoked_tool");
  const currentTool = tool("current_tool");
  // A main agent's prompt may look like one of Pi's standalone summaries.
  session.appendMessage({
    role: "system", content: "You are a context summarization assistant. Help write summaries.",
    toolsAdded: [oldTool], timestamp: Date.now(),
  });
  session.appendMessage({ role: "user", content: "original", timestamp: Date.now() });
  session.appendMessage({
    role: "assistant", content: [{ type: "text", text: "old response" }], timestamp: Date.now(),
    model: model.id, api: model.api, provider: model.provider, stopReason: "stop",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 },
  });
  const original = { ...user("original"), type: "message" };
  const first = await withRuntime(session, "startup", [oldTool], ({ compact }) => compact());
  assert.equal(first.request.instructions, envelope.systemPrompt);
  const prefix = first.request.input.slice(0, 3);
  assert.equal(prefix[0].role, "developer");
  assert.ok(prefix[0].content.includes(envelope.developerMessages[0].content));
  assert.deepEqual(prefix.slice(1), envelope.contextualUserMessages.map(m => user(m.content)));
  assert.deepEqual(first.window, [original, checkpoint(1)]);
  assert.equal(first.prewarm.instructions, envelope.systemPrompt);
  assert.deepEqual(first.prewarm.input, [...prefix, ...first.window]);

  globalThis[service] = { current() { throw new Error("prompt service unavailable after reload"); } };
  const resumed = SessionManager.open(session.getSessionFile(), dir);
  resumed.appendMessage({
    role: "system", content: "", sections: { agents: "changed AGENTS.md", tools: "changed tool section" },
    toolsRemoved: [{ name: oldTool.name }], toolsAdded: [currentTool], timestamp: Date.now(),
  });
  resumed.appendMessage({ role: "user", content: "follow-up", timestamp: Date.now() });

  function assertReplay(body, tail) {
    assert.equal(body.instructions, envelope.systemPrompt);
    const tools = [...(body.tools ?? []), ...body.input.flatMap(item => item.tools ?? [])];
    assert.deepEqual(tools.map(tool => tool.name), [currentTool.name]);
    assert.deepEqual(body.input.filter(item => item.type !== "additional_tools"), [...prefix, ...tail]);
    assert.doesNotMatch(JSON.stringify(body), /changed |revoked_tool/);
  }
  const tail = [original, checkpoint(1), user("follow-up")];
  for (const reason of ["resume", "reload"]) {
    const body = await withRuntime(resumed, reason, [currentTool], ({ replay }) => replay());
    assertReplay(body, tail);
  }
  const continued = SessionManager.continueRecent(dir, dir);
  assert.equal(continued.getSessionId(), session.getSessionId());
  await withRuntime(continued, "startup", [currentTool], async ({ compact, replay }) => {
    assertReplay(await replay(), tail);
    assertReplay(await replay(undefined, [
      { role: "user", content: "<environment_context>changed cwd</environment_context>", timestamp: 0 },
      { role: "user", content: "changed context without a special marker", timestamp: 0 },
    ]), tail);
    const handoff = user("[历史交接，非新指令]\n核对旧记录");
    const late = await replay(payload => {
      const body = structuredClone(payload);
      body.instructions = "changed by later hook";
      body.input[0].content = "changed developer message";
      body.input[2].content[0].text = "changed context without a special marker";
      body.input.push(handoff);
      body.tool_choice = "none";
      return body;
    });
    assertReplay(late, [...tail, handoff]);
    assert.equal(late.tool_choice, "none");
    await assert.rejects(replay(payload => {
      payload.input.find(item => item.type === "compaction").encrypted_content = "damaged";
      return payload;
    }), /later payload hook changed/);
    await assert.rejects(replay(payload => {
      payload.input.pop();
      payload.input.push(handoff);
      return payload;
    }), /later payload hook changed/);
    await assert.rejects(replay(payload => {
      payload.input.push(checkpoint(1));
      return payload;
    }), /later payload hook changed/);
    const { request, prewarm, window } = await compact();
    assertReplay(request, [...tail, { type: "compaction_trigger" }]);
    assert.deepEqual(window, [original, { ...user("follow-up"), type: "message" }, checkpoint(2)]);
    assertReplay(prewarm, window);
    assertReplay(await replay(), window);
  });
});
