import { expect, test } from "bun:test";
import { claims, expireDraft, registerRetention } from "../retention.ts";
import { hostModuleURL } from "./pi-test-host.mjs";
const { buildSessionProjection } = await import(hostModuleURL("core/session-manager.js"));

const pin = { action: "pin", targets: ["e1"] };
const task = { ...pin, scope: "task", taskId: "a" };
const result = {
  role: "toolResult",
  toolCallId: "r",
  toolName: "read",
  content: [{ type: "text", text: "source" }],
  isError: false,
};
function host() {
  const branch: any[] = [],
    tools = new Map();
  const retention = registerRetention(
    { registerTool: (tool: any) => tools.set(tool.name, tool) } as never,
    (plan, targets) => (plan === "p" && targets.join() === "g1" ? ["e1"] : []),
  );
  const project = () => buildSessionProjection(branch);
  const ctx = {
    sessionManager: { getBranch: () => branch, buildSessionProjection: project, getSessionId: () => "s" },
  } as never;
  function add(entry: object) {
    const id = "e" + branch.length;
    branch.push({ ...entry, id, parentId: branch.at(-1)?.id ?? null, timestamp: new Date(0).toISOString() });
    return id;
  }
  const msg = (message: object) => add({ type: "message", message });
  msg({ role: "user", content: "request" });
  msg(result);
  const invoke = (ops: object[], id = "m") =>
    tools.get("manage_context").execute(id, { ops }, undefined, undefined, ctx);
  async function queue(...batches: object[][]) {
    const calls = batches.map((ops, i) => ({
      type: "toolCall",
      id: `c${i}`,
      name: "manage_context",
      arguments: { ops },
    }));
    const message = { role: "assistant", stopReason: "toolUse", content: calls };
    const messageEntryId = msg(message);
    const toolResults = await Promise.all(
      calls.map(async (c) => {
        const out = await invoke(c.arguments.ops, c.id);
        expect(out.details?.opId, out.content[0].text).toBeTruthy();
        return { ...result, ...out, toolCallId: c.id, toolName: c.name };
      }),
    );
    const toolResultEntryIds = toolResults.map(msg);
    const event = {
      message,
      messageEntryId,
      toolResults,
      toolResultEntryIds,
      entries: [],
      outcome: "completed",
      context: { contextEntries: project().entries },
    };
    return (override = {}) => retention.prepare({ ...event, ...override } as never, ctx);
  }
  async function apply(...ops: object[]) {
    const state = (await queue(ops))();
    state.drafts.forEach(add);
    expect(claims(JSON.parse(JSON.stringify(branch)))).toEqual(state.active);
    return state;
  }
  return { branch, add, msg, invoke, queue, apply, retention };
}

test("branch and task claims survive independent releases and fork replay", async () => {
  const h = host();
  expect((await h.apply(pin, task)).active).toHaveLength(2);
  const fork = h.branch.slice();
  expect((await h.apply({ ...task, action: "unpin" })).active.map((c) => c.scope)).toEqual(["branch"]);
  expect(claims(fork)).toHaveLength(2);
  expect((await h.invoke([{ ...pin, action: "drop" }])).isError).toBe(true);
  expect((await h.apply({ ...pin, action: "unpin" })).active).toEqual([]);
  expect((await h.apply({ ...pin, action: "drop" })).drop).toEqual(["e1"]);
});

test("recall once survives interruption; expiry addresses the exact copy and never its new pin", async () => {
  const h = host();
  const copy = {
    ...result,
    toolName: "recall_context",
    details: { retention: "once" },
    content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
  };
  h.msg({ ...copy, isError: true });
  const id = h.msg(copy),
    original = claims(h.branch);
  expect(original.map((c) => c.opId)).toEqual(["recall:" + id]);
  expect((await h.queue([{ ...pin, targets: [id] }]))({ outcome: "aborted" }).active).toEqual(original);
  const state = await h.apply({ ...pin, targets: [id] });
  expect(state.extended.has(id)).toBe(true);
  h.add(expireDraft(state.active));
  expect(claims(h.branch).map((c) => c.action)).toEqual(["pin"]);
});

