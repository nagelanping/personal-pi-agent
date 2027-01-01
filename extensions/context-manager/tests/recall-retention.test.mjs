import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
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
    getSessionId: () => "parent",
    getBranch: () => branch,
    buildSessionProjection: () => buildSessionProjection(branch),
  };
  return (args, overrides = {}) =>
    tool.execute("id", args, undefined, undefined, {
      sessionManager: { ...sessionManager, ...overrides },
      model: { input: ["text", "image"] },
    });
}

const revision = (id, targetId, content) => ({
  id, type: "context_edit", targetId, replacement: { content }, source: "message-editor/v1",
});

test("editor revisions survive compaction in search and timelines without claiming raw coordinates", async () => {
  const run = host(
    user("start", "request"), user("u", [image, text("obsolete")]),
    { id: "a", type: "message", message: { role: "assistant", stopReason: "stop", content: [text("wrong")] } },
    revision("r1", "u", [image, text("intermediate")]),
    revision("r2", "u", [image, text("corrected")]),
    revision("r3", "a", [text("amended")]),
    { id: "cut", type: "compaction", firstKeptEntryId: "cut", summary: "summary", tokensBefore: 1 },
  );
  for (const args of [{ query: "corrected" }, { query: "u" }, { role: "user", reverse: true },
    { sources: ["start"], view: "timeline" }]) {
    const result = await run(args);
    assert.match(result.content[0].text, /revision=r2[\s\S]*corrected/);
    assert.doesNotMatch(result.content[0].text, /obsolete|intermediate/);
    assert.ok(!result.details.sources.some(s => s.entryId === "u"));
    assert.equal(result.details.retention, undefined);
  }
  assert.match((await run({ query: "amended" })).content[0].text, /revision=r3[\s\S]*amended/);
  assert.match((await run({ query: "obsolete" })).content[0].text, /No matching/);
  const original = await run({ sources: [{ entryId: "u", block: 1 }] });
  assert.match(original.content[0].text, /original.*revision=r2[\s\S]*obsolete/);
  assert.equal(original.details.retention, "once");
  assert.deepEqual((await run({ sources: ["u"], view: "image" })).content[1], image);
});

test("explicit originals stay addressable; restores, omissions and folds do not resurrect an old revision", async () => {
  const entries = [user("u", "initial"), revision("r", "u", "edited")];
  const original = await host(...entries)({ query: "u", view: "original" });
  assert.match(original.content[0].text, /original; later message-editor revision=r[\s\S]*initial/);
  const copy = { id: "copy", type: "message", message: {
    role: "toolResult", toolName: "recall_context", toolCallId: "c", isError: false, ...original,
  } };
  assert.match((await host(...entries, copy)({ query: "copy" })).content[0].text, /initial/);
  for (const last of [
    revision("restore", "u", "initial"),
    { type: "context_edit", id: "omit", targetId: "u", replacement: null },
    { type: "context_edit", id: "fold", targetId: "u", replacement: { content: "[Folded context: synopsis/x]" } },
  ]) {
    const result = await host(...entries, last)({ query: "u" });
    assert.match(result.content[0].text, /initial/);
    assert.doesNotMatch(result.content[0].text, /edited|revision=|Folded/);
    assert.equal(result.details.retention, "once");
  }
});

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

test("pwsh output with omitted bytes is not a complete original", async () => {
  for (const omittedBytes of [0, 512]) {
    const run = host({ type: "message", id: "ps", message: {
      role: "toolResult", toolName: "pwsh", toolCallId: "call", isError: false,
      details: { version: 1, omittedBytes }, content: [text("status: completed\r\noutput:\r\nlast line")],
    } });
    const result = await run({ sources: ["ps"] });
    assert.equal(result.content[0].text.includes(" truncated]"), omittedBytes > 0);
    assert.equal(result.details.retention, omittedBytes ? undefined : "once");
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
    user("c", "superseded"),
    revision("rev", "c", "changed target"),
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
  assert.doesNotMatch(out, /before suspension|old request|superseded/);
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
    assert.match((await run({ query })).content[0].text, /^\[No matching entries found\.\]/);
  }
  const hit = await run({ query: "instructions", maxHits: 1 });
  assert.match(hit.content[0].text, /actual instructions/);
  assert.deepEqual(hit.details.sources.map(s => s.entryId), ["b"]);
});

