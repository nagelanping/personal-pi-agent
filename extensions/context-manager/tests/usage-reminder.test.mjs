import assert from "node:assert/strict";
import test from "node:test";
import { registerUsageReminders, USAGE_REMINDER } from "../usage-reminder.ts";
import { foldableTurns } from "../fold.ts";
import { toolGroups } from "../groups.ts";
import { hostModuleURL } from "./pi-test-host.mjs";

const { buildSessionProjection, SessionManager } = await import(hostModuleURL("core/session-manager.js"));
function hooks(appendEntry = assert.fail) {
  const events = {};
  registerUsageReminders({ appendEntry, on(name, fn) { events[name] = fn; } });
  return events;
}
const ctx = (branch, tokens, contextWindow = 1_000_000) => ({
  sessionManager: { getBranch: () => branch },
  getContextUsage: () => ({ tokens, contextWindow }),
});
const completed = { entries: [], outcome: "completed" };

test("notify at most once per threshold on this branch, preserving boundary proposals and natural scheduling", () => {
  const { turn_end, before_agent_start } = hooks();
  const branch = [];
  const pending = { type: "custom", customType: "other" };
  for (const n of [null, NaN, Infinity, 0, 199999]) {
    assert.equal(turn_end(completed, ctx(branch, n)), undefined);
  }
  for (const n of [200000, 400000, 600000, 800000]) {
    const context = ctx(branch, n);
    const result = turn_end({ ...completed, entries: [pending] }, context);
    assert.equal(result.continue, undefined);
    assert.equal(result.entries.length, 2);
    const [other, message] = result.entries;
    assert.equal(other, pending);
    assert.equal(message.type, "custom_message");
    assert.equal(message.display, false);
    assert.equal(message.customType, USAGE_REMINDER);
    assert.match(message.content, new RegExp(`${n / 1000}k`));
    branch.push(message);
    assert.equal(before_agent_start({}, context), undefined);
    assert.equal(hooks().turn_end(completed, context), undefined);
  }
  assert.equal(turn_end(completed, ctx(branch, 950000)), undefined);
  assert.equal(turn_end(completed, ctx(branch, 300000)).entries[0].type, "custom");
  assert.equal(before_agent_start({}, ctx([], 620000)).message.details, 600000);
  assert.equal(turn_end(completed, ctx(branch.slice(0, 1), 620000)).entries.at(-1).details, 600000);
  branch.push({ type: "compaction" });
  assert.equal(before_agent_start({}, ctx(branch, 200000)).message.details, 200000);
});

test("scales earlier on small windows, with independent legacy watermarks", () => {
  const { turn_end } = hooks();
  const branch = [{ type: "custom_message", customType: USAGE_REMINDER, details: 400000 }];
  const check = (tokens, window) => turn_end(completed, ctx(branch, tokens, window));
  assert.equal(check(25599, 128000), undefined);
  for (const tokens of [25600, 51200, 76800, 102400]) {
    const [notice] = check(tokens, 128000).entries;
    assert.equal(notice.type, "custom_message");
    assert.ok(notice.content.includes(`${tokens / 1000}k`));
    assert.ok(notice.content.includes('context_status({view:"segments"})'));
    assert.match(notice.content, /batches.*without polling/);
    branch.push(notice);
    assert.equal(check(tokens, 128000), undefined);
  }
  for (const window of [null, 0, -1, Infinity, NaN, 2_000_000]) {
    assert.equal(check(580000, window), undefined);
    assert.equal(check(610000, window).entries[0].details, 600000);
  }
  assert.equal(check(125000, 128000), undefined);
});

