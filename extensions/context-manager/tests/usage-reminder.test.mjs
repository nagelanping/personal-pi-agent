import assert from "node:assert/strict";
import test from "node:test";
import { registerUsageReminders, USAGE_REMINDER } from "../usage-reminder.ts";
import { foldableTurns } from "../fold.ts";
import { toolGroups } from "../groups.ts";
import { hostModuleURL } from "./pi-test-host.mjs";

const { buildSessionProjection } = await import(hostModuleURL("core/session-manager.js"));
function hooks() {
  const events = {};
  registerUsageReminders({ on(name, fn) { events[name] = fn; } });
  return events;
}
const ctx = (branch, tokens) => ({
  sessionManager: { getBranch: () => branch },
  getContextUsage: () => ({ tokens, contextWindow: 1_000_000 }),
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
  assert.equal(turn_end(completed, ctx(branch, 300000)), undefined);
  assert.equal(before_agent_start({}, ctx([], 620000)).message.details, 600000);
  assert.equal(turn_end(completed, ctx(branch.slice(0, 1), 620000)).entries.at(-1).details, 600000);
  branch.push({ type: "compaction" });
  assert.equal(before_agent_start({}, ctx(branch, 200000)).message.details, 200000);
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
  const projected = buildSessionProjection(branch);
  assert.match(projected.messages.at(-1).content, /400k/);
  assert.equal(toolGroups(branch, projected, new Set(), new Set()).length, 1);
  message({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
  message({ role: "user", content: "next" });
  assert.equal(foldableTurns(branch, buildSessionProjection(branch), 1).length, 1);
  branch[3].customType = "subagent-notification";
  assert.equal(foldableTurns(branch, buildSessionProjection(branch), 1).length, 0);
});
