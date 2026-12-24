import assert from "node:assert/strict";
import test from "node:test";
import { registerRecall } from "../recall.ts";
import { hostModuleURL } from "./pi-test-host.mjs";
const { buildSessionProjection } = await import(
  hostModuleURL("core/session-manager.js")
);
const text = (text) => ({ type: "text", text });
const image = { type: "image", mimeType: "image/png", data: "AAAA" };
const user = (id, content) => ({
  id,
  type: "message",
  message: { role: "user", content },
});
function host(...entries) {
  let tool;
  registerRecall({
    registerTool(t) {
      tool = t;
    },
  });
  const branch = entries.map((e, i) => ({
    ...e,
    parentId: entries[i - 1]?.id ?? null,
    timestamp: "now",
  }));
  const sessionManager = {
    getBranch: () => branch,
    buildSessionProjection: () => buildSessionProjection(branch),
  };
  return (args) =>
    tool.execute("id", args, undefined, undefined, {
      sessionManager,
      model: { input: ["text", "image"] },
    });
}

test("T6: only complete original and image copies opt into retention", async () => {
  const run = host(
    user("a", "hello"),
    user("i", [image]),
    user("t", [{ ...text("cut"), truncated: true }]),
  );
  for (const args of [
    { query: "a" },
    { sources: ["a"] },
    { sources: ["i"], view: "image" },
  ]) {
    assert.equal((await run(args)).details.retention, "once");
    assert.equal(
      (await run({ ...args, retention: "keep" })).details.retention,
      "keep",
    );
  }
  for (const args of [
    {},
    { query: "absent" },
    { sources: ["a", "missing"] },
    { sources: ["t"] },
    { sources: ["a", { entryId: "a", block: 2 }] },
    { sources: ["i"] },
    { sources: ["i"], view: "image", limit: 1 },
    { query: "a", limit: 1 },
    { query: "a", cursor: 2 },
    { query: "a", cursor: 999 },
  ]) {
    assert.equal(
      (await run({ ...args, retention: "once" })).details?.retention,
      undefined,
      JSON.stringify(args),
    );
  }
});

test("page provenance clips original code points, excluding headers and unseen blocks", async () => {
  const run = host(user("a", [text("abc"), text("x😀yz"), text("end")]));
  const args = {
    sources: [
      { entryId: "a", block: 1, start: 2 },
      { entryId: "a", block: 2 },
    ],
  };
  const full = (await run(args)).content[0].text;
  const cursor = full.indexOf("😀") + 1;
  const { details } = await run({ ...args, cursor, limit: 2 });
  assert.deepEqual(details.page, {
    start: cursor,
    end: cursor + 1,
    total: [...full].length,
  });
  assert.deepEqual(
    details.sources.map((s) => [s.entryId, s.block, s.start, s.end]),
    [["a", 1, 2, 3]],
  );
  assert.deepEqual((await run({ ...args, limit: 1 })).details.sources, []);
});

test("T8: handoff is read-only and revisions start after the suspension record", async () => {
  const data = {
    version: 1,
    opId: "op",
    name: "draft",
    core: "goal",
    body: "notes",
    targetIds: ["a"],
    turnCount: 1,
    tokens: 5,
    suspend: "taskA",
    retained: ["shared"],
    lesson: "check timeout",
  };
  const run = host(
    user("a", "old request"),
    user("b", "before suspension"),
    { id: "s", type: "custom", customType: "context-manager.fold", data },
    user("c", "changed target"),
  );
  const result = await run({ name: "draft.md" });
  const out = result.content[0].text;
  for (const pattern of [
    /taskA/,
    /shared/,
    /check timeout/,
    /changed target/,
    /current configuration/i,
    /pin/,
    /not activated/i,
  ])
    assert.match(out, pattern);
  assert.doesNotMatch(out, /before suspension|old request/);
  assert.equal(result.details?.retention, undefined);
  assert.equal(
    (await run({ name: "draft", query: "" })).details.retention,
    "once",
  );
});

import { retireResults } from "../retire.ts";

test("literal hits exclude historical labels and image placeholders before maxHits", async () => {
  const run = host(user("a", [image]), user("b", "actual instructions"));
  for (const query of ["historical", "not", "image(s) omitted"]) {
    assert.equal((await run({ query })).content[0].text, "[No matching entries found.]");
  }
  const hit = await run({ query: "instructions", maxHits: 1 });
  assert.match(hit.content[0].text, /actual instructions/);
  assert.deepEqual(hit.details.sources.map(s => s.entryId), ["b"]);
});

test("dropped synopsis pages can be reopened with the suggested arguments", async () => {
  const data = {
    version: 1, opId: "op", name: "draft", core: "goal", body: "notes",
    targetIds: ["a"], turnCount: 1, tokens: 5,
  };
  const entries = [user("a", "request"),
    { id: "s", type: "custom", customType: "context-manager.fold", data }];
  const run = host(...entries);
  for (const args of [{}, { name: "draft", cursor: 2, limit: 25 }]) {
    const page = await run(args);
    const call = { type: "toolCall", id: "c", name: "recall_context", arguments: args };
    const branch = [...entries,
      { type: "message", id: "m", message: { role: "assistant", stopReason: "toolUse", content: [call] } },
      { type: "message", id: "r", message: { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, ...page } },
    ];
    const contextEntries = branch.filter(e => e.message).map(sourceEntry => ({ sourceEntry, messages: [sourceEntry.message] }));
    const sessionManager = { getBranch: () => branch, buildSessionProjection: () => ({ entries: contextEntries }) };
    const drafts = [];
    retireResults({ sessionManager }, { context: { contextEntries }, toolResultEntryIds: [] }, drafts,
      { active: [], extended: new Set(), drop: ["r"] }, new Set());
    const hint = drafts[0].replacement.content[0].text;
    const retry = JSON.parse(hint.match(/recall_context\((.*)\)/)[1]);
    assert.deepEqual(retry, args);
    assert.deepEqual((await run(retry)).content, page.content);
  }
});
