import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, convertToLlm } from "@earendil-works/pi-coding-agent";
import { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import plugin from "./index.ts";
import { source, targets } from "./model.ts";
import { bindDisplayHook, canSave, commit, unbindDisplayHook } from "./runtime.ts";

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

function withTempSession(fn) {
  const dir = mkdtempSync(join(import.meta.dirname, ".session-"));
  const sm = SessionManager.create(dir, dir);
  const ctx = {
    sm,
    mode: "tui",
    hasUI: true,
    stale: false,
    cancelNav: false,
    throwNav: false,
    labelNav: undefined,
    navigated: [],
    isIdle: () => true,
    hasPendingMessages: () => false,
    get sessionManager() {
      if (ctx.stale) throw Error("stale ctx");
      return ctx.sm;
    },
    async navigateTree(targetId) {
      ctx.navigated.push({ from: ctx.sm.getLeafId(), to: targetId });
      if (ctx.throwNav) throw Error("nav failed");
      if (ctx.cancelNav) return { cancelled: true };
      ctx.sm.branch(targetId);
      if (ctx.labelNav) ctx.sm.appendLabelChange(targetId, ctx.labelNav);
      ctx.chat = ctx.sm.buildSessionProjection().messages;
      return { cancelled: false };
    },
  };
  return Promise.resolve()
    .then(() => fn(ctx, dir))
    .finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
}

test("SDK session: literal edits reach mock stream, survive reopen, branch and restore", () =>
  withTempSession(async (ctx, dir) => {
    const sm = ctx.sm;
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
  }));

test("Codex replay freezes only the retained prefix on the checkpoint branch", () =>
  withTempSession(async (ctx) => {
    const sm = ctx.sm;
    const id = sm.appendMessage(user("old"));
    assert.equal(await commit(ctx, targets(ctx)[0], "corrected"), "saved");
    const before = sm.getLeafId();
    sm.appendCompaction("portable summary", id, 9, {
      strategy: "openai-responses-compaction-v2",
      compactedWindow: [{ type: "compaction", encrypted_content: "fixture" }],
    }, true);
    sm.appendMessage(user("tail"));
    const [prefix, tail] = targets(ctx);
    assert.match(prefix.readonlyReason, /Codex/);
    assert.equal(await commit(ctx, prefix, "old"), "conflict");
    assert.equal(await commit(ctx, tail, "new tail"), "saved");
    const owner = Symbol();
    bindDisplayHook(owner, ctx);
    try {
      assert.equal(sm.buildContextEntries().find(e => e.id === id).message.content, "corrected");
    } finally {
      unbindDisplayHook(owner);
    }
    sm.branch(before);
    assert.equal(await commit(ctx, targets(ctx)[0], "branch edit"), "saved");
  }));

test("projection filters and latest unknown edits", () =>
  withTempSession(async (ctx) => {
    const sm = ctx.sm;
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
    sm.appendMessage(reply({ ...text("undef-sig"), textSignature: undefined }));
    sm.appendMessage(reply(thought, text("ok")));
    assert.equal(await commit(ctx, targets(ctx)[0], "own"), "saved");
    sm.appendContextEdit(id, { content: "external" });
    const rows = targets(ctx);
    assert.deepEqual(
      rows.map((t) => t.text),
      ["external", "signed", "undef-sig", "ok"],
    );
    assert.equal(rows[2].readonlyReason, undefined);
    for (const row of rows.slice(0, 2)) {
      assert.ok(row.readonlyReason);
      assert.equal(await commit(ctx, row, "attempt"), "conflict");
    }
    assert.equal(ctx.navigated.length, 1);
  }));

test("commit guards: validation, no-op, disk conflict, stale ctx, nav fallback, --no-session", () =>
  withTempSession(async (ctx, dir) => {
    const u1 = ctx.sm.appendMessage(user("original"));
    ctx.sm.appendMessage(reply(thought, text("world")));
    const [row] = targets(ctx);
    assert.equal(await commit(ctx, row, "  "), "invalid");
    assert.equal(await commit(ctx, row, "original"), "same");
    assert.equal(await commit(ctx, { ...row, revisionId: "other" }, "new"), "conflict");
    ctx.isIdle = () => false;
    assert.equal(await commit(ctx, row, "new"), "conflict");
    ctx.isIdle = () => true;

    // Normal save persists source: "message-editor/v1" and navigates from pre-edit leaf to editId.
    const preLeaf = ctx.sm.getLeafId();
    assert.equal(await commit(ctx, row, "edited"), "saved");
    assert.equal(ctx.navigated[0].from, preLeaf);
    assert.equal(ctx.navigated[0].to, ctx.sm.getLeafId());
    const persisted = JSON.parse(readFileSync(ctx.sm.getSessionFile(), "utf8").trim().split(/\r?\n/).at(-1));
    assert.equal(persisted.type, "context_edit");
    assert.equal(persisted.targetId, u1);
    assert.equal(persisted.source, source);
    assert.deepEqual(persisted.replacement, { content: "edited" });

    // CRLF session file on Windows still passes matchesDisk, and label appended by session_before_tree counts as saved.
    const crlf = readFileSync(ctx.sm.getSessionFile(), "utf8").replace(/\r?\n/g, "\r\n");
    writeFileSync(ctx.sm.getSessionFile(), crlf, "utf8");
    ctx.labelNav = "tagged";
    assert.equal(await commit(ctx, targets(ctx)[0], "edited-crlf"), "saved");
    ctx.labelNav = undefined;

    // Cancelled or throwing navigateTree restores leafId to persisted edit and returns "reload".
    ctx.cancelNav = true;
    assert.equal(await commit(ctx, targets(ctx)[1], "world2"), "reload");
    assert.equal(targets(ctx)[1].text, "world2");
    assert.equal(ctx.sm.getLeafId(), ctx.navigated.at(-1).to);
    ctx.cancelNav = false;

    ctx.throwNav = true;
    assert.equal(await commit(ctx, targets(ctx)[1], "world3"), "reload");
    assert.equal(targets(ctx)[1].text, "world3");
    assert.equal(ctx.sm.getLeafId(), ctx.navigated.at(-1).to);
    ctx.throwNav = false;

    // External disk write causes conflict without writing.
    SessionManager.open(ctx.sm.getSessionFile(), dir).appendSessionInfo("external");
    const staleBytes = readFileSync(ctx.sm.getSessionFile());
    assert.equal(await commit(ctx, targets(ctx)[0], "blocked"), "conflict");
    assert.deepEqual(readFileSync(ctx.sm.getSessionFile()), staleBytes);

    // Stale ctx returns conflict.
    const snapshot = targets(ctx)[0];
    ctx.stale = true;
    assert.equal(await commit(ctx, snapshot, "nope"), "conflict");
    ctx.stale = false;

    // --no-session (in-memory) is read-only.
    const memCtx = { ...ctx, sessionManager: SessionManager.inMemory() };
    assert.equal(canSave(memCtx), false);
  }));

function terminal(ctx, size = { rows: 22, columns: 80 }) {
  let command;
  const listeners = new Map();
  plugin({
    on(event, handler) {
      listeners.set(event, handler);
    },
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
      const tui = { terminal: size, requestRender() {} };
      let done = false,
        value;
      const view = factory(tui, { fg: (_, s) => s }, getKeybindings(), (result) => {
        done = true;
        value = result;
      });
      view.focused = true;
      for (const key of scripts.shift()) {
        frames.push(view.render(size.columns).join("\n"));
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
    shutdown(reason = "quit") {
      listeners.get("session_shutdown")?.({ type: "session_shutdown", reason });
    },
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

test("TUI read-only (--no-session): no editor, controls escaped, no hidden blocks", async () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage(user("plain"));
  sm.appendMessage(reply(thought, text("正文\x1b[30m")));
  const ctx = {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: sm,
  };
  const ui = terminal(ctx);
  try {
    // Defaults to the last non-readonly target ("plain"), then arrows down to the control-char reply.
    await ui.run([enter, "R", "\x1b[B", esc]);
    assert.match(ui.frames[0], /只读预览/);
    assert.match(ui.frames[0], /--no-session/);
    assert.match(ui.frames.at(-1), /含制表符或控制字符/);
    assert.doesNotMatch(ui.frames.join(""), /private|\x1b/);
    assert.ok(ui.frames.every((f) => f.split("\n").every((s) => visibleWidth(s) <= 80)));
  } finally {
    ui.shutdown();
  }
});

test("TUI edit/cancel, retain draft across conflict/unknown, confirm original and warn on reload", () =>
  withTempSession(async (ctx, dir) => {
    ctx.sm.appendMessage(user("base"));
    const ui = terminal(ctx);
    try {
      // Cancel does not write.
      await ui.run([enter], ["X", esc]);
      assert.equal(ctx.navigated.length, 0);

      // Simulate unknown write failure -> draft retained and reopened via `d`.
      const origAppend = ctx.sm._appendEntry;
      ctx.sm._appendEntry = () => {
        throw Error("disk error");
      };
      await ui.run([enter], ["X", enter]);
      delete ctx.sm._appendEntry;
      assert.match(ui.notices.at(-1), /结果未知/);
      assert.equal(targets(ctx)[0].text, "base");

      // Reopen draft via `d` (or `D`) and save cleanly.
      await ui.run(["D"], [enter]);
      assert.equal(targets(ctx)[0].text, "baseX");
      assert.equal(ctx.navigated.length, 1);

      // Preview original via `R` without restoring.
      await ui.run(["R", esc]);
      assert.match(ui.frames.at(-1), /首次原文/);
      assert.equal(ctx.navigated.length, 1);

      // Confirm restore when navigateTree fails -> returns "reload" warning without losing persisted edit.
      ctx.throwNav = true;
      await ui.run(["r", enter]);
      ctx.throwNav = false;
      assert.equal(targets(ctx)[0].text, "base");
      assert.equal(ui.notices.at(-1), "已保存，需重新加载");

      // External conflict retains draft against latest preview without mutating disk.
      SessionManager.open(ctx.sm.getSessionFile(), dir).appendSessionInfo("external");
      await ui.run([enter], ["!", enter]);
      assert.match(ui.notices.at(-1), /冲突/);

      // Failed restore must NOT overwrite the retained edit draft.
      ctx.sm = SessionManager.open(ctx.sm.getSessionFile(), dir);
      await commit(ctx, targets(ctx)[0], "changed");
      await ui.run([enter], ["?", enter]); // save "changed?" -> wait, no conflict yet
      assert.equal(targets(ctx)[0].text, "changed?");
      // Create a conflict draft "changed?draft"
      SessionManager.open(ctx.sm.getSessionFile(), dir).appendSessionInfo("ext2");
      await ui.run([enter], ["draft", enter]);
      assert.match(ui.notices.at(-1), /冲突/);
      // Now attempt restore while still conflicted -> draft must remain "changed?draft".
      await ui.run(["R", enter]);
      assert.match(ui.notices.at(-1), /冲突/);
      assert.doesNotMatch(ui.notices.at(-1), /按 d/);
      // Re-sync session and verify `d` still opens "changed?draft".
      ctx.sm = SessionManager.open(ctx.sm.getSessionFile(), dir);
      await ui.run(["d"], [enter]);
      assert.equal(targets(ctx)[0].text, "changed?draft");

      // Opening a retained draft that matches current text ("same") clears the stale draft.
      SessionManager.open(ctx.sm.getSessionFile(), dir).appendSessionInfo("ext3");
      await ui.run([enter], ["!", enter]);
      assert.match(ui.notices.at(-1), /冲突/);
      ctx.sm = SessionManager.open(ctx.sm.getSessionFile(), dir);
      assert.equal(await commit(ctx, targets(ctx)[0], "changed?draft!"), "saved");
      await ui.run(["d"], [enter]);
      assert.equal(ui.notices.at(-1), "正文未变");
      await ui.run([esc]);
      assert.doesNotMatch(ui.frames.at(-1), /打开保留稿/);
    } finally {
      ui.shutdown();
    }
  }));

test("TUI editor supports Ctrl+J newline, backslash+Enter, split bracketed paste, and short viewport", () =>
  withTempSession(async (ctx) => {
    const emoji = "a".repeat(159) + "😀" + "z";
    ctx.sm.appendMessage(user(emoji));
    const ui = terminal(ctx, { rows: 5, columns: 40 });
    try {
      // Short terminal never exceeds viewport rows, and snippet does not produce a lone surrogate.
      await ui.run([esc]);
      assert.ok(ui.frames[0].split("\n").length <= 5);
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(ui.frames[0]));
    } finally {
      ui.shutdown();
    }

    ctx.sm.appendMessage(user("line1"));
    const ui2 = terminal(ctx);
    try {
      // Ctrl+J (`\n`), `\` + Enter, and split bracketed paste chunks (including lone `\r` and `\x1b`)
      // must all stay inside the editor until the final Enter submits.
      await ui2.run(
        [enter],
        [
          "\n",
          "line2\\",
          enter,
          "line3",
          "\x1b[200~",
          "P1",
          "\r",
          "P2",
          "\x1b[201~",
          enter,
        ],
      );
      assert.equal(targets(ctx)[1].text, "line1\nline2\nline3P1\nP2");
      // Existing Markdown and pasted text may themselves document Pi's paste markers.
      const original = "示例 [paste #1] ";
      const first = "[paste #2]" + "a".repeat(1001);
      const second = "行\r\n".repeat(12);
      ctx.sm.appendMessage(user(original));
      await ui2.run([enter], [
        `\x1b[200~${first}\x1b[201~`,
        `\x1b[200~${second}\x1b[201~`,
        enter,
      ]);
      assert.equal(targets(ctx)[2].text, original + first + second.replaceAll("\r\n", "\n"));
    } finally {
      ui2.shutdown();
    }
  }));

test("display hook isolates non-TUI SessionManagers, resists rearm hijacking, and restores on unload", () => {
  const originalFn = SessionManager.prototype.buildContextEntries;
  const sm = SessionManager.inMemory();
  const u1 = sm.appendMessage(user("raw-user"));
  const u2 = sm.appendMessage(user("foreign-user"));
  sm.appendContextEdit(u2, { content: "foreign-replacement" });
  const tagEdit = (mgr, id, content) => {
    const origAppend = mgr._appendEntry;
    mgr._appendEntry = function (entry) {
      if (entry.type === "context_edit") entry.source = source;
      return origAppend.call(this, entry);
    };
    try {
      mgr.appendContextEdit(id, { content });
    } finally {
      delete mgr._appendEntry;
    }
  };
  tagEdit(sm, u1, "edited-user");

  // Another SessionManager in the same process (e.g. a non-TUI subagent) with owned edits.
  const subSm = SessionManager.inMemory();
  const su1 = subSm.appendMessage(user("sub-raw"));
  tagEdit(subSm, su1, "sub-edited");

  const tuiCtx = { hasUI: true, mode: "tui", sessionManager: sm };
  const subCtx = { hasUI: false, mode: "print", sessionManager: subSm };
  const owner1 = Symbol("owner1");
  const owner2 = Symbol("owner2");
  const subOwner = Symbol("sub");

  try {
    assert.equal(sm.buildContextEntries().find((e) => e.id === u1).message.content, "raw-user");

    // 1. Active TUI session transforms its own SessionManager, but NOT non-TUI subagent SessionManagers.
    bindDisplayHook(owner1, tuiCtx);
    const wrappedFn = SessionManager.prototype.buildContextEntries;
    assert.notEqual(wrappedFn, originalFn);
    assert.equal(sm.buildContextEntries().find((e) => e.id === u1).message.content, "edited-user");
    assert.equal(sm.buildContextEntries().find((e) => e.id === u2).message.content, "foreign-user");
    assert.equal(subSm.buildContextEntries().find((e) => e.id === su1).message.content, "sub-raw");
    assert.equal(sm.getEntries().find((e) => e.id === u1).message.content, "raw-user");

    // 2. Non-TUI subagent during rearm window (reload/resume) must NOT steal rearm from the incoming TUI session.
    unbindDisplayHook(owner1, "reload");
    assert.equal(SessionManager.prototype.buildContextEntries, originalFn);
    bindDisplayHook(subOwner);
    bindDisplayHook(subOwner, subCtx);
    unbindDisplayHook(subOwner, "quit");
    // Incoming TUI session still re-arms before session_start!
    bindDisplayHook(owner2);
    assert.equal(SessionManager.prototype.buildContextEntries, wrappedFn);
    assert.equal(sm.buildContextEntries().find((e) => e.id === u1).message.content, "edited-user");
    bindDisplayHook(owner2, tuiCtx);
    assert.equal(SessionManager.prototype.buildContextEntries, wrappedFn);
    assert.equal(subSm.buildContextEntries().find((e) => e.id === su1).message.content, "sub-raw");

    // 3. Uninstall + reload restores original prototype method completely.
    unbindDisplayHook(owner2, "reload");
    assert.equal(SessionManager.prototype.buildContextEntries, originalFn);
    assert.equal(sm.buildContextEntries().find((e) => e.id === u1).message.content, "raw-user");
  } finally {
    unbindDisplayHook(owner1, "quit");
    unbindDisplayHook(owner2, "quit");
    unbindDisplayHook(subOwner, "quit");
    assert.equal(SessionManager.prototype.buildContextEntries, originalFn);
  }
});

test("commit verifies persisted revision and restores the append hook on failure", () =>
  withTempSession(async (ctx) => {
    const { sm } = ctx;
    const leaf = sm.appendMessage(user("original"));
    const row = targets(ctx)[0];
    const bytes = readFileSync(sm.getSessionFile());
    sm._persist = () => { throw Error("disk full"); };
    assert.equal(await commit(ctx, row, "failed"), "unknown");
    assert.equal(sm.getLeafId(), leaf);
    assert.equal(Object.hasOwn(sm, "_appendEntry"), false);
    sm._persist = () => {};
    assert.equal(await commit(ctx, row, "not persisted"), "unknown");
    assert.equal(ctx.navigated.length, 0);
    assert.deepEqual(readFileSync(sm.getSessionFile()), bytes);
    assert.equal(await commit(ctx, targets(ctx)[0], "retry"), "conflict");
  }));

test("navigation fallback never counts as synchronization or acts on a replaced session", () =>
  withTempSession(async (ctx) => {
    const { sm } = ctx;
    sm.appendMessage(user("base"));
    ctx.navigateTree = async () => ({ cancelled: false });
    assert.equal(await commit(ctx, targets(ctx)[0], "first"), "reload");
    const first = sm.getLeafId();
    assert.equal(targets(ctx)[0].text, "first");
    ctx.navigateTree = async () => {
      ctx.stale = true;
      throw Error("runtime replaced");
    };
    assert.equal(await commit(ctx, targets(ctx)[0], "second"), "reload");
    assert.equal(sm.getLeafId(), first);
    assert.equal(sm.getEntries().at(-1).replacement.content, "second");
  }));

test("display ownership ends per manager and resume only covers its destination", () =>
  withTempSession(async (ctx, dir) => {
    const { sm } = ctx;
    sm.appendMessage(user("raw"));
    assert.equal(await commit(ctx, targets(ctx)[0], "edited"), "saved");
    const other = SessionManager.open(sm.getSessionFile(), dir);
    const content = (manager) => manager.buildContextEntries()[0].message.content;
    const a = Symbol(), b = Symbol();
    const original = SessionManager.prototype.buildContextEntries;
    try {
      bindDisplayHook(a, ctx);
      bindDisplayHook(b, { ...ctx, sessionManager: other });
      unbindDisplayHook(a, "quit");
      assert.equal(content(sm), "raw");
      assert.equal(content(other), "edited");
      unbindDisplayHook(b, "reload");
      bindDisplayHook(a);
      assert.equal(content(sm), "raw");
      assert.equal(content(other), "edited");
      bindDisplayHook(a, ctx);
      unbindDisplayHook(a, "resume", "different.jsonl");
      bindDisplayHook(b);
      assert.equal(content(sm), "raw");
      assert.equal(content(other), "raw");
    } finally {
      unbindDisplayHook(a);
      unbindDisplayHook(b);
      assert.equal(SessionManager.prototype.buildContextEntries, original);
    }
  }));
