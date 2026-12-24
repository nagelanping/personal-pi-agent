import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import plugin from "./index.ts";
import { capability, save, source, targets, unchanged } from "./model.ts";

const text = (text) => ({ type: "text", text });
const user = (content) => ({ role: "user", content, timestamp: 1 });
const reply = (...content) => ({
  role: "assistant",
  content,
  stopReason: "stop",
  timestamp: 2,
  api: "mock",
  model: "mock",
  provider: "mock",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
});
const thought = { type: "thinking", thinking: "private" };
const image = { type: "image", data: "AA==", mimeType: "image/png" };

// Only the test host owns this isolated SDK manager. Simulate the proposed
// provenance field on projection copies, never on SDK-owned entries.
function host(sm = SessionManager.inMemory()) {
  const owned = new Set();
  const ctx = {
    sm,
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    calls: 0,
    sessionManager: {
      getSessionId: () => ctx.sm.getSessionId(),
      getSessionFile: () => ctx.sm.getSessionFile(),
      getLeafId: () => ctx.sm.getLeafId(),
      buildSessionProjection() {
        const p = structuredClone(ctx.sm.buildSessionProjection());
        for (const { sourceEntry: e } of p.entries) if (owned.has(e.id)) e.source = source;
        return p;
      },
    },
    messageEditorV1: {
      protocol: "atomic-context-edit/v1",
      async commit({ expected, edit }) {
        ctx.calls++;
        await ctx.beforeWrite?.();
        if (!unchanged(ctx, expected) || expected.targetId !== edit.targetId || edit.source !== source)
          return "conflict";
        if (ctx.fail) return "failed";
        owned.add(ctx.sm.appendContextEdit(edit.targetId, edit.replacement));
        if (ctx.reload) return "reload";
        ctx.chat = ctx.sm.buildSessionProjection().messages;
        return "saved";
      },
    },
  };
  return ctx;
}

const commit = (ctx, row, value) => save(ctx, capability(ctx), row, value);

