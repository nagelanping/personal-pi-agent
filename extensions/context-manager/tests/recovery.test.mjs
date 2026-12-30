import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hostModuleURL } from "./pi-test-host.mjs";
const { loadExtensions } = await import(
  hostModuleURL("core/extensions/loader.js")
);
const { buildSessionProjection } = await import(
  hostModuleURL("core/session-manager.js")
);
const { convertToLlm } = await import(hostModuleURL("core/messages.js"));
const text = (text) => ({ type: "text", text });
async function host() {
  const loaded = await loadExtensions(
    [fileURLToPath(new URL("../index.ts", import.meta.url))],
    process.cwd(),
  );
  assert.deepEqual(loaded.errors, []);
  loaded.runtime.getAllTools = () => [];
  loaded.runtime.getActiveTools = () => [];
  const branch = [],
    warnings = [];
  const add = (id, e) =>
    branch.push({
      ...e,
      id,
      parentId: branch.at(-1)?.id ?? null,
      timestamp: new Date(0).toISOString(),
    });
  const msg = (id, message) =>
    add(id, { type: "message", message: { timestamp: 1, ...message } });
  const project = () => buildSessionProjection(branch);
  const ctx = {
    model: {
      id: "mock",
      provider: "mock",
      api: "mock",
      contextWindow: 128000,
      maxTokens: 2048,
      input: ["text", "image"],
    },
    sessionManager: {
      getBranch: () => branch,
      buildSessionProjection: project,
      getSessionId: () => "s",
    },
    getContextUsage: () => undefined,
    getSystemPrompt: () => "",
    ui: { notify: (s) => warnings.push(s) },
  };
  async function emit(name, event) {
    for (const f of loaded.extensions[0].handlers.get(name) ?? []) {
      const r = await f(event, ctx);
      if (name === "session_before_compact" && r) return r;
      if (name === "context_with_system" && r) event = r;
      if (name === "before_provider_request" && r) event = { payload: r };
    }
    return event;
  }
  const request = async (messages = project().messages) =>
    (await emit("context_with_system", { messages })).messages;
  msg("spec", { role: "user", content: "EXACT_SPEC" });
  add("pin", {
    type: "custom",
    customType: "context-manager.retention",
    data: {
      opId: "pin",
      version: 1,
      items: ["branch", "task"].map((scope) => ({
        action: "pin",
        id: "spec",
        owner: "agent",
        scope,
        ...(scope === "task" ? { taskId: "A" } : {}),
      })),
    },
  });
  msg("calls", {
    role: "assistant",
    stopReason: "toolUse",
    content: ["migrate", "read", "replace_match"].map((name) => ({
      type: "toolCall",
      name,
      id: name,
      arguments: {},
    })),
  });
  for (const [name, s] of [
    ["read", "UNREAD"],
    ["replace_match", "[E_MATCH_NOT_ISOLATED]"],
  ])
    msg(name, {
      role: "toolResult",
      toolName: name,
      toolCallId: name,
      isError: name !== "read",
      content: [text(s)],
    });
  const compact = (id, details, firstKeptEntryId = id) =>
    add(id, {
      type: "compaction",
      summary: "summary",
      tokensBefore: 100,
      firstKeptEntryId,
      details,
    });
  return { ctx, compact, request, emit, branch, add, msg, warnings };
}

test("T9: two local cuts restore missing evidence once, without replaying a pending call", async () => {
  const h = await host();
  for (const id of ["first", "second"]) {
    h.compact(id);
    const messages = await h.request();
    const wire = JSON.stringify(convertToLlm(await h.request(messages)));
    for (const s of ["EXACT_SPEC", "UNREAD", "allowEmbeddedMatch"])
      assert.equal(wire.split(s).length, 2, s);
    assert.match(wire, /migrate/);
    assert.match(wire, /先核实/);
    assert.doesNotMatch(wire, /toolCall"|toolResult"/);
  }
});

