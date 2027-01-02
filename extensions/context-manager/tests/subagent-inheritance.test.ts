import { test } from "bun:test";
import assert from "node:assert/strict";
import { buildParentSnapshot } from "../../../npm/node_modules/@gotgenes/pi-subagents/src/lifecycle/parent-snapshot.ts";
import { buildParentContext } from "../../../npm/node_modules/@gotgenes/pi-subagents/src/session/context.ts";
import { buildAgentPrompt } from "../../../npm/node_modules/@gotgenes/pi-subagents/src/session/prompts.ts";
import { renderBackgroundLaunch } from "../../../npm/node_modules/@gotgenes/pi-subagents/src/tools/background-spawner.ts";
import { SUBAGENT_RECORD_ENTRY } from "../../../npm/node_modules/@gotgenes/pi-subagents/src/persisted-record.ts";
import { toolGroups } from "../groups.ts";
import { inventory } from "../recovery.ts";
import { hostModuleURL } from "./pi-test-host.mjs";

const { SessionManager } = await import(
  hostModuleURL("core/session-manager.js")
);

function fixture() {
  const sessionManager = SessionManager.inMemory();
  return {
    sessionManager,
    add: (content: string) =>
      sessionManager.appendMessage({ role: "user", content, timestamp: 0 }),
    inherit: () => buildParentContext({ sessionManager }),
  };
}

test("a fresh child can finish before its buffered launch receipt", () => {
  const { sessionManager: sm } = fixture();
  sm.appendMessage({
    role: "assistant", stopReason: "toolUse", timestamp: 1,
    content: [{ type: "toolCall", name: "subagent", id: "spawn", arguments: {} }],
  });
  sm.appendCustomEntry(SUBAGENT_RECORD_ENTRY, { id: "fast", status: "completed" });
  const launch = renderBackgroundLaunch({
    id: "fast", headline: "Agent started in background.",
    displayName: "Worker", description: "review",
    detailBase: { displayName: "Worker", description: "review", subagentType: "general-purpose" },
  });
  sm.appendMessage({
    ...launch, role: "toolResult", toolName: "subagent", toolCallId: "spawn",
    isError: false, timestamp: 2,
  });
  assert.deepEqual(inventory(sm.getBranch()).pending, []);
});

test("background launch and polls remain pending until their own terminal record", () => {
  const { add, sessionManager: sm } = fixture();
  add("delegate");
  const launch = renderBackgroundLaunch({
    id: "child", headline: "Agent started in background.",
    displayName: "Worker", description: "review",
    detailBase: { displayName: "Worker", description: "review", subagentType: "general-purpose" },
  });
  function dispatch(id: string, args: object) {
    sm.appendMessage({
      role: "assistant", stopReason: "toolUse", timestamp: 1,
      content: [{ type: "toolCall", name: "subagent", id, arguments: args }],
    });
    sm.appendMessage({
      ...launch, role: "toolResult", toolName: "subagent", toolCallId: id,
      isError: false, timestamp: 2,
    });
  }
  dispatch("spawn", {}); // Background mode may come from the agent definition.
  const groups = toolGroups(sm.getBranch(), sm.buildSessionProjection(), new Set(), new Set());
  assert.ok(groups[0].items[0].reason);
  const pending = () => inventory(sm.getBranch()).pending;
  for (const status of ["queued", "running"]) {
    sm.appendMessage({
      role: "toolResult", toolName: "get_subagent_result", toolCallId: status,
      isError: false, timestamp: 3, details: { agentId: "child", status }, content: [],
    });
  }
  sm.appendCustomEntry(SUBAGENT_RECORD_ENTRY, { id: "other", status: "completed" });
  assert.match(pending().join(), /spawn.*queued.*running/);
  const poll = { type: "toolCall", name: "get_subagent_result", id: "poll", arguments: { agent_id: "child" } };
  const receipt = { role: "toolResult", toolName: poll.name, toolCallId: poll.id,
    isError: false, timestamp: 5, details: { agentId: "child", status: "running" }, content: [] };
  sm.appendMessage({ role: "assistant", stopReason: "toolUse", timestamp: 4, content: [poll] });
  sm.appendCustomEntry(SUBAGENT_RECORD_ENTRY, { id: "child", status: "completed" });
  sm.appendMessage(receipt); // Parallel batch flushes after the child finished.
  assert.deepEqual(pending(), []);
  dispatch("again", { resume: "child", run_in_background: true });
  sm.appendMessage({ role: "assistant", stopReason: "toolUse", timestamp: 6, content: [poll] });
  sm.appendMessage(receipt);
  assert.match(pending().join(), /again.*poll/);
  sm.appendCustomEntry(SUBAGENT_RECORD_ENTRY, { id: "child", status: "error" });
  assert.deepEqual(pending(), []);
});

