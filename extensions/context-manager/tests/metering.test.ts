import { expect, test } from "bun:test";
import { foldableTurns, registerFold, selectFoldRange } from "../fold.ts";

const text = (text: string) => ({ type: "text", text });
function fixture(details: string, data?: string, args = "") {
  const messages = [
    { role: "user", content: "request" },
    { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id: "c", name: "read", arguments: { path: args } },
    ] },
    { role: "toolResult", toolName: "read", toolCallId: "c", details,
      content: data === undefined ? [text("ok")] : [{ type: "image", mimeType: "image/png", data }] },
    { role: "assistant", stopReason: "stop", content: [text("done")] },
    ...[1, 2, 3].map(() => ({ role: "user", content: "protected" })),
  ];
  const branch = messages.map((message, i) => ({ type: "message", id: String(i), message })) as never[];
  const projection = { entries: branch.map((sourceEntry, i) => ({ sourceEntry, messages: [messages[i]] })) } as never;
  const turn = foldableTurns(branch, projection)[0];
  const range = selectFoldRange(branch, projection, "0", "3");
  expect(range.tokens).toBe(turn.tokens);
  return { turn, sessionManager: { getBranch: () => branch, buildSessionProjection: () => projection } };
}

const large = "x".repeat(100_000);
test("T1: metadata and image encoding do not inflate foldable tokens", () => {
  const base = fixture("").turn;
  expect(fixture(large).turn.tokens).toBe(base.tokens);
  expect(fixture("", "abc").turn.tokens).toBe(fixture("", large).turn.tokens);
  expect(fixture("", "abc").turn.tokens).toBeGreaterThan(base.tokens + 1000);
  expect(fixture("", undefined, large).turn.tokens).toBeGreaterThan(base.tokens + 20000);
});

test("T1: metadata alone cannot fund a fold or prevent its commit; idle boundaries are read-only", async () => {
  const tools = new Map(), hooks = new Map();
  registerFold({
    registerTool: (t: any) => tools.set(t.name, t), registerCommand() {},
    on: (name: string, fn: Function) => hooks.set(name, fn),
  } as never, { onCommitted() {} });
  const end = hooks.get("turn_end");
  const args = { startId: "0", endId: "3", name: "check", core: "done" };
  const execute = (ctx: unknown) => tools.get("fold_context").execute("f", args, undefined, undefined, ctx);
  const ctx = fixture(large, large);
  const event = { outcome: "completed", entries: [], messageEntryId: "m",
    message: { role: "assistant", content: [{ type: "toolCall", id: "f", name: "fold_context", arguments: args }] },
    toolResults: [{ role: "toolResult", toolCallId: "f", toolName: "fold_context", content: [text("queued")], details: large }] };
  expect(end(event, ctx)).toBeUndefined();
  expect((await execute(fixture(large))).content[0].text).toContain("would not reduce");
  expect((await execute(ctx)).content[0].text).toContain("Queued");
  const projectedResult = { ...event.toolResults[0], content: [text(large)] };
  const withDraft = {
    ...event,
    context: { contextEntries: [
      ...(ctx.sessionManager.buildSessionProjection() as any).entries,
      { sourceEntry: { id: "result" }, messages: [projectedResult] },
    ] },
    toolResultEntryIds: ["result"],
    entries: [{ type: "context_edit", targetId: "result", replacement: { content: projectedResult.content } }],
  };
  expect(end(withDraft, { ...ctx, ui: { notify() {} } })).toBeUndefined();
  const queued = await execute(ctx);
  expect(queued.content[0].text).toContain("Queued");
  event.toolResults[0].content = queued.content;
  expect(end(event, { ...ctx, ui: { notify() {} } }).entries[0].type).toBe("custom");
});