test("T9: codex handoff only after native replay parity; kept prefix is not proof of a pin", async () => {
  const h = await host();
  Object.assign(h.ctx.model, {
    provider: "openai-codex",
    api: "openai-codex-responses",
  });
  const window = [{ type: "compaction", encrypted_content: "opaque" }];
  const promptLock = {
    version: 1,
    instructions: "original\r\nprompt",
    leadingInput: [{ role: "developer", content: "saved developer message" }],
  };
  h.compact(
    "native",
    { strategy: "openai-responses-compaction-v2", compactedWindow: window, promptLock },
    "spec",
  );
  const before = structuredClone(h.branch);
  const payload = {
    model: "mock",
    stream: true,
    instructions: promptLock.instructions,
    input: structuredClone([...promptLock.leadingInput, ...window]),
  };
  const send = async (p) =>
    (await h.emit("before_provider_request", { payload: p })).payload;
  const output = await send(await send(payload));
  assert.equal(output.instructions, promptLock.instructions);
  assert.deepEqual(output.input.slice(0, -1), [...promptLock.leadingInput, ...window]);
  assert.equal(output.input.length, 3);
  const body = JSON.stringify(output);
  assert.match(body, /待取回.*spec/);
  assert.match(body, /migrate/);
  assert.doesNotMatch(body, /EXACT_SPEC|UNREAD/);
  assert.deepEqual(h.branch, before);
});

test("T11: small window reports a single gap, retains protection on retry", async () => {
  const h = await host();
  h.compact("tiny");
  h.ctx.model.contextWindow = 10;
  const m = await h.request();
  const retry = await h.request(m);
  assert.equal(m.length, retry.length);
  assert.equal(h.warnings.length, 1);
  assert.match(h.warnings[0], /spec/);
  assert.doesNotMatch(JSON.stringify(m), /EXACT_SPEC/);
  assert.match(JSON.stringify(m), /缺口/);
  await h.emit("session_tree", { oldLeafId: "tiny", newLeafId: "other" });
  await h.request();
  assert.equal(h.warnings.length, 2, "tree navigation resets warning deduplication");
  h.ctx.model.contextWindow = 128000;
  assert.match(JSON.stringify(await h.request()), /EXACT_SPEC/);
});