test("Pi renders only the child's model, skill catalogue and applicable project instructions", async () => {
  const { buildSystemPrompt } = await import(hostModuleURL("core/system-prompt.js"));
  const skill = (name: string) => ({ name, description: name, filePath: `/${name}/SKILL.md` });
  const cwd = "C:\\parent";
  const systemPrompt = buildSystemPrompt({
    cwd, model: { name: "Parent", id: "p", provider: "mock" }, skills: [skill("old-skill")],
    contextFiles: [{ path: "C:\\parent\\AGENTS.md", content: "old-project" }],
  });
  for (const dir of [cwd, "C:\\child"]) {
    const customPrompt = buildAgentPrompt(
      { name: "worker", promptMode: "append", systemPrompt: "" }, dir,
      { isGitRepo: false, branch: "", platform: "win32" }, { systemPrompt, cwd }, () => "new-project",
    );
    const child = buildSystemPrompt({ customPrompt, cwd: dir, skills: [skill("new-skill")],
      model: { name: "Child", id: "c", provider: "mock" } });
    assert.doesNotMatch(child, /old-skill|model Parent/);
    assert.match(child, /new-skill[\s\S]+model Child/);
    assert.equal(child.includes("old-project"), dir === cwd);
    assert.equal(child.includes("new-project"), dir !== cwd);
  }
});

test("queued children snapshot projected history only on opt-in", () => {
  const { add, sessionManager } = fixture();
  const ctx = { getSystemPrompt: () => "", isProjectTrusted: () => true };
  const disabled = { ...ctx, sessionManager: { buildSessionProjection: () => assert.fail("unexpected history read") } };
  assert.equal(buildParentSnapshot(disabled).parentContext, undefined);
  assert.equal(buildParentSnapshot(disabled, false).parentContext, undefined);
  const edited = add("original");
  sessionManager.appendContextEdit(edited, { content: "projected" });
  const snapshot = buildParentSnapshot({ ...ctx, sessionManager }, true);
  add("after spawn");
  assert.match(snapshot.parentContext, /projected/);
  assert.doesNotMatch(snapshot.parentContext, /original|after spawn/);
});

test("inheritance uses replacements, omissions and the active compaction boundary", () => {
  const { add, inherit, sessionManager } = fixture();
  add("pre-compaction message");
  const folded = add("folded original");
  const omitted = add("omitted original");
  add("retained message");
  sessionManager.appendContextEdit(folded, { content: "fold synopsis" });
  sessionManager.appendContextEdit(omitted, null);
  assert.match(inherit(), /fold synopsis/);
  assert.doesNotMatch(inherit(), /folded original|omitted original/);

  sessionManager.appendCompaction("active summary", folded, 2_000);
  const inherited = inherit();
  assert.match(
    inherited,
    /\[Summary\]: active summary[\s\S]+fold synopsis[\s\S]+retained message/,
  );
  assert.doesNotMatch(
    inherited,
    /pre-compaction message|folded original|omitted original/,
  );
});

test("inheritance bounds long history and retains recent text", () => {
  const { add, inherit, sessionManager } = fixture();
  assert.equal(inherit(), "");
  add("never inherited");
  sessionManager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "😀".repeat(20_000) }],
    timestamp: 0,
  });
  add("latest message");
  const inherited = inherit();
  assert.match(inherited, /\[Earlier context omitted\]/);
  assert.match(inherited, /latest message/);
  assert.doesNotMatch(inherited, /never inherited/);
  const history = inherited
    .split("[Earlier context omitted]\n\n")[1]
    .split("\n\n---\n")[0];
  assert.match(history, /^\[Assistant\]: 😀/);
  assert.equal(
    history.length,
    23_999,
    "the partial emoji at the cut is discarded",
  );
  assert.equal(history, history.toWellFormed());
});

test("T10: immediate compaction inherits only projected history and the edited tail", async () => {
  const { prepareCompaction } = await import(
    hostModuleURL("core/compaction/compaction.js")
  );
  const { add, inherit, sessionManager } = fixture();
  const omitted = add("unrelated history");
  const old = add("unloaded task body");
  const tail = add("superseded request");
  sessionManager.appendContextEdit(old, { content: "approved synopsis" });
  sessionManager.appendContextEdit(omitted, null);
  sessionManager.appendContextEdit(tail, { content: "current request" });
  const preparation = prepareCompaction(sessionManager.getBranch(), {
    enabled: true,
    reserveTokens: 16384,
    keepRecentTokens: 1,
  });
  assert.equal(preparation.firstKeptEntryId, tail);
  const summary = preparation.messagesToSummarize
    .map((message: { content: string }) => message.content)
    .join("\n");
  assert.equal(summary, "approved synopsis");
  sessionManager.appendCompaction(summary, tail, preparation.tokensBefore);
  const inherited = inherit();
  assert.match(inherited, /\[Summary\]: approved synopsis\s+\[User\]: current request/);
  assert.doesNotMatch(inherited, /unloaded task body|unrelated history|superseded request/);
});