test("session lookup uses the live path and leaf without requiring a persisted file", async () => {
  const run = host(user("a", "sample"));
  const info = { getSessionFile: () => "test dir/chat.jsonl", getLeafId: () => "leaf" };
  const result = await run({ session: true }, info);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    sessionFile: resolve("test dir/chat.jsonl"), leafId: "leaf",
  });
  assert.deepEqual((await run({ session: true })).details, { sessionFile: null, leafId: "a" });
  const miss = (await run({ query: "unknown" }, info)).content[0].text;
  assert.match(miss, /chat\.jsonl.*leaf/);
  assert.ok(miss.includes(`with open(${JSON.stringify(resolve("test dir/chat.jsonl"))},`));
  assert.match(miss, /python3 - <<'PY'[\s\S]*json\.loads\(line\)[\s\S]*\nPY$/);
  assert.doesNotMatch((await run({ query: "unknown" })).content[0].text, /python3/);
});

test("session handoff lists only the requested role's visible text at the current leaf", async () => {
  const run = host(
    user("old", "compacted"),
    { id: "c", type: "compaction", firstKeptEntryId: "c", summary: "summary" },
    user("u", "obsolete"), revision("r", "u", [text("Revised"), image, text("request")]),
    user("f", "folded"), revision("fold", "f", "[Folded context: synopsis/demo (2 entries, ~300 tokens)]"),
    user("d", "omitted"), { type: "context_edit", id: "drop", targetId: "d", replacement: null },
    user("i", [image]),
    { id: "a", type: "message", message: { role: "assistant", content: [
      { type: "thinking", thinking: "private" }, text("reply"), { type: "toolCall", arguments: { input: "secret" } },
    ] } },
    { id: "t", type: "message", message: { role: "toolResult", content: [text("result")] } },
  );
  const params = { session: true, role: "user" };
  const result = await run(params, { getSessionFile: () => "dir 父/chat.jsonl" });
  const { messages, handoff, ...location } = JSON.parse(result.content[0].text);
  assert.deepEqual(location, {
    sessionFile: resolve("dir 父/chat.jsonl"), leafId: "t", role: "user",
  });
  assert.match(handoff, /subagent\.prompt.*steer_subagent\.message/);
  assert.match(messages[0].ref, /^\[\[pi-quote:t:u:/);
  assert.deepEqual(messages, [{ entryId: "u", preview: "Revised\nrequest", ref: messages[0].ref }]);
  const assistant = (await run({ ...params, role: "assistant" })).details;
  assert.equal(assistant.sessionFile, null);
  assert.match(assistant.messages[0].ref, /^\[\[pi-quote:t:a:/);
  assert.deepEqual(assistant.messages, [{ entryId: "a", preview: "reply", ref: assistant.messages[0].ref }]);
  assert.deepEqual((await run(params, { getLeafId: () => null, buildSessionProjection: assert.fail })).details,
    { sessionFile: null, leafId: null, role: "user", messages: [] });
});

test("session handoff bounds previews and searches only what the reader can return", async () => {
  const run = host(...Array.from({ length: 6 }, (_, i) => user(`u${i}`, `text ${i}`)),
    user("long", "😀".repeat(100) + "Pi.*" + "x".repeat(4000) + "past cutoff"));
  const params = { session: true, role: "user" };
  const messages = async extra => (await run({ ...params, ...extra })).details.messages;
  assert.deepEqual((await messages()).map(m => m.entryId), ["u2", "u3", "u4", "u5", "long"]);
  assert.deepEqual((await messages({ query: "TEXT", maxHits: 1 })).map(m => m.entryId), ["u5"]);
  const [{ entryId, preview, truncated }] = await messages({ query: "pi.*" });
  assert.equal(entryId, "long");
  assert.equal(truncated, true);
  assert.match(preview, /^…😀+Pi\.\*x+…$/u);
  assert.ok(preview.length < 100);
  assert.deepEqual(await messages({ query: "past cutoff" }), []);
  for (const extra of [{ role: "toolResult" }, { query: " " }, { maxHits: 11 }, { maxHits: 0 },
    { sources: ["u1"] }, { view: "original" }, { tool: "bash" }, { reverse: true }, { session: false }])
    assert.equal((await run({ ...params, ...extra })).isError, true);
});

test("short miss pages never splice moving leaf IDs or Python templates", async () => {
  const run = host(user("a", "sample"));
  const page = async (leaf, cursor) => (await run(
    { query: "unknown", limit: 320, cursor },
    { getSessionFile: () => "chat.jsonl", getLeafId: () => leaf },
  )).content[0].text;
  const first = await page("old-leaf", 1);
  const second = await page("new-leaf", 321);
  assert.match(first, /cursor=321/);
  assert.doesNotMatch(first + second, /old-leaf|new-leaf|python3|chat\.jsonl/);
  assert.match(first + second, /session:true/);
});

test("Python guide follows only branch ancestors across malformed lines and CRLF", async t => {
  const run = host(user("a", "sample"));
  const file = resolve("会话 dir/chat.jsonl");
  const miss = (await run({ query: "unknown" }, {
    getSessionFile: () => file, getLeafId: () => "leaf",
  })).content[0].text;
  const body = miss.split("python3 - <<'PY'\n")[1].split("\nPY")[0];
  const input = `import io
def open(path, mode):
    assert path == ${JSON.stringify(file)} and mode == "rb"
    return io.BytesIO(('{"id":"root","parentId":null,"text":"中文"}\\r\\n'
                       '{\\r\\n{"id":"other","parentId":"root"}\\r\\n'
                       '{"id":"leaf","parentId":"root"}').encode())
${body}
        print(entry["id"])`;
  const win = process.platform === "win32";
  const result = spawnSync(win ? "py" : "python3", [...(win ? ["-3"] : []), "-X", "utf8", "-"],
    { input, encoding: "utf8" });
  if (result.error?.code === "ENOENT") return t.skip("Python launcher unavailable");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/), ["leaf", "root"]);
});

test("miss suggests filtered overlapping Han pairs and words, not source copies", async () => {
  const run = host(user("old", "摘要"), user("best", "长度 8K 摘要"), user("new", "长度"),
    { id: "skip", type: "message", message: { role: "assistant", content: [text("8k 摘要 长度")] } });
  const result = await run({ query: "摘要长度8k", role: "user" });
  const output = result.content[0].text;
  assert.match(output, /not proof of absence/);
  assert.match(output, /\["摘要","要长","长度","8k"\]/);
  assert.match(output, /best user:.*\nnew user:.*\nold user:/);
  assert.doesNotMatch(output, /skip assistant:|长度 8K 摘要/);
  assert.deepEqual(result.details.sources, []);
  assert.equal(result.details.retention, undefined);
});

test("explicit terms are literal, unordered and entry-local", async () => {
  const run = host(user("a", "8K 摘要.*"), user("b", "摘要"), user("c", "8k"));
  const ids = async args => (await run(args)).details.sources.map(s => s.entryId);
  assert.deepEqual(await ids({ terms: ["摘要", "8k"] }), ["a"]);
  assert.deepEqual(await ids({ terms: [".*"] }), ["a"]);
  assert.deepEqual(await ids({ terms: ["摘要", "8k"], match: "any", reverse: true, maxHits: 2 }), ["b", "c"]);
  assert.deepEqual(await ids({ terms: ["a"] }), []);
  for (const args of [{ terms: [] }, { terms: ["x"], query: "x" }, { match: "all" }, { session: true, terms: ["x"] }])
    assert.match((await run(args)).content[0].text, /terms|alone/);
});

test("long excerpts cover distant terms before repeated hits", async () => {
  const run = host(user("a", `alpha alpha alpha ${"x".repeat(3000)} omega`));
  const result = await run({ terms: ["alpha", "omega"] });
  assert.match(result.content[0].text, /alpha[\s\S]*omega[\s\S]*excerpted/);
  assert.deepEqual(result.details.sources, []);
});

test("filtered parallel arguments do not claim original source coordinates", async () => {
  const run = host({ id: "a", type: "message", message: { role: "assistant", content: [{
    type: "toolCall", name: "parallel", id: "call", arguments: { tool_uses: [
      { recipient_name: "functions.recall_context", parameters: { query: "hidden" } },
      { recipient_name: "functions.read", parameters: { path: "visible.ts" } },
    ] },
  }] } });
  const hit = await run({ query: "visible.ts" });
  assert.match(hit.content[0].text, /visible\.ts/);
  assert.doesNotMatch(hit.content[0].text, /hidden/);
  assert.deepEqual(hit.details.sources, []);
  assert.equal(hit.details.retention, undefined);
  assert.match((await run({ sources: ["a"] })).content[0].text, /hidden/);
});

test("index pages are clues, never evidence copies; check later instructions from the last source", async () => {
  const data = {
    version: 1, opId: "op", name: "history", core: "Old limit 31", body: "",
    targetIds: ["u","a","r","hidden","nested","meta"], turnCount: 1, tokens: 5000,
  };
  const run = host(
    user("u","old request ".repeat(500)),
    { id:"a", type:"message", message:{role:"assistant",stopReason:"toolUse",content:[
      {type:"thinking",thinking:"private thoughts"},
      {type:"toolCall",name:"read",id:"file",arguments:{path:"a.ts"}},
      {type:"toolCall",name:"parallel",id:"batch",arguments:{tool_uses:[
        {recipient_name:"functions.recall_context",parameters:{query:"secret"}},
        {recipient_name:"functions.read",parameters:{path:"b"}},
      ]}},
    ]}},
    { id:"r", type:"message", message:{role:"toolResult",toolCallId:"file",toolName:"read",
      content:[image,text("first 🌙\r\nlast")],details:{truncated:true,other:"private metadata"}} },
    { ...user("hidden",""),message:{role:"user",excludeFromContext:true,content:"private request"} },
    { id:"nested",type:"message",message:{role:"toolResult",toolCallId:"batch",toolName:"parallel",
      nestedCalls:{calls:[{name:"recall_context"}]},content:[text("secret copy")]} },
    { id:"meta",type:"message",message:{role:"toolResult",toolName:"manage_context",content:[text("management")]} },
    user("later","New limit 23. No retries."),
    { id:"s",type:"custom",customType:"context-manager.fold",data },
    user("unrelated","outside the fold"),
  );
  const args = {name:"history",view:"index"};
  const index = await run(args), out = index.content[0].text;
  assert.equal(index.details,undefined);
  assert.match(out,/a assistant .+1:\d+ \| 2:filtered/);
  assert.match(out,/r toolResult read "a.ts" call=a:1 0:image truncated \| 1:13 truncated/);
  assert.doesNotMatch(out,/private|secret|management|outside the fold/);
  for (const p of [args,{name:"history"}]) {
    const hint = (await run(p)).content[0].text.match(/2 later user message\(s\); check (\{[^}]+\})/);
    const users = await run(JSON.parse(hint[1]));
    assert.match(users.content[0].text,/New limit 23.*No retries/);
    assert.doesNotMatch(users.content[0].text,/old request/);
  }
  assert.match((await run({...args,query:"first 🌙"})).content[0].text,/No matching public labels/);
  for (const extra of [{name:undefined},{role:"user"},{sources:["u"]},{retention:"keep"},{terms:["a"]}])
    assert.equal((await run({...args,...extra})).isError,true);
});

test("namePrefix preserves a literal space separator and rejects whitespace alone", async () => {
  const note = (id, name) => ({
    id, type: "custom", customType: "context-manager.fold",
    data: { version: 1, opId: id, name, core: "goal", body: "", targetIds: ["a"], turnCount: 1, tokens: 5 },
  });
  const run = host(user("a", "request"), note("s1", "topic a"), note("s2", "topic-b"));
  const page = await run({ namePrefix: "topic " });
  assert.match(page.content[0].text, /topic a/);
  assert.doesNotMatch(page.content[0].text, /topic-b/);
  assert.equal((await run({ namePrefix: "  " })).isError, true);
});

test("dropped synopsis pages can be reopened with the suggested arguments", async () => {
  const data = {
    version: 1, opId: "op", name: "draft", core: "goal", body: "notes",
    targetIds: ["a"], turnCount: 1, tokens: 5,
  };
  const entries = [user("a", "request"),
    { id: "s", type: "custom", customType: "context-manager.fold", data }];
  const run = host(...entries);
  for (const args of [{}, { name: "draft", cursor: 2, limit: 25 }, { namePrefix: "dra", cursor: 2, limit: 25 },
    { name: "draft", view: "index", query: "user", cursor: 2, limit: 25 }]) {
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
  // Retired terms snippet search (no details.sources) must not degrade to recall_context({}).
  const longEntries = [user("a", `${"pad ".repeat(150)}request${" pad".repeat(150)}`)];
  const runLong = host(...longEntries);
  const termsCall = { type: "toolCall", id: "c2", name: "recall_context", arguments: { terms: ["request"] } };
  const termsPage = await runLong({ terms: ["request"] });
  assert.deepEqual(termsPage.details.sources, []);
  const termsBranch = [...longEntries,
    { type: "message", id: "m2", message: { role: "assistant", stopReason: "toolUse", content: [termsCall] } },
    { type: "message", id: "r2", message: { role: "toolResult", toolCallId: termsCall.id, toolName: termsCall.name, isError: false, ...termsPage } },
  ];
  const termsCtxEntries = termsBranch.filter(e => e.message).map(sourceEntry => ({ sourceEntry, messages: [sourceEntry.message] }));
  const termsDrafts = [];
  retireResults(
    { sessionManager: { getBranch: () => termsBranch, buildSessionProjection: () => ({ entries: termsCtxEntries }) } },
    { context: { contextEntries: termsCtxEntries }, toolResultEntryIds: [] },
    termsDrafts,
    { active: [], extended: new Set(), drop: ["r2"] },
    new Set(),
  );
  assert.match(termsDrafts[0].replacement.content[0].text, /repeat recall_context call c2/);
});

test("dropped mixed search hits require repeating the call; image copies reopen as images", async () => {
  const entries = [user("a", "needle"), user("b", "needle " + "padding".repeat(500)), user("i", [image])];
  for (const args of [{ terms: ["needle"] }, { sources: ["i"], view: "image", retention: "keep" }]) {
    const page = await host(...entries)(args);
    assert.equal(page.details.sources.length, 1);
    const call = { type: "toolCall", id: "c", name: "recall_context", arguments: args };
    const branch = [...entries,
      { type: "message", id: "m", message: { role: "assistant", stopReason: "toolUse", content: [call] } },
      { type: "message", id: "r", message: { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, ...page } },
    ];
    const contextEntries = branch.map(sourceEntry => ({ sourceEntry, messages: [sourceEntry.message] }));
    const sessionManager = { getBranch: () => branch, buildSessionProjection: () => ({ entries: contextEntries }) };
    const drafts = [];
    retireResults({ sessionManager }, { context: { contextEntries }, toolResultEntryIds: [] }, drafts,
      { active: [], extended: new Set(), drop: ["r"] }, new Set());
    const hint = drafts[0].replacement.content[0].text;
    const run = host(...branch, { ...drafts[0], id: "drop" });
    if (args.terms) {
      assert.match(hint, /repeat recall_context call c\b/);
      assert.match((await run(call.arguments)).content[0].text, /entry=a.*entry=b/s);
    } else {
      const retry = JSON.parse(hint.match(/recall_context\((.*)\)/)[1]);
      assert.deepEqual((await run(retry)).content, page.content);
    }
  }
});

test("recall validates maxHits, session, blank source entryId, and ignores hidden IDs in literal search", async () => {
  const run = host(
    { id: "hidden-id", type: "custom", customType: "other", data: {} },
    user("u1", "mention hidden-id in user text"),
  );
  assert.equal((await run({ query: "u1", maxHits: 0 })).isError, true);
  assert.equal((await run({ session: false })).isError, true);
  assert.equal((await run({ sources: [{ entryId: "   " }] })).isError, true);
  const found = await run({ query: "hidden-id" });
  assert.equal(found.isError, undefined);
  assert.match(found.content[0].text, /mention hidden-id in user text/);
});