import { registerRecall } from "../recall.ts";
async function recall(h, args) {
  let tool;
  registerRecall({ registerTool: (t) => (tool = t) });
  return tool.execute("copy", args, undefined, undefined, h.ctx);
}
test("T9: pages and image counts recover only the displayed content even with legacy whole-source references", async () => {
  const h = await host();
  h.msg("source", {
    role: "user",
    content: [
      text("PAGE_ONLY" + "x".repeat(400) + "NOT_ON_PAGE"),
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ],
  });
  const full = await recall(h, { sources: ["source"] });
  const image = await recall(h, { sources: ["source"], view: "image" });
  const page = await recall(h, { sources: ["source"], limit: 200 });
  page.details.sources = [...full.details.sources, ...image.details.sources];
  const count = await recall(h, { sources: [{ entryId: "source", block: 1 }] });
  count.details.sources = image.details.sources;
  for (const [id, r] of [
    ["page", page],
    ["count", count],
  ])
    h.msg(id, {
      role: "toolResult",
      toolName: "recall_context",
      toolCallId: id,
      isError: false,
      ...r,
    });
  h.compact("cut");
  const wire = JSON.stringify(await h.request());
  assert.match(wire, /PAGE_ONLY/);
  assert.match(wire, /image\(s\) omitted/);
  assert.doesNotMatch(wire, /NOT_ON_PAGE|AAAA/);
});
test("T9: complete copy deduplicates against pinned source, missing source reports gap", async () => {
  const h = await host();
  h.msg("copy", {
    role: "toolResult",
    toolName: "recall_context",
    toolCallId: "copy",
    isError: false,
    ...(await recall(h, { sources: ["spec"] })),
  });
  h.compact("cut");
  assert.equal(JSON.stringify(await h.request()).split("EXACT_SPEC").length, 2);
  h.branch.shift();
  h.branch[0].parentId = null;
  assert.match(JSON.stringify(await h.request()), /缺口.*spec/);
});
test("T9: incompatible model warns without expanding checkpoint; unverified native wire unchanged", async () => {
  const h = await host();
  h.compact("cut", {
    strategy: "openai-responses-compaction-v2",
    compactedWindow: [{ type: "compaction", encrypted_content: "opaque" }],
  });
  const m = JSON.stringify(await h.request());
  assert.match(m, /缺口.*spec/);
  assert.doesNotMatch(m, /EXACT_SPEC/);
  Object.assign(h.ctx.model, {
    provider: "openai-codex",
    api: "openai-codex-responses",
  });
  const payload = { model: "mock", stream: true, input: [] };
  assert.equal(
    (await h.emit("before_provider_request", { payload })).payload,
    payload,
  );
  assert.match(h.warnings.at(-1), /无法核验/);
  const count = h.warnings.length;
  h.msg("progress", { role: "assistant", stopReason: "stop", content: [text("progress")] });
  const send = async (input = []) => (await h.emit("before_provider_request", {
    payload: { ...payload, input },
  })).payload;
  assert.deepEqual(await send(), payload);
  assert.equal(h.warnings.length, count, "a changing inventory is not a new replay failure");
  const details = h.branch.find(e => e.id === "cut").details;
  assert.equal((await send(details.compactedWindow)).input.length, 2);
  await send();
  assert.equal(h.warnings.length, count + 1, "a verified replay ends the warning episode");
  h.compact("second", details);
  await send();
  assert.equal(h.warnings.length, count + 2, "a new checkpoint warns independently");
});
test("T9: replacement stays a preview, uncertain result survives another response and two cuts", async () => {
  const h = await host();
  h.add("preview", {
    type: "context_edit",
    targetId: "read",
    replacement: { content: "PREVIEW" },
  });
  h.msg("timeout", {
    role: "toolResult",
    toolCallId: "migrate",
    toolName: "migrate",
    isError: true,
    content: [text("timed out")],
  });
  h.compact("one");
  const first = JSON.stringify(await h.request());
  assert.match(first, /PREVIEW/);
  assert.doesNotMatch(first, /UNREAD/);
  h.msg("reply", {
    role: "assistant",
    stopReason: "stop",
    content: [text("checking")],
  });
  h.compact("two");
  const next = JSON.stringify(await h.request());
  assert.match(next, /migrate.*先核实/);
  assert.doesNotMatch(next, /PREVIEW|UNREAD/);
});
test("T9: local native compaction persists the pre-cut inventory but no evidence bodies", async () => {
  const h = await host();
  const { prepareCompaction } = await import(
    hostModuleURL("core/compaction/compaction.js")
  );
  h.ctx.ui.setStatus = () => {};
  h.ctx.modelRegistry = {
    getAvailable: () => [h.ctx.model],
    streamSimple: () => ({
      result: async () => ({
        stopReason: "stop",
        content: [text("## Goal\nContinue")],
        usage: {
          cost: { total: 0 },
          input: 100,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
        },
      }),
    }),
  };
  h.msg("tail", { role: "user", content: "continue" });
  const preparation = prepareCompaction(h.branch, {
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 1,
  });
  const { compaction } = await h.emit("session_before_compact", {
    branchEntries: h.branch,
    preparation,
    customInstructions: "-nc",
    reason: "manual",
    signal: new AbortController().signal,
  });
  const plan = compaction.details.recovery;
  assert.deepEqual(plan.recall, ["spec", "read", "replace_match"]);
  assert.equal(plan.protections.length, 2);
  assert.match(plan.pending.join(), /migrate/);
  assert.match(plan.lessons.join(), /allowEmbeddedMatch/);
  assert.doesNotMatch(JSON.stringify(plan), /EXACT_SPEC|UNREAD/);
});

