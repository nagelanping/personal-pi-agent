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
test("patch preflight errors may quote ledger lines without performing any writes", () => {
  for (const heading of ["Success. Updated the following files:", "Completed operations (not rolled back):"]) {
    const p = call("p", "apply_patch", {
      input: `*** Begin Patch\n*** Update File: old\n@@\n-${heading}\n-M fake\n+new\n*** End Patch`,
    });
    const content = `Failed to find expected lines in old (chunk 1, from line 1):\r\n${heading}\r\nM fake\r\nRead the current file and retry with matching context.`;
    assert.deepEqual(files([p], result(p, { isError: true, content })).modifiedFiles, []);
  }
});
test("partial patch pairs absolute receipts with unique relative requests on both platforms", () => {
  for (const [requested, actual] of [
    ["src/a", "C:\\work\\src\\a"], [".\\src\\a", "\\\\host\\share\\work\\src\\a"],
    ["src/a", "/work/src/a"], ["a\\b", "/work/a\\b"],
  ]) {
    const p = call("p", "apply_patch", {
      input: `*** Begin Patch\r\n*** Add File: ${requested}\r\n+x\r\n*** Delete File: later\r\n*** End Patch`,
    });
    const content = `error\r\nCompleted operations (not rolled back):\r\nA ${actual}\r\nInspect the affected paths before retrying.`;
    assert.deepEqual(files([p], result(p, { isError: true, content })), {
      readFiles: [], modifiedFiles: [actual], unverifiedFiles: ["later"],
    });
  }
  const ambiguous = call("p", "apply_patch", {
    input: "*** Begin Patch\n*** Add File: src/a\n+x\n*** Delete File: a\n*** End Patch",
  });
  assert.deepEqual(files([ambiguous], result(ambiguous, {
    isError: true, details: { completed: ["A /work/src/a"] },
  })).unverifiedFiles, ["a", "src/a"]);
});
test("patch preserves a literal error suffix and colons in absolute POSIX receipts", () => {
  const path = "report (changed despite error)";
  const p = call("p", "apply_patch", {
    input: `*** Begin Patch\n*** Add File: ${path}\n+x\n*** Add File: report: final.txt\n+y\n*** End Patch`,
  });
  const row = `A /work/${path}`;
  assert.deepEqual(files([p], result(p, { details: { completed: [row] } })).modifiedFiles, [`/work/${path}`]);
  const content = `error\nCompleted operations (not rolled back):\n${row}\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\n/work/report: final.txt: stat failed\nInspect the affected paths before retrying.`;
  assert.deepEqual(files([p], result(p, { isError: true, content })), {
    readFiles: [], modifiedFiles: [`/work/${path}`], unverifiedFiles: ["/work/report: final.txt"],
  });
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
test("truncated move uses the source header or structured destination when paths contain ' to '", () => {
  const m = call("m", "move");
  const src = "how to build.md", dest = "where to start.md";
  const patch = `--- ${src}\r\n+++ ${src}\r\n@@ -1,3000 +0,0 @@\r\n-first`;
  for (const extra of [{ details: { patch } }, { structuredContent: { path: dest } }]) {
    assert.deepEqual(files([m], result(m, {
      content: `Successfully moved 3000 line(s) from ${src} to ${dest}.\r\n`, ...extra,
    })).modifiedFiles, [src, dest]);
  }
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

test('background, cross-meta terminal, failed-unknown write, and error text classify consistently', async () => {
  const { toolGroups } = await import('../groups.ts');
  const { classifyToolResult } = await import('../shared.ts');

  // structuredContent background: true is unresolved in file-tracking and protected in groups.
  const wBg = call('bg1', 'write', { path: 'bg.ts' });
  const rBg = result(wBg, { structuredContent: { background: true }, content: [{ type: 'text', text: 'started' }] });
  assert.deepEqual(files([wBg], rBg), { readFiles: [], modifiedFiles: [], unverifiedFiles: ['bg.ts'] });
  const branchBg: any[] = [
    { id: 'u', type: 'message', message: { role: 'user', content: 'go' } },
    { id: 'a', type: 'message', message: { role: 'assistant', stopReason: 'toolUse', content: [wBg] } },
    { id: 'r', type: 'message', message: rBg },
  ];
  const projBg: any = { entries: branchBg.map((sourceEntry) => ({ sourceEntry, messages: [sourceEntry.message] })) };
  assert.equal(toolGroups(branchBg, projBg, new Set(), new Set())[0].items[0].reason, 'background');

  // Cross-object terminal status resolves background flag.
  const wDone = call('bg2', 'write', { path: 'done.ts' });
  const rDone = result(wDone, {
    details: { background: true },
    structuredContent: { status: 'completed' },
    content: [{ type: 'text', text: 'finished' }],
  });
  assert.deepEqual(files([wDone], rDone), { readFiles: [], modifiedFiles: ['done.ts'] });
  assert.equal(classifyToolResult(rDone as any, wDone.arguments), 'confirmed');

  // isError: true + status: unknown preserves path in unverifiedFiles instead of dropping it.
  const wErrUnk = call('eu1', 'write', { path: 'uncertain.ts' });
  const rErrUnk = result(wErrUnk, {
    isError: true,
    details: { status: 'unknown' },
    content: [{ type: 'text', text: 'Write outcome unknown' }],
  });
  assert.deepEqual(files([wErrUnk], rErrUnk), {
    readFiles: [],
    modifiedFiles: [],
    unverifiedFiles: ['uncertain.ts'],
  });

  // Argument errors vs genuine uncertain error text.
  assert.equal(classifyToolResult({ isError: true, content: [{ type: 'text', text: 'Error: unknown option --timeout' }] }), 'failed');
  assert.equal(classifyToolResult({ isError: true, content: [{ type: 'text', text: 'invalid timeout value' }] }), 'failed');
  assert.equal(
    classifyToolResult(
      { isError: true, content: [{ type: 'text', text: 'Validation failed for tool "write": missing path' }] },
      { background: true },
    ),
    'failed',
  );
  assert.equal(classifyToolResult({ isError: true, content: [{ type: 'text', text: 'operation canceled' }] }), 'unresolved');
  const suite = '✔ discards invalid or cancelled edits (3.866ms)\r\nℹ fail 1\r\nℹ cancelled 0\r\n';
  for (const toolName of ['bash', 'powershell', 'pwsh']) {
    const shell = { toolName, isError: true, content: suite };
    assert.equal(classifyToolResult(shell), 'failed');
    assert.equal(classifyToolResult({ ...shell, content: suite + 'Command timed out' }), 'unresolved');
  }
  assert.equal(classifyToolResult({ isError: true, content: [{ type: 'text', text: 'status: unknown' }] }), 'unresolved');
  assert.equal(classifyToolResult({ isError: true, content: [{ type: 'text', text: '写入结果未知' }] }), 'unresolved');
});

test("T1 CRLF ledgers and hashline headers preserve Windows paths", () => {
  const src = String.raw`C:\work tree\old.ts`;
  const dest = String.raw`C:\work tree\new.ts`;
  const p = call("p", "apply_patch", {
    input: `*** Begin Patch\r\n*** Update File: ${src}\r\n*** Move to: ${dest}\r\n*** Delete File: later\r\n*** End Patch`,
  });
  const content = `error\r\nCompleted operations (not rolled back):\r\nA ${dest}\r\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\r\n${src}: stat failed\r\nInspect the affected paths before retrying.`;
  assert.deepEqual(files([p], result(p, { isError: true, content })), {
    readFiles: [], modifiedFiles: [dest], unverifiedFiles: [src],
  });
  const edit = call("e", "replace");
  const patch = `--- ${src}\r\n+++ ${src}\r\n@@ -1 +1 @@\r\n-old\r\n+new`;
  assert.deepEqual(files([edit], result(edit, { details: { patch } })).modifiedFiles, [src]);
});

test('T1 unknown ledger distinguishes a colon-bearing path from its completed prefix', () => {
  const p = call('p', 'apply_patch', {
    input: '*** Begin Patch\r\n*** Add File: report\r\n*** Add File: report: final.txt\r\n*** End Patch',
  });
  const content = 'error\nCompleted operations (not rolled back):\nA report\nWrite outcome unknown; inspect these paths (the prepared undo was retained):\nreport: final.txt: stat failed\nInspect the affected paths before retrying.';
  assert.deepEqual(files([p], result(p, {isError: true, content})), {
    readFiles: [], modifiedFiles: ['report'], unverifiedFiles: ['report: final.txt'],
  });
  // CRLF input with partial failure and details.completed must not leak \r into unverifiedFiles.
  const crlf = call('p2', 'apply_patch', {
    input: '*** Begin Patch\r\n*** Add File: ok.ts\r\n*** Delete File: rest.ts\r\n*** End Patch',
  });
  assert.deepEqual(files([crlf], result(crlf, { isError: true, details: { completed: ['A ok.ts'] } })), {
    readFiles: [], modifiedFiles: ['ok.ts'], unverifiedFiles: ['rest.ts'],
  });
});