test("SDK session: literal edits reach mock stream, survive reopen, branch and restore", async () => {
  const dir = mkdtempSync(`${import.meta.dirname}/.session-`);
  try {
    const sm = SessionManager.create(dir, dir),
      ctx = host(sm);
    const first = sm.appendMessage(user("same"));
    const second = sm.appendMessage(user([image, text("same"), image]));
    sm.appendMessage(reply(thought, text("before")));
    const tail = sm.appendMessage(user("after"));
    const literal = "  /test @file {{var}}  \n";
    const requests = [];
    const agent = new Agent({
      initialState: { model: { id: "mock", provider: "mock", api: "mock" } },
      convertToLlm,
      streamFn(_, request) {
        requests.push(request.messages);
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message: reply(text("ok")) });
        stream.end();
        return stream;
      },
    });
    assert.equal(await commit(ctx, targets(ctx)[1], literal), "saved");
    assert.equal(await commit(ctx, targets(ctx)[2], "updated"), "saved");
    assert.equal(requests.length, 0);
    const file = sm.getSessionFile();
    ctx.sm = SessionManager.open(file, dir);
    assert.deepEqual(ctx.chat, ctx.sm.buildSessionProjection().messages);
    assert.equal(targets(ctx)[1].text, literal);
    agent.state.messages = ctx.sm.buildSessionContext().messages;
    await agent.prompt("next");
    assert.equal(requests.length, 1);
    const sent = requests[0].filter((m) => m.role !== "system");
    assert.deepEqual(sent.slice(0, 4), [
      user("same"),
      user([image, text(literal), image]),
      reply(thought, text("updated")),
      user("after"),
    ]);
    const leaf = ctx.sm.getLeafId();
    ctx.sm.branch(tail);
    assert.equal(targets(ctx)[1].text, "same");
    ctx.sm = SessionManager.open(file, dir);
    assert.equal(ctx.sm.getLeafId(), leaf);
    assert.equal(targets(ctx)[1].text, literal);
    assert.equal(await commit(ctx, targets(ctx)[1], "again"), "saved");
    const row = targets(ctx)[1];
    assert.equal(row.original, "same");
    assert.equal(await commit(ctx, row, row.original), "saved");
    assert.equal(targets(ctx)[1].text, "same");
    assert.ok(targets(ctx)[1].revisionId);
    const edited = new Set(
      ctx.sm
        .getBranch()
        .filter((e) => e.type === "context_edit")
        .map((e) => e.targetId),
    );
    assert.ok(edited.has(second) && !edited.has(first));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("projection filters and latest unknown edits", async () => {
  const ctx = host(),
    sm = ctx.sm;
  sm.appendMessage(user("compacted"));
  const id = sm.appendMessage(user("shown"));
  sm.appendCompaction("summary", id, 9);
  sm.appendContextEdit(sm.appendMessage(user("removed")), null);
  sm.appendMessage(user([image]));
  sm.appendMessage(user([text("a"), text("b")]));
  sm.appendMessage(reply(thought));
  sm.appendMessage(reply({ type: "toolCall" }, text("tool")));
  sm.appendMessage({ ...reply(text("partial")), stopReason: "length" });
  sm.appendMessage({ role: "toolResult", content: [text("result")] });
  sm.appendMessage(reply({ ...text("signed"), textSignature: "opaque" }));
  sm.appendMessage(reply(thought, text("ok")));
  await commit(ctx, targets(ctx)[0], "own");
  sm.appendContextEdit(id, { content: "external" });
  const rows = targets(ctx);
  assert.deepEqual(
    rows.map((t) => t.text),
    ["external", "signed", "ok"],
  );
  for (const row of rows.slice(0, 2)) {
    assert.ok(row.readonlyReason);
    assert.equal(await commit(ctx, row, "attempt"), "conflict");
  }
  assert.equal(ctx.calls, 1);
});

test("no-op, validation, conflict before and during commit", async () => {
  const ctx = host();
  ctx.sm.appendMessage(user("original"));
  const [row] = targets(ctx);
  assert.equal(await commit(ctx, row, "  "), "invalid");
  assert.equal(await commit(ctx, row, "original"), "same");
  assert.equal(await commit(ctx, { ...row, revisionId: "other" }, "new"), "conflict");
  ctx.isIdle = () => false;
  assert.equal(await commit(ctx, row, "new"), "conflict");
  ctx.isIdle = () => true;
  ctx.sm.appendMessage(user("after"));
  assert.equal(await commit(ctx, row, "new"), "conflict");
  assert.equal(ctx.calls, 0);
  const old = ctx.sm;
  ctx.beforeWrite = () => {
    ctx.sm = SessionManager.inMemory();
  };
  assert.equal(await commit(ctx, targets(ctx)[0], "new"), "conflict");
  assert.equal(old.getEntries().length, 2);
  assert.equal(ctx.sm.getEntries().length, 0);
});

function terminal(ctx) {
  let command;
  plugin({
    registerCommand(name, options) {
      assert.equal(name, "edit");
      command = options.handler;
    },
  });
  const frames = [],
    notices = [];
  let scripts;
  ctx.ui = {
    notify(message) {
      notices.push(message);
    },
    custom(factory, options) {
      assert.ok(options.overlay);
      const tui = { terminal: { rows: 22, columns: 80 }, requestRender() {} };
      let done = false,
        value;
      const view = factory(tui, { fg: (_, s) => s }, getKeybindings(), (result) => {
        done = true;
        value = result;
      });
      view.focused = true;
      for (const key of scripts.shift()) {
        frames.push(view.render(80).join("\n"));
        view.handleInput(key);
        if (done) break;
      }
      assert.ok(done);
      return value;
    },
  };
  return {
    frames,
    notices,
    async run(...keys) {
      scripts = keys;
      await command("", ctx);
      assert.ok(!notices.some((s) => s.includes("无法读取")));
      assert.equal(scripts.length, 0);
    },
  };
}
const esc = "\x1b",
  enter = "\r";
test("TUI read-only: no editor, controls escaped, no hidden blocks", async () => {
  const ctx = host();
  ctx.sm.appendMessage(reply(thought, text("正文\x1b[30m")));
  delete ctx.messageEditorV1;
  const ui = terminal(ctx);
  await ui.run([enter, "R", esc]);
  assert.match(ui.frames[0], /只读预览/);
  assert.doesNotMatch(ui.frames.join(""), /private|\x1b/);
  assert.ok(ui.frames[0].split("\n").every((s) => visibleWidth(s) <= 80));
  assert.equal(ctx.calls, 0);
});
test("TUI edit/cancel, retain failed draft, confirm original and warn on refresh failure", async () => {
  const ctx = host();
  ctx.sm.appendMessage(user("base"));
  const ui = terminal(ctx);
  await ui.run([enter], ["X", esc]);
  assert.equal(ctx.calls, 0);
  ctx.fail = true;
  await ui.run([enter], ["X", enter]);
  assert.match(ui.notices.at(-1), /写入失败/);
  ctx.fail = false;
  await ui.run(["d"], [enter]);
  assert.equal(targets(ctx)[0].text, "baseX");
  await ui.run(["R", esc]);
  assert.match(ui.frames.at(-1), /首次原文/);
  assert.equal(ctx.calls, 2);
  ctx.reload = true;
  await ui.run(["r", enter]);
  assert.equal(targets(ctx)[0].text, "base");
  assert.equal(ctx.calls, 3);
  assert.equal(ui.notices.at(-1), "已保存，需重新加载");
});

test("TUI retains conflicted edit against latest preview, never retries unknown outcomes", async () => {
  const ctx = host();
  ctx.sm.appendMessage(user("first"));
  const ui = terminal(ctx);
  ctx.beforeWrite = () => ctx.sm.appendMessage(user("tail"));
  await ui.run([enter], ["!", enter]);
  assert.match(ui.notices.at(-1), /冲突/);
  assert.equal(targets(ctx)[0].text, "first");
  ctx.beforeWrite = () => {
    throw Error("outcome unavailable");
  };
  await ui.run(["\x1b[A", "d"], [enter]);
  assert.match(ui.frames.at(-1), /first!/);
  assert.equal(ctx.calls, 2);
  assert.match(ui.notices.at(-1), /结果未知/);
});