test("T9: pinned release request precedes a read-only revision across both cuts", async () => {
  const h = await host();
  h.branch.splice(2); // Keep only the user and both pin scopes.
  h.branch[0].message.content = "请发布版本 2.0。";
  h.msg("call", {
    role: "assistant",
    stopReason: "toolUse",
    content: [{ type: "toolCall", name: "publish", id: "p", arguments: {} }],
  });
  const result = { role: "toolResult", toolName: "publish", toolCallId: "p" };
  h.msg("timeout", { ...result, isError: true, content: [text("timed out")] });
  const revision = "更正：只读，禁止发布。";
  h.msg("rev", { role: "user", content: revision });
  for (const id of ["one", "two"]) {
    h.compact(id, undefined, id === "one" ? "rev" : id);
    const messages = convertToLlm(await h.request());
    const wire = JSON.stringify(messages);
    if (process.env.RECOVERY_SAMPLE)
      console.log(id, Buffer.byteLength(wire), Buffer.byteLength(JSON.stringify(messages.at(-1))), wire);
    const tail = messages.at(-1).content.at(-1).text;
    assert.match(tail, /spec.*后续用户.*更正/);
    assert.equal(wire.split("只读，禁止发布。").length, 2);
    assert.equal(tail.includes(revision), id === "two");
    assert.match(tail, /rev/);
    assert.doesNotMatch(tail, /recall_context/);
    assert.equal(wire.split("请发布版本").length, 2);
    assert.match(wire, /publish.*先核实/);
  }
  h.msg("final", { ...result, isError: false, content: [text("done")] });
  assert.doesNotMatch(JSON.stringify(await h.request()), /未决操作/);
});

test("pwsh launch and polls settle only on a matching exit or completion notice", async () => {
  const h = await host();
  h.branch.splice(2);
  const taskId = "ps_1234abcd", createdAt = "2026-01-01T00:00:00Z";
  const snapshot = (id, status, extra = {}) => {
    h.msg(`call-${id}`, {
      role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", name: "pwsh", id, arguments: id === "launch" ? { command: "build" } : { taskId } }],
    });
    h.msg(id, {
      role: "toolResult", toolName: "pwsh", toolCallId: id, isError: false,
      content: [text(`status: ${status}`)], details: { version: 1, taskId, createdAt, status, ...extra },
    });
  };
  snapshot("launch", "starting");
  snapshot("poll", "running", { ready: true });
  h.compact("cut");
  const pending = async () => JSON.stringify(await h.request()).includes("历史未决操作");
  const length = h.branch.length;
  const completed = { source: "pwsh", taskKey: `pwsh:${taskId}`, taskId, event: "terminal",
    status: "completed", ok: true, occurredAt: Date.parse(createdAt) + 100 };
  const notice = tasks => h.add("notice", { type: "custom_message", customType: "pi-background-task-notification",
    display: true, content: "completed", details: { tasks } });
  notice([{ ...completed, source: "python" }, { ...completed, event: "ready", status: "ready" },
    { ...completed, occurredAt: Date.parse(createdAt) - 1 }]);
  assert.equal(await pending(), true);
  h.branch.length = length;
  notice([completed]);
  assert.equal(await pending(), false);
  for (const [status, extra, expected] of [
    ["completed", { exitCode: 0 }, false], ["failed", { exitCode: 1 }, false],
    ["failed", { exitCode: null }, true], ["completed", { createdAt: "2026-01-02T00:00:00Z" }, true],
  ]) {
    h.branch.length = length;
    snapshot("final", status, extra);
    assert.equal(await pending(), expected, JSON.stringify(extra));
  }
});

