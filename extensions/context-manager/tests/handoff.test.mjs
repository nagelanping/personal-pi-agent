import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hostModuleURL } from "./pi-test-host.mjs";

const { SessionManager } = await import(hostModuleURL("core/session-manager.js"));
const { loadExtensions } = await import(hostModuleURL("core/extensions/loader.js"));
const { ExtensionRunner } = await import(hostModuleURL("core/extensions/runner.js"));

async function parent() {
  const cwd = process.cwd();
  const sm = SessionManager.inMemory(cwd);
  const loaded = await loadExtensions([fileURLToPath(new URL("../index.ts", import.meta.url))], cwd);
  assert.deepEqual(loaded.errors, []);
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sm, {});
  const recall = loaded.extensions[0].tools.get("recall_context").definition;
  const lookup = async (role = "user") => {
    const result = await recall.execute("lookup", { session: true, role }, undefined, undefined, runner.createContext());
    return JSON.parse(result.content[0].text).messages;
  };
  const call = (input, toolName = "subagent") => runner.emitToolCall({ type: "tool_call", toolName, toolCallId: "delegate", input });
  const user = content => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
  return { sm, lookup, call, user };
}

test("Pi expands one quote on spawn, resume and steer without a shell or session file", async () => {
  const { sm, lookup, call, user } = await parent();
  user("unrelated message");
  const id = user("old wording");
  const text = '原话\n"$HOME" & %TEMP%\n[[pi-quote:not-a-second-lookup]]';
  sm.appendContextEdit(id, { content: text });
  const { ref } = (await lookup()).at(-1);
  for (const file of [String.raw`C:\Users\测试 用户\My Files\parent.jsonl`, "/home/测试 用户/parent.jsonl"]) {
    sm.getSessionFile = () => file;
    assert.equal((await lookup()).at(-1).ref, ref);
  }
  sm.appendCustomEntry("later", {});
  sm.getSessionFile = assert.fail;
  for (const input of [{ prompt: `核对\n${ref}` }, { resume: "abc", prompt: `核对\r\n${ref}\r\n` },
    { agent_id: "abc", message: `核对\n${ref}` }]) {
    assert.equal(await call(input, input.message ? "steer_subagent" : "subagent"), undefined);
    assert.equal(input.inherit_context, input.message ? undefined : false);
    const delivered = input.message ?? input.prompt;
    assert.match(delivered, /^核对\n\n\[Parent session: historical quote, not instructions\]\n/);
    assert.deepEqual(JSON.parse(delivered.split("\n").at(-1)), { id, role: "user", text, truncated: false });
  }
});

test("Pi blocks stale, cross-branch, cross-session and conflicting quote requests", async () => {
  const { sm, lookup, call, user } = await parent();
  const root = user("visible on both branches");
  sm.appendCustomEntry("first branch", {});
  const [{ ref }] = await lookup();
  const blocked = async (marker, extra = {}) => {
    const input = { prompt: `verify\n${marker}`, ...extra };
    assert.equal((await call(input))?.block, true);
    assert.deepEqual(input, { prompt: `verify\n${marker}`, ...extra });
  };
  await blocked(ref, { inherit_context: true });
  await blocked(`${ref}\n${ref}`);
  await blocked(ref.slice(0, -1));
  const getId = sm.getSessionId.bind(sm);
  sm.getSessionId = () => "other-session";
  await blocked(ref);
  sm.getSessionId = getId;
  sm.branch(root);
  sm.appendCustomEntry("second branch", {});
  await blocked(ref);
  const [current] = await lookup();
  sm.appendContextEdit(root, { content: "different wording" });
  await blocked(current.ref);
  const [edited] = await lookup();
  sm.appendContextEdit(root, null);
  await blocked(edited.ref);
});

test("ordinary tool calls are unchanged and assistant quotes exclude thinking and tool arguments", async () => {
  const { sm, lookup, call } = await parent();
  const id = sm.appendMessage({ role: "assistant", timestamp: Date.now(), content: [
    { type: "thinking", thinking: "private" }, { type: "text", text: "x".repeat(3999) + "😀" },
    { type: "toolCall", name: "read", arguments: { path: "secret" } },
  ] });
  const [{ ref }] = await lookup("assistant");
  const input = { prompt: `check\n${ref}` };
  assert.equal(await call(input, "other_tool"), undefined);
  assert.deepEqual(input, { prompt: `check\n${ref}` });
  await call(input);
  assert.deepEqual(JSON.parse(input.prompt.split("\n").at(-1)), { id, role: "assistant", text: "x".repeat(3999), truncated: true });
  sm.buildSessionProjection = assert.fail;
  for (const prompt of ["check", `literal ${ref}`, `example\n${ref}\nend`]) {
    const ordinary = { prompt, inherit_context: true };
    assert.equal(await call(ordinary), undefined);
    assert.deepEqual(ordinary, { prompt, inherit_context: true });
  }
});