test("user pins cannot be forged, expired or released by the agent", async () => {
  const h = host();
  h.add({
    type: "custom",
    customType: "context-manager.retention",
    data: { version: 1, opId: "human", items: [{ id: "e1", owner: "user", scope: "branch", action: "pin" }] },
  });
  for (const op of [
    { ...pin, owner: "user" },
    { ...pin, action: "unpin" },
    { ...pin, action: "drop" },
    { ...pin, scope: "task" },
    { ...pin, targets: ["e0"], action: "once" },
    { ...pin, targets: ["e0"], action: "drop" },
  ])
    expect((await h.invoke([op])).isError).toBe(true);
  await h.apply(pin);
  const state = await h.apply({ ...pin, action: "unpin" });
  expect(state.active.map((c) => c.owner)).toEqual(["user"]);
});

test("group pin wins over concurrent drop and once; stale, edited and unmatched requests fail closed", async () => {
  const h = host();
  const group = { ...pin, plan: "p", targets: ["g1"] };
  const state = (await h.queue([group], [{ ...pin, action: "drop" }], [{ ...pin, action: "once" }]))();
  expect(state.drop).toEqual([]);
  expect(state.active.some((c) => c.action === "pin")).toBe(true);
  for (const override of [
    { toolResultEntryIds: [] },
    { messageEntryId: "e0" },
    { toolResults: [] },
    { entries: [{ type: "context_edit", targetId: "e1", replacement: null }] },
  ])
    expect((await h.queue([pin]))(override).drafts).toEqual([]);
  const end = await h.queue([pin]);
  h.retention.clear();
  expect(end().drafts).toEqual([]);
  h.add({ type: "context_edit", targetId: "e1", replacement: { content: "summary" } });
  expect((await h.invoke([pin])).content[0].text).toContain("recall_context");
});

test("queued release cannot revoke a newer pin; failed, duplicate and stale results do not commit", async () => {
  const h = host();
  await h.apply(pin);
  const release = await h.queue([{ ...pin, action: "unpin" }]);
  h.add({
    type: "custom",
    customType: "context-manager.retention",
    data: { version: 1, opId: "new", items: [{ id: "e1", owner: "agent", scope: "branch", action: "pin" }] },
  });
  expect(release().active.map((c) => c.opId)).toEqual(["new"]);
  for (const change of [{ isError: true }, { details: { opId: "wrong" } }, { toolName: "read" }]) {
    const end = await h.queue([pin]);
    Object.assign(h.branch.at(-1).message, change);
    expect(end().drafts).toEqual([]);
  }
  const end = await h.queue([pin]);
  h.msg(h.branch.at(-1).message);
  expect(end().drafts).toEqual([]);
});

test("expiring one lease does not revoke a sibling scope in the same operation", async () => {
  const h = host();
  const { active } = await h.apply({ ...pin, action: "once" }, { ...task, action: "once" });
  h.add(expireDraft([active[0]]));
  expect(claims(h.branch)).toEqual([active[1]]);
});

test("once renewal resists old expiry and repeated operation records", async () => {
  const h = host(),
    once = { ...pin, action: "once" };
  const first = await h.apply(once),
    next = await h.apply(once);
  h.add(expireDraft(first.active));
  expect(claims(h.branch)).toEqual(next.active);
  h.add(expireDraft(next.active));
  next.drafts.forEach(h.add);
  expect(claims(h.branch)).toEqual([]);
});

test("cancel_once releases agent once lease without affecting pins, even when hidden", async () => {
  const h = host();
  await h.apply({ ...pin, action: "once" });
  h.add({
    type: "custom",
    customType: "context-manager.retention",
    data: { version: 1, opId: "user-pin", items: [{ id: "e1", owner: "user", scope: "branch", action: "pin" }] },
  });
  expect(claims(h.branch).length).toBe(2);
  // Hide e1 from projection to simulate post-compaction state; cancel_once still succeeds.
  h.add({ type: "context_edit", targetId: "e1", replacement: null });
  await h.apply({ ...pin, action: "cancel_once" });
  const remaining = claims(h.branch);
  expect(remaining).toHaveLength(1);
  expect(remaining[0].owner).toBe("user");
  expect(remaining[0].action).toBe("pin");
});