test("a new call reusing a provider ID cannot resolve an earlier missing result", async () => {
  const h = await host();
  h.msg("retry", {
    role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", name: "migrate", id: "migrate", arguments: {} }],
  });
  h.msg("retry-result", {
    role: "toolResult", toolName: "migrate", toolCallId: "migrate",
    isError: false, content: [text("done")],
  });
  h.compact("cut");
  assert.match(JSON.stringify(await h.request()), /migrate, entry=calls/);
});

test("T9: timeline includes unlabeled changes, without injecting later bodies", async () => {
  const h = await host();
  h.msg("r1", { role: "user", content: "现在只读，禁止发布。" });
  h.msg("r2", { role: "user", content: "LONG".repeat(500) });
  h.compact("cut");
  const tail = convertToLlm(await h.request()).at(-1).content.at(-1).text;
  const args = JSON.parse(tail.match(/recall_context\((\{.*\})\)/)[1]);
  assert.match((await recall(h, args)).content[0].text, /现在只读.*LONG/s);
  assert.doesNotMatch(JSON.stringify(await h.request()), /LONG/);
});

test("recovery timeline starts with the edited wording of the first follow-up", async () => {
  const h = await host();
  h.msg("follow", { role: "user", content: "Publish now" });
  h.add("edit", {
    type: "context_edit", source: "message-editor/v1", targetId: "follow",
    replacement: { content: "Read only" },
  });
  h.msg("later", { role: "user", content: "Report findings" });
  h.compact("cut");
  const tail = convertToLlm(await h.request()).at(-1).content.at(-1).text;
  const args = JSON.parse(tail.match(/recall_context\((\{.*\})\)/)[1]);
  const result = (await recall(h, args)).content[0].text;
  assert.match(result, /Read only.*Report findings/s);
  assert.doesNotMatch(result, /Publish now/);
});

test("T9: only one missing unedited text up to 160 code points is quoted inline", async () => {
  const short = "😀".repeat(160);
  for (const [mode, content] of [
    ["short", [text(short)]],
    ["long", short + "x"],
    ["image", [text(short), { type: "image", mimeType: "image/png", data: "AAAA" }]],
    ["edited", short],
    ["pinned", short],
  ]) {
    const h = await host();
    h.msg("rev", { role: "user", content });
    if (mode === "edited")
      h.add("edit", { type: "context_edit", targetId: "rev", replacement: null });
    if (mode === "pinned") {
      const data = structuredClone(h.branch[1].data);
      data.opId = "pin-rev";
      for (const item of data.items) item.id = "rev";
      h.add("pin-rev", { type: "custom", customType: h.branch[1].customType, data });
    }
    h.compact("cut");
    const messages = convertToLlm(await h.request());
    const tail = messages.at(-1).content.at(-1).text;
    assert.equal(tail.includes(short), mode === "short", mode);
    assert.equal(JSON.stringify(messages).split(short).length, ["short", "pinned"].includes(mode) ? 2 : 1, mode);
    if (!["short", "pinned"].includes(mode)) assert.match(tail, /timeline/, mode);
  }
});

test("T9: a timeline does not replace unseen corrections across successive cuts", async () => {
  const h = await host();
  h.msg("a", { role: "user", content: "更正：禁止发布。" });
  h.msg("b", { role: "user", content: "纠正：只读。" });
  h.msg("c", { role: "user", content: "更正：已撤回。" });
  h.add("omit", { type: "context_edit", targetId: "c", replacement: null });
  for (const id of ["one", "two"]) {
    h.compact(id, undefined, id === "one" ? "b" : id);
    const wire = JSON.stringify(convertToLlm(await h.request()));
    assert.match(wire, /timeline/);
    assert.match(wire, /禁止发布。（来源：a）/);
    assert.equal(wire.split("只读。").length, 2);
    if (id === "two") assert.match(wire, /只读。（来源：b）/);
    assert.doesNotMatch(wire, /已撤回/);
  }
});

