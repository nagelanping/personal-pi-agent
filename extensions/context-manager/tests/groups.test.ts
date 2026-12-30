import { expect, test } from "bun:test";
import { toolGroups } from "../groups.ts";

const text = (text: string) => ({ type: "text", text });
const user = { role: "user", content: "request" };
const call = (id: string, name = "grep", args = {}) => ({ type: "toolCall", id, name, arguments: args });
const assistant = (...calls: ReturnType<typeof call>[]) => ({
  role: "assistant", stopReason: "toolUse", content: [text("keep"), ...calls],
});
const result = ({ id, name }: ReturnType<typeof call>, extra = {}) => ({
  role: "toolResult", toolCallId: id, toolName: name, content: [text(id)], isError: false, ...extra,
});
function select(rows: object[], owned: string[] = [], blocked: string[] = []) {
  const branch = rows.map((row, i) => ({ id: String(i), ...("role" in row ? { type: "message", message: row } : row) }));
  const entries = branch.map(sourceEntry => {
    const edit = rows.findLast(row => "targetId" in row && row.targetId === sourceEntry.id);
    const message = "message" in sourceEntry ? sourceEntry.message : undefined;
    const replacement = edit && "replacement" in edit ? edit.replacement : undefined;
    return { sourceEntry, messages: !message || replacement === null ? [] : [{ ...message, ...Object(replacement) }] };
  });
  return toolGroups(branch as never[], { entries } as never, new Set(owned), new Set(blocked));
}
const a = call("a", "read"), b = call("b");
const pair = [assistant(a), result(a)];

test("T4: match reversed results by call ID, keep original references and exceptions", () => {
  const calls = [a, b, call("i"), call("r", "recall_context"), call("s", "subagent", { async: true }), call("p")];
  const results = [result(a), result(b, { isError: true }), result(calls[2], { content: [{ type: "image" }] }),
    result(calls[3]), result(calls[4]), result(calls[5], { details: { status: "running" } })];
  const [group] = select([user, assistant(...calls), ...results.toReversed()]);
  expect(group.assistantId).toBe("1");
  expect(group.items).toHaveLength(calls.length);
  group.items.forEach(({ id, call, result, reason }, i) => {
    expect(id).toBe(String(7 - i));
    expect(call).toBe(calls[i]);
    expect(result).toBe(results[i]);
    expect(Boolean(reason)).toBe(i !== 0);
  });
});

test("T4: reject missing, duplicate, mismatched, late or aborted groups", () => {
  for (const rows of [[assistant(a,b), result(a)], [assistant(a,a), result(a)], [...pair, result(a)],
    [assistant(a), result(a, { toolName: "bash" })], [assistant(a), assistant(), result(a)],
    [...pair, assistant(), result(a)], [{ ...assistant(a), stopReason: "aborted" }, result(a)]])
    expect(select([user, ...rows])).toEqual([]);
});

test("T4: restrict candidates to the latest active request segment", () => {
  expect(select(pair)).toEqual([]);
  for (const divider of [user, { type: "branch_summary" }, { type: "custom_message" },
    { type: "compaction", firstKeptEntryId: "0", details: { strategy: "openai-responses-compaction-v2", compactedWindow: [{}] } }]) {
    expect(select([user, ...pair, divider, assistant(b), result(b)]).map(g => g.assistantId)).toEqual(["4"]);
  }
});

test("notices and tool declarations preserve closed groups, never join a split pair", () => {
  const tools = { role: "system", timestamp: 1, content: "", toolsRemoved: [{ name: "read" }] };
  for (const notice of [
    { type: "custom_message", customType: "subagent-notification", content: "finished" },
    { type: "custom_message", customType: "subagent-update", content: "working" },
    { type: "custom_message", customType: "pi-background-task-notification", content: "finished" },
    tools,
  ]) {
    const rows = [user, ...pair, notice, assistant(b), result(b)];
    expect(select(rows).flatMap(group => group.items.map(item => item.id))).toEqual(["2", "5"]);
    expect(select([user, assistant(a), notice, result(a)])).toEqual([]);
    expect(select([...rows, user])).toEqual([]);
    expect(select(rows, [], ["2"])[0].items[0].reason).toBe("blocked");
    expect(select([user, ...pair, notice, ...pair])).toEqual([]);
  }
  for (const change of [{ content: "new policy" }, { sections: { instructions: "new" } }, { unknown: true }]) {
    expect(select([user, ...pair, { ...tools, ...change }])).toEqual([]);
  }
});

test("pwsh startup and readiness do not confirm completion", () => {
  const task = call("ps", "pwsh", { command: "build", wait: 0 });
  for (const [status, exitCode, reason] of [
    ["starting", null, "unresolved"], ["running", null, "unresolved"],
    ["failed", null, "unresolved"], ["failed", 1, "error"], ["completed", 0, undefined],
  ] as const) {
    const details = { version: 1, taskId: "ps_aabbccdd", status, exitCode, ready: status === "running" };
    const [group] = select([user, assistant(task), result(task, { details })]);
    expect(group.items[0].reason).toBe(reason);
  }
});

test("T4: only verified visible previews compose; protection wins", () => {
  const edit = { type: "context_edit", targetId: "2", replacement: { content: [text("preview")] } };
  const rows = [user, ...pair, edit];
  expect(select(rows)[0].items[0].reason).toBeTruthy();
  const item = select(rows, ["2"])[0].items[0];
  expect(item.reason).toBeUndefined();
  expect(item.result).toBe(pair[1]);
  expect(select(rows, ["2"], ["2"])[0].items[0].reason).toBeTruthy();
  expect(select([...rows, { ...edit, replacement: null }])).toEqual([]);
});

test("T4: unfinished nested calls protect the outer result only", () => {
  const nestedCalls = { complete: true, calls: [{ name: "write", status: "unfinished" }] };
  const [group] = select([user, assistant(a,b), result(b, { nestedCalls }), result(a)]);
  expect(group.items.map(i => Boolean(i.reason))).toEqual([false, true]);
});

test("T4: shortened fold_context args on assistant still allow sibling results to be grouped/retired", () => {
  const foldCall = { type: "toolCall", id: "f1", name: "fold_context", arguments: { core: "full core" } };
  const shortened = { ...foldCall, arguments: { core: "[inline in synopsis/s]" } };
  const rows = [
    user,
    assistant(foldCall, a),
    result(foldCall),
    result(a),
    { type: "context_edit", targetId: "1", replacement: { content: [text("keep"), shortened, a] } },
  ];
  const groups = select(rows);
  expect(groups.length).toBe(1);
  expect(groups[0].items.map(i => [i.call.id, Boolean(i.reason)])).toEqual([["f1", true], ["a", false]]);
  // External edit mutating non-fold_context call must still be rejected.
  const tampered = [
    user,
    assistant(foldCall, a),
    result(foldCall),
    result(a),
    { type: "context_edit", targetId: "1", replacement: { content: [text("keep"), shortened, { ...a, arguments: { path: "tampered" } }] } },
  ];
  expect(select(tampered)).toEqual([]);
});
