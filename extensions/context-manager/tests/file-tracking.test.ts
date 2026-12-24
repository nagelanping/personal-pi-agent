import { test } from "bun:test";
import assert from "node:assert/strict";
import { collectFoldFiles } from "../fold.ts";

function call(id: string, name: string, args: object = {}) {
  return { type: "toolCall", id, name, arguments: args };
}
function result(c: ReturnType<typeof call>, extra: object = {}) {
  return {
    role: "toolResult",
    toolName: c.name,
    toolCallId: c.id,
    isError: false,
    ...extra,
  };
}
function files(calls: object[], ...results: object[]) {
  const branch = [{ role: "assistant", content: calls }, ...results].map(
    (message, i) => ({ type: "message", message, id: String(i) }),
  );
  return collectFoldFiles(
    branch as Parameters<typeof collectFoldFiles>[0],
    branch.map((e) => e.id),
  );
}
test("T1 parallel calls pair by id, not position or tool name", () => {
  const a = call("a", "write", { path: "bad" }),
    b = call("b", "write", { path: "ok" }),
    c = call("c", "edit", { path: "missing" }),
    d = call("d", "read", { path: "bad-read" });
  assert.deepEqual(
    files(
      [a, b, c, d],
      result(b),
      result(d, { isError: true }),
      result(a, { isError: true }),
    ),
    { readFiles: [], modifiedFiles: ["ok"], unverifiedFiles: ["missing"] },
  );
});
test("T1 nested status is independent of parent and siblings", () => {
  const p = call("p", "code");
  const calls = ["ok", "error", "unfinished", "ok"].map((status, i) => ({
    ...call(`p/${i}`, i === 3 ? "read" : "write", { path: String(i) }),
    status,
  }));
  assert.deepEqual(
    files(
      [p],
      result(p, { isError: true, nestedCalls: { calls, complete: false } }),
    ),
    { readFiles: ["3"], modifiedFiles: ["0"], unverifiedFiles: ["2"] },
  );
});
test("T1 patch completed ledger beats arguments and diff", () => {
  const p = call("p", "apply_patch", {
    input: "*** Begin Patch\n*** Update File: guessed\n*** End Patch",
  });
  assert.deepEqual(
    files(
      [p],
      result(p, {
        details: { completed: ["A new path", "D old", "M edit"] },
        content: "M fake",
      }),
    ).modifiedFiles,
    ["edit", "new path", "old"],
  );
});
test("T1 partial patch separates completed operations from uncertain and unattempted paths", () => {
  const p = call("p", "apply_patch", {
    input:
      "*** Begin Patch\n*** Update File: old\n*** Move to: new\n*** Delete File: later\n*** End Patch",
  });
  const text =
    "error\nM fake\nCompleted operations (not rolled back):\nA new (changed despite error)\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\nold: stat failed\nInspect the affected paths before retrying.";
  assert.deepEqual(
    files([p], result(p, { isError: true, content: [{ type: "text", text }] })),
    { readFiles: [], modifiedFiles: ["new"], unverifiedFiles: ["old"] },
  );
  assert.deepEqual(files([p]).unverifiedFiles, ["later", "new", "old"]);
});
test("T1 hashline uses persisted patch headers, skips noop and queued edits", () => {
  const calls = [
    "replace",
    "replace_match",
    "insert",
    "copy",
    "move",
    "undo_last_change",
  ].map((name, i) => call(String(i), name, { path: "guess" }));
  const results = calls.map((c, i) =>
    result(c, {
      details: {
        patch: `--- ${i}\n+++ ${i}\n@@ -1 +1 @@\n--- fake\n+++ fake\n${i === 4 ? "--- dest\n+++ dest\n@@ -1 +1 @@" : ""}`,
      },
    }),
  );
  assert.deepEqual(files(calls, ...results).modifiedFiles, [
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "dest",
  ]);
  assert.deepEqual(
    files(
      calls.slice(0, 2),
      result(calls[0]!, { details: { classification: "noop" } }),
      result(calls[1]!, { details: { batch: { last: false } } }),
    ).modifiedFiles,
    [],
  );
});
test("T1 partial structured result and absent status do not confirm the rest", () => {
  const p = call("p", "apply_patch", {
    input:
      "*** Begin Patch\n*** Add File: first\n*** Delete File: second\n*** End Patch",
  });
  const r = call("r", "read", { path: "wrong" }),
    e = call("e", "edit", { path: "unknown" });
  assert.deepEqual(
    files(
      [p, r, e],
      result(p, { isError: true, details: { completed: ["A first"] } }),
      result(r, { details: { path: "actual" } }),
      result(e, { isError: undefined }),
    ),
    {
      readFiles: ["actual"],
      modifiedFiles: ["first"],
      unverifiedFiles: ["second", "unknown"],
    },
  );
});
test("T1 partial move reports both paths even if persisted patch is truncated", () => {
  const m = call("m", "move");
  assert.deepEqual(
    files(
      [m],
      result(m, {
        content: "Successfully moved 2 line(s) from a.ts to b.ts.",
        details: { patchTruncated: true },
      }),
    ).modifiedFiles,
    ["a.ts", "b.ts"],
  );
});

test('T1 unresolved writes and argument-only anchors are not confirmed edits', () => {
  const a = call('a', 'write', { path: 'queued' });
  const b = call('b', 'replace', { path: 'guess' });
  const c = call('c', 'edit', { path: 'partial' });
  assert.deepEqual(files([a,b,c], result(a,{details:{status:'queued'}}), result(b),
    result(c,{details:{partial:true}})), {
    readFiles: [], modifiedFiles: [], unverifiedFiles: ['partial','queued'],
  });
});

test('status unknown is consistently treated as unresolved in file tracking and groups', async () => {
  const { toolGroups } = await import('../groups.ts');
  const w = call('u1', 'write', { path: 'config.ts' });
  const r = result(w, {
    details: { status: 'unknown' },
    content: [{ type: 'text', text: 'status unknown' }],
  });
  assert.deepEqual(files([w], r), {
    readFiles: [],
    modifiedFiles: [],
    unverifiedFiles: ['config.ts'],
  });
  const branch: any[] = [
    { id: 'usr', type: 'message', message: { role: 'user', content: 'go' } },
    { id: 'asst', type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [w] } },
    { id: 'res', type: 'message', message: r },
  ];
  const projection: any = {
    entries: branch.map((sourceEntry) => ({ sourceEntry, messages: [sourceEntry.message] })),
  };
  const groups = toolGroups(branch, projection, new Set(), new Set());
  assert.equal(groups[0].items[0].reason, 'unresolved');
});