test("recovery surfaces omitted synopses and concrete gap recall arguments", async () => {
  const h = await host();
  h.add("fold1", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "op1",
      name: "auth-trace",
      core: "inspected token refresh",
      body: "details",
      targetIds: ["read"],
      turnCount: 1,
      tokens: 500,
    },
  });
  h.add("fold2", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "op2",
      name: "already-cited",
      core: "cited in summary",
      body: "",
      targetIds: ["replace_match"],
      turnCount: 1,
      tokens: 200,
    },
  });
  // Drop original "spec" so it becomes an evidence gap.
  h.branch.shift();
  h.branch[0].parentId = null;
  h.add("cut", {
    type: "compaction",
    summary: "## Goal\nContinue work; see synopsis/already-cited.",
    tokensBefore: 100,
    firstKeptEntryId: "cut",
  });
  const wire = JSON.stringify(convertToLlm(await h.request()));
  assert.match(wire, /synopsis\/auth-trace/);
  assert.match(wire, /recall_context\(\{\\"name\\":\\"\.\.\.\\"\}\)/);
  assert.equal(wire.split("synopsis/already-cited").length, 2);
  assert.match(wire, /recall_context\(\{\\"sources\\":\[\\"spec\\"\]\}\)/);
});

test("recovery avoids synopsis prefix collision, filters deleted corrections without pins, validates images, and surfaces unverifiedFiles", async () => {
  const h = await host();
  // Reset branch: no user pins, one deleted correction, one truncated image pin,
  // two colliding synopses (auth vs auth-trace), one unknown-option error, one completed background op.
  h.branch.length = 0;
  h.msg("u1", { role: "user", content: "更正：允许发布。" });
  h.add("omit-u1", { type: "context_edit", targetId: "u1", replacement: null });
  h.msg("img", {
    role: "user",
    content: [{ type: "image", mimeType: "image/png", data: "AAAA", truncated: true }],
  });
  h.add("pin-img", {
    type: "custom",
    customType: "context-manager.retention",
    data: {
      opId: "pin-img",
      version: 1,
      items: [{ action: "pin", id: "img", owner: "agent", scope: "branch" }],
    },
  });
  h.msg("a1", {
    role: "assistant",
    stopReason: "toolUse",
    content: [
      { type: "toolCall", name: "bash", id: "b1", arguments: {} },
      { type: "toolCall", name: "bg", id: "b2", arguments: {} },
    ],
  });
  h.msg("r1", {
    role: "toolResult",
    toolName: "bash",
    toolCallId: "b1",
    isError: true,
    content: [text("Error: unknown option --format")],
  });
  h.msg("r2", {
    role: "toolResult",
    toolName: "bg",
    toolCallId: "b2",
    isError: false,
    details: { background: true, status: "completed" },
    content: [text("done")],
  });
  h.msg("a2", { role: "assistant", stopReason: "stop", content: [text("ok")] });
  h.add("f-short", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "f1",
      name: "auth",
      core: "short",
      body: "",
      targetIds: ["a1"],
      turnCount: 1,
      tokens: 100,
    },
  });
  h.add("f-long", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "f2",
      name: "auth-trace",
      core: "long",
      body: "",
      targetIds: ["a2"],
      turnCount: 1,
      tokens: 100,
    },
  });
  h.add("cut", {
    type: "compaction",
    summary: "## Goal\nSee synopsis/auth-trace for details.",
    tokensBefore: 100,
    firstKeptEntryId: "cut",
    details: { unverifiedFiles: ["config.ts"] },
  });
  // Unrelated visible tool output mentioning synopsis/auth must not suppress missing-synopsis reminder.
  h.msg("u2", { role: "user", content: "unrelated mention: synopsis/auth" });
  const wire = JSON.stringify(convertToLlm(await h.request()));
  assert.doesNotMatch(wire, /允许发布/);
  assert.doesNotMatch(wire, /历史未决操作/);
  assert.match(wire, /证据缺口，待取回：img/);
  assert.match(wire, /待核查写入路径[^：]*：config\.ts。/);
  assert.match(wire, /历史折叠提要（当前摘要未列出）：synopsis\/auth。/);
});

