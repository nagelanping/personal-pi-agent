import { test } from "bun:test";
import assert from "node:assert/strict";
import { archiveArguments } from "../archive-arguments.ts";
import type { Payload } from "../shared.ts";

const body = "中文🪐\r\n".repeat(500);
const entryId = 'a"\n\\🪐';
const source = JSON.stringify({ sources: [{ entryId, block: 3 }], view: "original" });
const marker = `[Body archived; original: recall_context(${source})]`;
const args = { path: "C:\\文 件\\🪐", content: body, option: { keep: true } };
function project(name = "write", input: Payload = args, extra: Payload = {}, metadata: Payload = {}) {
  const call = { type: "toolCall", name, id: "id", arguments: input, ...metadata };
  const result = { role: "toolResult", toolName: name, toolCallId: call.id, isError: false,
    content: [{ type: "text", text: `Successfully wrote to ${input.path}` },
      { type: "text", text: "\n\n--- Auto-read (hashline anchors) ---\nabcde│pending" }], ...extra };
  return archiveArguments(call, result, entryId, 3);
}

test("write keeps metadata, exact paths and escaped source; deterministic, non-mutating and net smaller", () => {
  for (const path of [args.path, "\\\\server\\文件\\a", "/tmp/e\u0301"]) {
    const input = Object.freeze({ ...args, path });
    const actual = project("write", input, {}, { namespace: "functions" });
    assert.deepEqual(actual, { type: "toolCall", name: "write", id: "id", namespace: "functions",
      arguments: { ...input, content: marker } });
    assert.deepEqual(project("write", input, {}, { namespace: "functions" }), actual);
    assert.equal(project("write", actual!.arguments as Payload), undefined);
  }
  assert.equal(project("write", { ...args, content: "a".repeat(1023) }), undefined);
  const call = { type: "toolCall", id: "id", name: "write", arguments: args };
  const result = { role: "toolResult", toolName: "write", toolCallId: "id", isError: false, content: "ok" };
  assert.equal(archiveArguments(call, result, body.repeat(3), 0), undefined);
});

test("skip unsupported, signed, nested, failed, unresolved and partial writes", () => {
  for (const name of ["bash", "powershell", "unknown", "code"]) assert.equal(project(name), undefined);
  for (const metadata of [{ thoughtSignature: "signed" }, { argumentsError: "invalid" }, { opaque: true }, { id: "c|ctc_custom" }])
    assert.equal(project("write", args, {}, metadata), undefined);
  for (const input of [{ ...args, background: true }, { ...args, encoding: "base64" }, { content: body }])
    assert.equal(project("write", input), undefined);
  for (const result of [{ toolCallId: "other" }, { toolName: "other" }, { isError: true }, { isError: undefined },
    { details: { status: "scheduled" } }, { details: { pending: true } }, { structuredContent: { partial: true } },
    { content: "Write outcome unknown" }, { content: "Successfully wrote to another file" },
    { nestedCalls: { complete: true, calls: [{ name: "write", status: "ok" }] } }])
    assert.equal(project("write", args, result), undefined);
});

test("Pi edit only shortens long fields in validated replacement arrays with a diff", () => {
  const edits = [{ oldText: "a", newText: body }, { oldText: body, newText: "", keep: true }];
  const input = { path: args.path, edits };
  const result = { details: { diff: "+test" }, content: "Successfully replaced 2 block(s) in file." };
  assert.deepEqual(project("edit", input, result)?.arguments, { ...input, edits: [
    { ...edits[0], newText: marker }, { ...edits[1], oldText: marker }] });
  assert.equal(project("edit", input), undefined);
  assert.equal(project("edit", { ...input, edits: JSON.stringify(edits) }, result), undefined);
  assert.equal(project("edit", { ...input, edits: [...edits, {}] }, result), undefined);
});

test("hashline needs applied evidence, never a queued or mixed batch", () => {
  for (const [name, input, field] of [
    ["insert", { anchor: "abcde", direction: "before", text: body }, "text"],
    ["replace", { remove_from: "abcde", remove_to: "abcde", text: body }, "text"],
    ["replace_match", { replace_from: "abcde", replace_to: "abcde", match: "a", replacement: body }, "replacement"],
  ] as const) {
    const metrics = { classification: "applied", edits_noop: 0 };
    const content = `Successfully ${name === "insert" ? "inserted" : "replaced"} in ${args.path}.`;
    assert.deepEqual(project(name, input, { content, details: { metrics } })?.arguments, { ...input, [field]: marker });
    for (const details of [{}, { metrics, batch: { last: false } }, { metrics, batch: { last: true } }, { classification: "noop" }])
      assert.equal(project(name, input, { details }), undefined);
  }
});

test("custom apply_patch keeps exactly one string and original header; requires a full matching receipt", () => {
  const metadata = { id: "call|ctc_1" };
  const header = "*** Update File: src/文件🪐";
  const input = `*** Begin Patch\r\n${header}\r\n@@\r\n-old\r\n+${"新".repeat(2000)}\r\n*** End Patch`;
  const row = "M C:\\repo\\src\\文件🪐";
  const result = { content: `Success. Updated the following files:\r\n${row}\r\n\r\ndiff`, details: { completed: [row] },
    nestedCalls: { complete: true, calls: [{ name: "read", status: "ok" }] } };
  const patch = (extra: Payload = {}, parameters: Payload = { input }) => project("apply_patch", parameters, { ...result, ...extra }, metadata);
  assert.deepEqual(patch()?.arguments, { input: `${marker}\n${header}` });
  assert.equal(patch({}, { input, path: "other" }), undefined);
  assert.equal(patch({}, { input: input.replace("*** End Patch", "*** Delete File: b\n*** End Patch") }), undefined);
  for (const extra of [{ details: {} }, { details: { completed: [row, "D b"] } }, { nestedCalls: { complete: false } },
    { content: `Completed operations (not rolled back):\n${row}` }, { isError: true }]) assert.equal(patch(extra), undefined);
});