test("only a committed drop rearms crossed levels; jitter, missing estimates and drafts do not", () => {
  const { turn_end } = hooks();
  const branch = [];
  const check = (tokens, entries = []) => turn_end({ ...completed, entries }, ctx(branch, tokens, 100000));
  const high = check(87000).entries[0];
  assert.match(high.content, /80k/);
  assert.equal(check(87000, [high]), undefined);
  branch.push(high);
  for (const tokens of [null, 0, NaN, Infinity, -1, 99000, 79999, 75000, 81000]) {
    assert.equal(check(tokens), undefined);
  }
  assert.equal(turn_end(completed, { getContextUsage: () => undefined }), undefined);
  const edit = { type: "context_edit", targetId: "a", replacement: null };
  assert.equal(check(20000, [edit]), undefined);
  const [drop] = check(58000).entries;
  assert.equal(drop.type, "custom");
  assert.equal(check(58000, [drop]), undefined);
  assert.equal(check(81000), undefined);
  branch.push(drop);
  assert.equal(check(58000), undefined);
  assert.equal(check(60000), undefined);
  assert.equal(check(81000, [edit]), undefined);
  assert.equal(turn_end({ ...completed, toolResults: [{ toolName: "fold_context" }] }, ctx(branch, 81000, 100000)), undefined);
  const reloaded = hooks().turn_end(completed, ctx(structuredClone(branch), 81000, 100000));
  assert.deepEqual(reloaded.entries, [high]);
});

test("a prompt can silently rearm once; sibling branches keep their own watermark", () => {
  const high = { type: "custom_message", customType: USAGE_REMINDER, details: 800000 };
  const branch = [high];
  const { before_agent_start } = hooks((customType, data) => branch.push({ type: "custom", customType, data }));
  for (const n of [100000, 120000, 140000]) assert.equal(before_agent_start({}, ctx(branch, n)), undefined);
  assert.equal(branch.length, 2);
  assert.equal(before_agent_start({}, ctx([high], 800000)), undefined);
  assert.equal(hooks().before_agent_start({}, ctx(branch, 400000)).message.details, 400000);
});

test("a growing Pi branch reads only the suffix since the previous check", () => {
  const { turn_end } = hooks();
  const sm = SessionManager.inMemory();
  let reads = 0;
  const sessionManager = {
    getBranch: assert.fail,
    getLeafEntry: () => sm.getLeafEntry(),
    getEntry(id) { reads++; return sm.getEntry(id); },
  };
  const check = tokens => turn_end(completed, { ...ctx([], tokens), sessionManager });
  for (const n of [10000, 820000]) {
    if (n === 820000) {
      const [notice] = check(n).entries;
      sm.appendCustomMessageEntry(notice.customType, notice.content, notice.display, notice.details);
    }
    for (let i = 0; i < 100; i++) {
      sm.appendCustomEntry("other", i);
      assert.equal(check(n), undefined);
    }
  }
  assert.ok(reads <= 200);
  const sibling = sm.getLeafId();
  sm.appendCompaction("summary", sibling, 820000);
  assert.equal(check(820000).entries[0].details, 800000);
  sm.branch(sibling);
  assert.equal(check(820000), undefined);
});

test("aborts, errors and pending compaction do not spend the reminder", () => {
  const { turn_end } = hooks();
  for (const outcome of ["aborted", "error"]) {
    assert.equal(turn_end({ ...completed, outcome }, ctx([], 400000)), undefined);
  }
  assert.equal(turn_end(completed, { ...ctx([], 400000), signal: AbortSignal.abort() }), undefined);
  assert.equal(turn_end({ ...completed, entries: [{ type: "compaction" }] }, ctx([], 400000)), undefined);
});

test("the reminder reaches the model without separating earlier tool groups or blocking old turns", () => {
  const branch = [];
  const add = entry => branch.push({ ...entry, id: String(branch.length), parentId: branch.at(-1)?.id ?? null });
  const message = m => add({ type: "message", message: m });
  message({ role: "user", content: "request" });
  message({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] });
  message({ role: "toolResult", toolName: "read", toolCallId: "a", content: [{ type: "text", text: "output" }] });
  add(hooks().turn_end(completed, ctx(branch, 405000)).entries[0]);
  add(hooks().turn_end(completed, ctx(branch, 120000)).entries[0]);
  const projected = buildSessionProjection(branch);
  assert.match(projected.messages.at(-1).content, /400k/);
  assert.equal(toolGroups(branch, projected, new Set(), new Set()).length, 1);
  assert.equal(toolGroups(branch, projected, new Set(), new Set(), "segments").length, 1);
  message({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
  message({ role: "user", content: "next" });
  assert.equal(foldableTurns(branch, buildSessionProjection(branch), 1).length, 1);
  branch[3].customType = "subagent-notification";
  assert.equal(foldableTurns(branch, buildSessionProjection(branch), 1).length, 0);
});