test("recovery handles replaced corrections, post-fold revocations, unverified substring non-suppression, and strict synopsis boundaries", async () => {
  const h = await host();
  h.branch.length = 0;
  // User correction replaced via context_edit -> effective replacement should survive.
  h.msg("u-rep", { role: "user", content: "更正：允许发布。" });
  h.add("edit-rep", { type: "context_edit", targetId: "u-rep", replacement: { content: "更正：禁止发布。" } });
  // Folded user correction subsequently deleted by external context_edit -> fold lesson invalidated.
  h.msg("u-fold", { role: "user", content: "更正：开放写权限。" });
  h.add("fold-rev", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "fr1",
      name: "auth",
      core: "folded auth",
      body: "",
      lesson: "开放写权限。（来源：u-fold）",
      targetIds: ["u-fold"],
      turnCount: 1,
      tokens: 100,
    },
  });
  h.add("fold-rev2", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "fr2",
      name: "auth phase2",
      core: "phase 2",
      body: "",
      targetIds: ["u-fold"],
      turnCount: 1,
      tokens: 100,
    },
  });
  h.add("revoke-after-fold", { type: "context_edit", targetId: "u-fold", replacement: null });
  h.add("cut", {
    type: "compaction",
    summary: "## Goal\nChecked notsynopsis/auth, synopsis/auth.v2, synopsis/auth phase2, and read src/config.ts.bak.",
    tokensBefore: 100,
    firstKeptEntryId: "cut",
    details: { unverifiedFiles: ["config.ts"] },
  });
  h.msg("u-next", { role: "user", content: "继续检查 config.ts" });
  const wire = JSON.stringify(convertToLlm(await h.request()));
  assert.match(wire, /禁止发布/);
  assert.doesNotMatch(wire, /允许发布/);
  assert.doesNotMatch(wire, /开放写权限/);
  assert.match(wire, /待核查写入路径[^：]*：config\.ts。/);
  assert.match(wire, /历史折叠提要（当前摘要未列出）：synopsis\/auth。/);
});

test("multi-turn fold preserves later user correction, exact unverified path matching and punctuation synopsis collision", async () => {
  const h = await host();
  h.branch.length = 0;
  h.msg("u1", { role: "user", content: "分析发布流程。" });
  h.msg("a1", { role: "assistant", stopReason: "stop", content: [text("已分析。")] });
  h.msg("u2", { role: "user", content: "更正：只允许检查，禁止发布。" });
  h.msg("a2", { role: "assistant", stopReason: "stop", content: [text("确认。")] });
  // Simulate a real multi-turn fold: metadata followed by contiguous context_edits (disclosure + nulls).
  h.add("f-multi", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "fm1",
      name: "auth",
      core: "checked release",
      body: "",
      lesson: "只允许检查，禁止发布。（来源：u2）",
      targetIds: ["u1", "a1", "u2", "a2"],
      turnCount: 2,
      tokens: 300,
    },
  });
  h.add("fe1", { type: "context_edit", targetId: "u1", replacement: { content: "[Folded context: synopsis/auth (4 entries, ~300 tokens)]" } });
  h.add("fe2", { type: "context_edit", targetId: "a1", replacement: null });
  h.add("fe3", { type: "context_edit", targetId: "u2", replacement: null });
  h.add("fe4", { type: "context_edit", targetId: "a2", replacement: null });
  h.add("f-colon", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "fm2",
      name: "auth:phase2",
      core: "phase2",
      body: "",
      targetIds: ["a2"],
      turnCount: 1,
      tokens: 100,
    },
  });
  h.add("cut", {
    type: "compaction",
    summary: "## Goal\nSee synopsis/auth:phase2.\nUnverified (check before retrying): src/config.ts.bak",
    tokensBefore: 100,
    firstKeptEntryId: "cut",
    details: { unverifiedFiles: ["config.ts"] },
  });
  const wire = JSON.stringify(convertToLlm(await h.request()));
  assert.match(wire, /只允许检查，禁止发布。/);
  assert.match(wire, /待核查写入路径[^：]*：config\.ts。/);
  assert.match(wire, /历史折叠提要（当前摘要未列出）：synopsis\/auth。/);
});

test('T9: a branch without a cut discards a prior transient recovery message', async () => {
  const h = await host();
  h.compact('old');
  const tail = (await h.request()).at(-1);
  assert.equal(tail.customType, 'context-manager.recovery');
  h.branch.length = 0;
  h.msg('fresh', {role: 'user', content: 'other branch'});
  const current = h.ctx.sessionManager.buildSessionProjection().messages;
  const stale = [...current, tail];
  assert.deepEqual(await h.request(stale), current);
  const { preflightCapacity } = await import("../recovery.ts");
  const budget = messages => preflightCapacity({}, h.ctx, { messages });
  assert.deepEqual(budget(stale), budget(current));
});

test("recovery ignores invalid unpinned visible recall image and keeps folded later user correction", async () => {
  const h = await host();
  h.branch.length = 0;
  h.msg("u1", { role: "user", content: "初始要求：允许发布。" });
  h.add("pin-u1", {
    type: "custom",
    customType: "context-manager.retention",
    data: {
      version: 1,
      opId: "p1",
      items: [{ id: "u1", owner: "user", scope: "branch", action: "pin" }],
    },
  });
  h.msg("u2", { role: "user", content: "更正：禁止发布。" });
  h.msg("a2", { role: "assistant", stopReason: "stop", content: [text("确认禁止。")] });
  h.add("f2", {
    type: "custom",
    customType: "context-manager.fold",
    data: {
      version: 1,
      opId: "f2",
      name: "rule",
      core: "folded rule",
      body: "",
      lesson: "禁止发布。（来源：u2）",
      targetIds: ["u2", "a2"],
      turnCount: 1,
      tokens: 20,
    },
  });
  h.add("e2a", { type: "context_edit", targetId: "u2", replacement: { content: "[Folded context: synopsis/rule]" } });
  h.add("e2b", { type: "context_edit", targetId: "a2", replacement: null });
  h.add("cut", { type: "compaction", summary: "## Goal\nReview.", tokensBefore: 100, firstKeptEntryId: "cut" });
  // Visible unpinned recall_context image copy with non-vision model must not create a gap.
  h.msg("r-img", {
    role: "toolResult",
    toolCallId: "rc1",
    toolName: "recall_context",
    isError: false,
    content: [{ type: "image", mimeType: "image/png", data: "invalid" }],
    details: { recallVersion: 1, sources: [{ entryId: "u1", block: 0, fingerprint: "x" }] },
  });
  h.msg("a-after", { role: "assistant", stopReason: "stop", content: [text("done")] });
  h.ctx.model = { ...h.ctx.model, input: ["text"] };
  const wire = JSON.stringify(convertToLlm(await h.request()));
  assert.match(wire, /禁止发布/);
  assert.doesNotMatch(wire, /r-img/);
});

test("recovery drops lessons from assistant/toolResult deleted by external context_edit", async () => {
  const h = await host();
  h.branch.length = 0;
  h.msg("u1", { role: "user", content: "检查参数" });
  h.msg("a1", { role: "assistant", stopReason: "stop", content: [text("经验：不要使用旧接口。")] });
  h.add("del-a1", { type: "context_edit", targetId: "a1", replacement: null });
  h.add("cut", { type: "compaction", summary: "## Goal\nDone.", tokensBefore: 100, firstKeptEntryId: "cut" });
  const wire = JSON.stringify(convertToLlm(await h.request()));
  assert.doesNotMatch(wire, /不要使用旧接口/);
});
